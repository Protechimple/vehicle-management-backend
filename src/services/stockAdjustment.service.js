const { Op } = require('sequelize');

const {
  sequelize,
  StockAdjustment,
  StockAdjustmentItem,
  Item,
  Site,
  StockBalance,
} = require('../models');
const AppError = require('../utils/AppError');
const { optionalText, requireNumber, optionalNumber } = require('../utils/validation');
const { parseListQuery, containsPattern } = require('../utils/queryOptions');
const { buildListResponse } = require('../utils/listResponse');
const { createTenantScopedRepository } = require('./tenantScopedRepository');
const { nextSequentialCode } = require('./codeGenerator');
const { recordCreate } = require('./audit.service');
const { scopeToSite, assertSiteAllowed, ownSiteFor } = require('./siteAccess');
const { postInventoryTransaction, postingTime } = require('./inventoryTransaction.service');
const { siteRate, attachBatchCost } = require('./stockBatch.service');
const { requireBusinessDate } = require('./fuelCommon');

const repo = createTenantScopedRepository(StockAdjustment);

const SORTABLE_FIELDS = ['createdAt', 'adjustmentDate', 'adjustmentNumber'];
const DEFAULT_SORT = 'createdAt:desc';

const ADJUSTMENT_NUMBER_PREFIX = 'ADJ-';
const ADJUSTMENT_NUMBER_GENERATION_ATTEMPTS = 5;

function toPublic(adjustment) {
  const json = adjustment.toPublicJSON();
  if (adjustment.site) json.siteName = adjustment.site.name;
  if (adjustment.items) {
    json.items = adjustment.items.map((line) => {
      const lineJson = line.toPublicJSON();
      if (line.item) lineJson.itemName = line.item.itemName;
      return lineJson;
    });
  }
  return json;
}

async function generateAdjustmentNumber(tenantId, { transaction } = {}) {
  return nextSequentialCode(StockAdjustment, 'adjustmentNumber', ADJUSTMENT_NUMBER_PREFIX, { tenantId, transaction });
}

function isAdjustmentNumberCollision(error) {
  return (
    error.name === 'SequelizeUniqueConstraintError' &&
    Object.keys(error.fields ?? {}).includes('uq_stock_adjustments_tenant_number')
  );
}

function readAdjustmentInput(payload) {
  return {
    adjustmentDate: requireBusinessDate(payload.adjustmentDate, 'Adjustment date'),
    reason: optionalText(payload.reason, 'Reason', { max: 2000 }),
  };
}

function readAdjustmentItemInput(raw, index) {
  const label = `Item ${index + 1}`;
  return {
    itemId: requireNumber(raw?.itemId, `${label}: item`, { min: 1 }),
    countedQuantity: Math.round(requireNumber(raw?.countedQuantity, `${label}: counted quantity`, { min: 0 }) * 1000) / 1000,
    // What the form showed as the system quantity when the count was entered, to catch stock that moved meanwhile.
    systemQuantity: optionalNumber(raw?.systemQuantity, `${label}: system quantity`, { min: 0 }),
    // A rate, needed only for stock found of an item that never came to this site.
    unitCost: optionalNumber(raw?.unitCost, `${label}: rate`, { min: 0 }),
  };
}

function readAdjustmentItemsInput(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw AppError.badRequest('At least one item is required');
  }
  return rawItems.map(readAdjustmentItemInput);
}

async function assertItemUsable(tenantId, itemId) {
  const item = await Item.findOne({ where: { tenantId, id: itemId } });
  if (!item) throw AppError.badRequest('Item not found');
  if (item.status !== 'active') throw AppError.badRequest('Item is archived and cannot be used');
  return item;
}

async function listStockAdjustments({ tenantId, auth, query }) {
  const { page, limit, offset, order } = parseListQuery(query, {
    sortableFields: SORTABLE_FIELDS,
    defaultSort: DEFAULT_SORT,
  });

  const where = scopeToSite({}, auth, 'siteId');
  const search = typeof query.search === 'string' ? query.search.trim() : '';
  if (search) where.adjustmentNumber = { [Op.like]: containsPattern(search) };

  const { rows, count } = await repo.findAndCountAll(tenantId, { where, order, limit, offset });

  return buildListResponse(rows.map(toPublic), { page, limit, total: count });
}

async function getStockAdjustment({ tenantId, auth, id }) {
  // Names come with the document, so it still reads correctly after a record it used is archived.
  const adjustment = await repo.findByPk(tenantId, id, {
    include: [
      { model: Site, as: 'site', attributes: ['name'] },
      { model: StockAdjustmentItem, as: 'items', include: [{ model: Item, as: 'item', attributes: ['itemName'] }] },
    ],
  });
  if (!adjustment) throw AppError.notFound('Stock adjustment not found');
  assertSiteAllowed(auth, adjustment.siteId, 'Stock adjustment not found');
  const json = toPublic(adjustment);
  await attachBatchCost(tenantId, json.items ?? []);
  return json;
}

// A stock count sets each item's stock at a site to what was counted. The system quantity it is compared with is read
// when the count is saved, and must still be what the form showed, so stock that moved while counting is never lost.
// Shortages are taken oldest first (FIFO); stock found is valued at this site's own rate, never another site's.
async function createStockAdjustment({ tenantId, auth, actingUserId, payload }) {
  const ownSiteId = ownSiteFor(auth, payload.siteId);
  const siteId = ownSiteId !== null ? ownSiteId : optionalNumber(payload.siteId, 'Site', { min: 1 });
  if (siteId == null) throw AppError.badRequest('Site is required');

  const input = readAdjustmentInput(payload);
  const itemsInput = readAdjustmentItemsInput(payload.items);

  const items = [];
  const itemIdsSeen = new Set();
  for (const [index, line] of itemsInput.entries()) {
    if (itemIdsSeen.has(line.itemId)) {
      throw AppError.badRequest(`Item ${index + 1}: this item is already on this adjustment. Enter one counted quantity per item.`);
    }
    itemIdsSeen.add(line.itemId);
    items.push(await assertItemUsable(tenantId, line.itemId));
  }

  const adjustment = await sequelize.transaction(async (transaction) => {
    let created;
    for (let attempt = 1; attempt <= ADJUSTMENT_NUMBER_GENERATION_ATTEMPTS; attempt += 1) {
      const adjustmentNumber = await generateAdjustmentNumber(tenantId, { transaction });
      try {
        created = await repo.create(
          tenantId,
          { siteId, ...input, adjustmentNumber, requestedBy: actingUserId },
          { transaction }
        );
        break;
      } catch (error) {
        const isLastAttempt = attempt === ADJUSTMENT_NUMBER_GENERATION_ATTEMPTS;
        if (!isAdjustmentNumberCollision(error) || isLastAttempt) throw error;
      }
    }

    const transactionAt = postingTime(input.adjustmentDate);
    for (const [index, line] of itemsInput.entries()) {
      const item = items[index];
      const balance = await StockBalance.findOne({ where: { tenantId, siteId, itemId: line.itemId }, transaction });
      const systemQuantity = balance ? Number(balance.quantityOnHand) : 0;
      const changedMessage = (now) =>
        `${item.itemName}: the stock changed while you were counting (it was ${line.systemQuantity ?? systemQuantity}, now it is ${now}). Check it and save again.`;
      if (line.systemQuantity !== null && Math.round(line.systemQuantity * 1000) !== Math.round(systemQuantity * 1000)) {
        throw AppError.conflict(changedMessage(systemQuantity));
      }

      const adjustmentQuantity = Math.round((line.countedQuantity - systemQuantity) * 1000) / 1000;
      let unitCost = balance ? Number(balance.averageUnitCost) : 0;
      if (adjustmentQuantity > 0) {
        const rate = (await siteRate({ tenantId, siteId, itemId: line.itemId, transaction })) ?? line.unitCost;
        if (rate == null) {
          throw AppError.badRequest(`No purchased stock of ${item.itemName} has come to this site, so it has no purchase rate here. Enter its rate on the count.`);
        }
        unitCost = rate;
      }

      const adjustmentItem = await StockAdjustmentItem.create(
        { tenantId, adjustmentId: created.id, itemId: line.itemId, uomId: item.baseUomId, systemQuantity, countedQuantity: line.countedQuantity, adjustmentQuantity, unitCost },
        { transaction }
      );
      if (adjustmentQuantity === 0) continue;

      const posted = await postInventoryTransaction({
        tenantId,
        siteId,
        itemId: line.itemId,
        uomId: item.baseUomId,
        transactionType: 'ADJUSTMENT',
        direction: adjustmentQuantity > 0 ? 'IN' : 'OUT',
        quantity: Math.abs(adjustmentQuantity),
        unitCost,
        referenceType: 'STOCK_ADJUSTMENT_ITEM',
        referenceId: adjustmentItem.id,
        transactionAt,
        createdBy: actingUserId,
        transaction,
        // Checked again under the stock lock: if anything moved since it was read above, nothing is saved.
        expectedOnHand: systemQuantity,
        changedMessage: changedMessage('different'),
      });

      await adjustmentItem.update({ inventoryTransactionId: posted.id, unitCost: Number(posted.unitCost) }, { transaction });
    }

    await recordCreate(
      { tenantId, entityType: 'StockAdjustment', entityId: created.id, performedBy: actingUserId, after: created },
      { transaction }
    );

    return created;
  });

  return getStockAdjustment({ tenantId, auth, id: adjustment.id });
}

module.exports = {
  listStockAdjustments,
  getStockAdjustment,
  createStockAdjustment,
};
