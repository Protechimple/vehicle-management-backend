const { Op } = require('sequelize');

const { sequelize, StockTransfer, StockTransferItem, StockBalance, Item, Site } = require('../models');
const AppError = require('../utils/AppError');
const { optionalText, requireNumber, optionalNumber } = require('../utils/validation');
const { parseListQuery, containsPattern } = require('../utils/queryOptions');
const { buildListResponse } = require('../utils/listResponse');
const { createTenantScopedRepository } = require('./tenantScopedRepository');
const { nextSequentialCode } = require('./codeGenerator');
const { recordCreate, recordUpdate } = require('./audit.service');
const { assertSiteAllowed, assertEitherSiteAllowed, allowedSiteIds, siteCondition, ownSiteFor } = require('./siteAccess');
const { assertSiteAssignable } = require('./site.service');
const { postInventoryTransaction, costPiecesOf, postingTime } = require('./inventoryTransaction.service');
const { attachBatchCost } = require('./stockBatch.service');
const { assertItemsCanTakeStock } = require('./masterData');
const { requireBusinessDate, todayDateOnly } = require('./fuelCommon');

// A stock transfer moves stock between two sites in two steps:
//   dispatch — the stock leaves the sending site on the transfer date, at its oldest-first (FIFO) cost, and is in transit
//   receive  — the same stock, at exactly that cost, reaches the receiving site on the date it is received
// While in transit it can be cancelled, which puts it back at the sending site in the batches it came from.

const repo = createTenantScopedRepository(StockTransfer);

const SORTABLE_FIELDS = ['createdAt', 'transferDate', 'transferNumber'];
const DEFAULT_SORT = 'createdAt:desc';

const TRANSFER_NUMBER_PREFIX = 'TRF-';
const TRANSFER_NUMBER_GENERATION_ATTEMPTS = 5;

const roundQuantity = (value) => Math.round(value * 1000) / 1000;
const roundMoney = (value) => Math.round(value * 100) / 100;

function toPublic(transfer) {
  const json = transfer.toPublicJSON();
  if (transfer.fromSite) json.fromSiteName = transfer.fromSite.name;
  if (transfer.toSite) json.toSiteName = transfer.toSite.name;
  if (transfer.items) {
    json.items = transfer.items.map((line) => {
      const itemJson = line.toPublicJSON();
      if (line.item) itemJson.itemName = line.item.itemName;
      return itemJson;
    });
    json.totalCost = roundMoney(transfer.items.reduce((sum, line) => sum + Number(line.totalCost), 0));
  }
  return json;
}

async function generateTransferNumber(tenantId, { transaction } = {}) {
  return nextSequentialCode(StockTransfer, 'transferNumber', TRANSFER_NUMBER_PREFIX, { tenantId, transaction });
}

function isTransferNumberCollision(error) {
  return (
    error.name === 'SequelizeUniqueConstraintError' &&
    Object.keys(error.fields ?? {}).includes('uq_stock_transfers_tenant_number')
  );
}

function readTransferInput(payload) {
  return {
    toSiteId: requireNumber(payload.toSiteId, 'Destination site', { min: 1 }),
    transferDate: requireBusinessDate(payload.transferDate, 'Transfer date'),
    remarks: optionalText(payload.remarks, 'Remarks', { max: 2000 }),
  };
}

function readTransferItemInput(raw, index) {
  const label = `Item ${index + 1}`;
  return {
    itemId: requireNumber(raw?.itemId, `${label}: item`, { min: 1 }),
    quantity: roundQuantity(requireNumber(raw?.quantity, `${label}: quantity`, { min: 0.001 })),
  };
}

function readTransferItemsInput(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw AppError.badRequest('At least one item is required');
  }
  return rawItems.map(readTransferItemInput);
}

async function assertItemUsable(tenantId, itemId) {
  const item = await Item.findOne({ where: { tenantId, id: itemId } });
  if (!item) throw AppError.badRequest('Item not found');
  if (item.status !== 'active') throw AppError.badRequest('Item is archived and cannot be used');
  return item;
}

const WITH_SITES = [
  { model: Site, as: 'fromSite', attributes: ['name'] },
  { model: Site, as: 'toSite', attributes: ['name'] },
];
const WITH_ITEMS = { model: StockTransferItem, as: 'items', include: [{ model: Item, as: 'item', attributes: ['itemName'] }] };

async function listStockTransfers({ tenantId, auth, query }) {
  const { page, limit, offset, order } = parseListQuery(query, {
    sortableFields: SORTABLE_FIELDS,
    defaultSort: DEFAULT_SORT,
  });

  const where = {};
  const ownSiteIds = allowedSiteIds(auth);
  if (ownSiteIds !== null) {
    where[Op.or] = [{ fromSiteId: siteCondition(ownSiteIds) }, { toSiteId: siteCondition(ownSiteIds) }];
  }

  const status = StockTransfer.STATUSES.includes(query.status) ? query.status : undefined;
  if (status) where.status = status;

  const search = typeof query.search === 'string' ? query.search.trim() : '';
  if (search) where.transferNumber = { [Op.like]: containsPattern(search) };

  const { rows, count } = await repo.findAndCountAll(tenantId, {
    where,
    order,
    limit,
    offset,
    distinct: true,
    include: [...WITH_SITES, WITH_ITEMS],
  });

  return buildListResponse(rows.map(toPublic), { page, limit, total: count });
}

async function getStockTransfer({ tenantId, auth, id }) {
  const transfer = await repo.findByPk(tenantId, id, { include: [...WITH_SITES, WITH_ITEMS] });
  if (!transfer) throw AppError.notFound('Stock transfer not found');
  assertEitherSiteAllowed(auth, transfer.fromSiteId, transfer.toSiteId, 'Stock transfer not found');
  const json = toPublic(transfer);
  // The purchase batches each line left the sending site from; the same batches, at the same cost, reach the other site.
  await attachBatchCost(tenantId, json.items ?? [], 'transferOutTransactionId');
  return json;
}

// Dispatch: the stock leaves the sending site now, dated the transfer date, so it can't be issued again from there.
async function createStockTransfer({ tenantId, auth, actingUserId, payload }) {
  const ownSiteId = ownSiteFor(auth, payload.fromSiteId);
  const fromSiteId = ownSiteId !== null ? ownSiteId : optionalNumber(payload.fromSiteId, 'Source site', { min: 1 });
  if (fromSiteId == null) throw AppError.badRequest('Source site is required');

  const input = readTransferInput(payload);
  if (Number(input.toSiteId) === Number(fromSiteId)) {
    throw AppError.badRequest('Source and destination site must be different');
  }
  await assertSiteAssignable(tenantId, fromSiteId);
  await assertSiteAssignable(tenantId, input.toSiteId);

  const itemsInput = readTransferItemsInput(payload.items);
  const items = [];
  for (const line of itemsInput) items.push(await assertItemUsable(tenantId, line.itemId));

  const transfer = await sequelize.transaction(async (transaction) => {
    await assertItemsCanTakeStock(tenantId, itemsInput.map((line) => line.itemId), transaction);

    let created;
    for (let attempt = 1; attempt <= TRANSFER_NUMBER_GENERATION_ATTEMPTS; attempt += 1) {
      const transferNumber = await generateTransferNumber(tenantId, { transaction });
      try {
        created = await repo.create(
          tenantId,
          {
            fromSiteId,
            toSiteId: input.toSiteId,
            transferDate: input.transferDate,
            remarks: input.remarks,
            dispatchedBy: actingUserId,
            transferNumber,
            status: 'in_transit',
          },
          { transaction }
        );
        break;
      } catch (error) {
        const isLastAttempt = attempt === TRANSFER_NUMBER_GENERATION_ATTEMPTS;
        if (!isTransferNumberCollision(error) || isLastAttempt) throw error;
      }
    }

    const transactionAt = postingTime(input.transferDate);
    const requestedByItem = new Map();
    for (const [index, line] of itemsInput.entries()) {
      const item = items[index];
      const requested = roundQuantity((requestedByItem.get(line.itemId) ?? 0) + line.quantity);
      requestedByItem.set(line.itemId, requested);
      const balance = await StockBalance.findOne({ where: { tenantId, siteId: fromSiteId, itemId: line.itemId }, transaction });
      const onHand = balance ? Number(balance.quantityOnHand) : 0;
      if (requested > onHand) {
        throw AppError.badRequest(`Item ${index + 1} (${item.itemName}): only ${onHand} is at the source site`);
      }

      const transferLine = await StockTransferItem.create(
        { tenantId, stockTransferId: created.id, itemId: line.itemId, uomId: item.baseUomId, quantity: line.quantity, unitCost: 0, totalCost: 0 },
        { transaction }
      );
      const postedOut = await postInventoryTransaction({
        tenantId,
        siteId: fromSiteId,
        itemId: line.itemId,
        uomId: item.baseUomId,
        transactionType: 'TRANSFER_OUT',
        direction: 'OUT',
        quantity: line.quantity,
        referenceType: 'STOCK_TRANSFER_ITEM',
        referenceId: transferLine.id,
        transactionAt,
        remarks: `Dispatched on ${created.transferNumber}`,
        createdBy: actingUserId,
        transaction,
      });
      await transferLine.update(
        { transferOutTransactionId: postedOut.id, unitCost: Number(postedOut.unitCost), totalCost: Number(postedOut.totalCost) },
        { transaction }
      );
    }

    await recordCreate(
      { tenantId, entityType: 'StockTransfer', entityId: created.id, performedBy: actingUserId, after: created },
      { transaction }
    );

    return created;
  });

  return getStockTransfer({ tenantId, auth, id: transfer.id });
}

async function lockInTransit(tenantId, id, transaction) {
  // Checked under the row lock, so the same transfer received or cancelled twice at once can only move once.
  const transfer = await repo.findByPk(tenantId, id, { transaction, lock: transaction.LOCK.UPDATE });
  if (!transfer) throw AppError.notFound('Stock transfer not found');
  return transfer;
}

function assertInTransit(transfer) {
  if (transfer.status === 'completed') throw AppError.conflict('This transfer has already been received');
  if (transfer.status === 'cancelled') throw AppError.conflict('This transfer was cancelled');
}

// Receive: the stock that left the sending site arrives at the receiving site, at exactly the cost it left at, on the
// date it was received.
async function receiveStockTransfer({ tenantId, auth, actingUserId, id, payload = {} }) {
  const receivedDate =
    payload.receivedDate === undefined || payload.receivedDate === null || payload.receivedDate === ''
      ? todayDateOnly()
      : requireBusinessDate(payload.receivedDate, 'Received date');

  const updated = await sequelize.transaction(async (transaction) => {
    const transfer = await lockInTransit(tenantId, id, transaction);
    assertSiteAllowed(auth, transfer.toSiteId, 'Stock transfer not found');
    assertInTransit(transfer);
    if (receivedDate < transfer.transferDate) throw AppError.badRequest('The received date cannot be before the transfer date');

    const lines = await StockTransferItem.findAll({
      where: { tenantId, stockTransferId: transfer.id },
      order: [['id', 'ASC']],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    await assertItemsCanTakeStock(tenantId, lines.map((line) => line.itemId), transaction);

    const transactionAt = postingTime(receivedDate);
    for (const line of lines) {
      const pieces = await costPiecesOf({ tenantId, transactionId: line.transferOutTransactionId, transaction });
      const postedIn = await postInventoryTransaction({
        tenantId,
        siteId: transfer.toSiteId,
        itemId: line.itemId,
        uomId: line.uomId,
        transactionType: 'TRANSFER_IN',
        direction: 'IN',
        quantity: Number(line.quantity),
        unitCost: Number(line.unitCost),
        incomingBatches: pieces,
        totalCostOverride: Number(line.totalCost),
        referenceType: 'STOCK_TRANSFER_ITEM',
        referenceId: line.id,
        transactionAt,
        remarks: `Received on ${transfer.transferNumber}`,
        createdBy: actingUserId,
        transaction,
      });
      await line.update({ transferInTransactionId: postedIn.id }, { transaction });
    }

    const before = transfer.toJSON();
    await transfer.update({ status: 'completed', receivedBy: actingUserId, receivedAt: new Date(), receivedDate }, { transaction });
    await recordUpdate(
      { tenantId, entityType: 'StockTransfer', entityId: transfer.id, performedBy: actingUserId, before, after: transfer },
      { transaction }
    );
    return transfer;
  });

  return getStockTransfer({ tenantId, auth, id: updated.id });
}

// Cancel: the stock in transit goes back to the sending site, into the batches it left, at the same cost.
async function cancelStockTransfer({ tenantId, auth, actingUserId, id }) {
  const updated = await sequelize.transaction(async (transaction) => {
    const transfer = await lockInTransit(tenantId, id, transaction);
    assertSiteAllowed(auth, transfer.fromSiteId, 'Stock transfer not found');
    assertInTransit(transfer);

    const lines = await StockTransferItem.findAll({
      where: { tenantId, stockTransferId: transfer.id },
      order: [['id', 'ASC']],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    for (const line of lines) {
      await postInventoryTransaction({
        tenantId,
        siteId: transfer.fromSiteId,
        itemId: line.itemId,
        uomId: line.uomId,
        transactionType: 'TRANSFER_IN',
        direction: 'IN',
        quantity: Number(line.quantity),
        unitCost: Number(line.unitCost),
        reversesTransactionId: line.transferOutTransactionId,
        totalCostOverride: Number(line.totalCost),
        referenceType: 'STOCK_TRANSFER_ITEM',
        referenceId: line.id,
        remarks: `Returned: ${transfer.transferNumber} cancelled`,
        createdBy: actingUserId,
        transaction,
      });
    }

    const before = transfer.toJSON();
    await transfer.update({ status: 'cancelled', cancelledAt: new Date(), cancelledBy: actingUserId }, { transaction });
    await recordUpdate(
      { tenantId, entityType: 'StockTransfer', entityId: transfer.id, performedBy: actingUserId, before, after: transfer },
      { transaction }
    );
    return transfer;
  });

  return getStockTransfer({ tenantId, auth, id: updated.id });
}

module.exports = {
  listStockTransfers,
  getStockTransfer,
  createStockTransfer,
  receiveStockTransfer,
  cancelStockTransfer,
};
