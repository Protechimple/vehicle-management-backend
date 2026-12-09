const { Op } = require('sequelize');

const { sequelize, Purchase, PurchaseItem, Item, Supplier, Site, UnitOfMeasure, InventoryTransaction, User } = require('../models');
const AppError = require('../utils/AppError');
const { requireText, optionalText, requireNumber, optionalNumber, requireDateOnly } = require('../utils/validation');
const { requireBusinessDate, todayDateOnly } = require('./fuelCommon');
const { parseListQuery, parseEnumFilter, containsPattern } = require('../utils/queryOptions');
const { buildListResponse } = require('../utils/listResponse');
const { createTenantScopedRepository } = require('./tenantScopedRepository');
const { nextSequentialCode } = require('./codeGenerator');
const { recordCreate, recordUpdate } = require('./audit.service');
const { scopeToSite, assertSiteAllowed, ownSiteFor } = require('./siteAccess');
const { assertSiteAssignable } = require('./site.service');
const { postInventoryTransaction, postingTime } = require('./inventoryTransaction.service');
const { assertItemsCanTakeStock } = require('./masterData');

const repo = createTenantScopedRepository(Purchase);

const SORTABLE_FIELDS = ['createdAt', 'purchaseDate', 'purchaseNumber'];
const DEFAULT_SORT = 'createdAt:desc';

const PURCHASE_NUMBER_PREFIX = 'PO-';
const PURCHASE_NUMBER_GENERATION_ATTEMPTS = 5;

function toPublic(purchase) {
  const json = purchase.toPublicJSON();
  if (purchase.supplier) json.supplierName = purchase.supplier.supplierName;
  if (purchase.site) json.siteName = purchase.site.name;
  if (purchase.items) {
    json.items = purchase.items.map((line) => {
      const lineJson = line.toPublicJSON();
      if (line.item) lineJson.itemName = line.item.itemName;
      if (line.uom) lineJson.uomName = line.uom.uomName;
      return lineJson;
    });
  }
  return json;
}

async function generatePurchaseNumber(tenantId, { transaction } = {}) {
  return nextSequentialCode(Purchase, 'purchaseNumber', PURCHASE_NUMBER_PREFIX, { tenantId, transaction });
}

function isPurchaseNumberCollision(error) {
  return (
    error.name === 'SequelizeUniqueConstraintError' &&
    Object.keys(error.fields ?? {}).includes('uq_purchases_tenant_number')
  );
}

function readPurchaseInput(payload, { partial = false } = {}) {
  const input = {};

  if (!partial || payload.supplierId !== undefined) {
    input.supplierId = requireNumber(payload.supplierId, 'Supplier', { min: 1 });
  }
  if (!partial || payload.purchaseDate !== undefined) {
    input.purchaseDate = requireDateOnly(payload.purchaseDate, 'Purchase date');
  }
  if (!partial || payload.remarks !== undefined) {
    input.remarks = optionalText(payload.remarks, 'Remarks', { max: 2000 });
  }

  return input;
}

function readPurchaseItemInput(raw, index) {
  const label = `Item ${index + 1}`;
  const itemId = requireNumber(raw?.itemId, `${label}: item`, { min: 1 });
  const purchasedQuantity = requireNumber(raw?.purchasedQuantity, `${label}: purchased quantity`, { min: 0.001 });
  const unitPrice = requireNumber(raw?.unitPrice, `${label}: unit price`, { min: 0 });
  const taxPercentage = optionalNumber(raw?.taxPercentage, `${label}: tax percentage`, { min: 0 }) ?? 0;

  return { itemId, purchasedQuantity, unitPrice, taxPercentage };
}

function readPurchaseItemsInput(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw AppError.badRequest('At least one item is required');
  }
  return rawItems.map(readPurchaseItemInput);
}

function computeLineAmounts({ purchasedQuantity, unitPrice, taxPercentage }) {
  const subtotal = purchasedQuantity * unitPrice;
  const taxAmount = Math.round(subtotal * (taxPercentage / 100) * 100) / 100;
  const lineTotalAmount = Math.round((subtotal + taxAmount) * 100) / 100;
  return { subtotal, taxAmount, lineTotalAmount };
}

async function assertSupplierUsable(tenantId, supplierId) {
  const supplier = await Supplier.findOne({ where: { tenantId, id: supplierId } });
  if (!supplier) throw AppError.badRequest('Supplier not found');
  if (supplier.status !== 'active') throw AppError.badRequest('Supplier is archived and cannot be used');
  return supplier;
}

async function assertItemUsable(tenantId, itemId) {
  const item = await Item.findOne({ where: { tenantId, id: itemId } });
  if (!item) throw AppError.badRequest('Item not found');
  if (item.status !== 'active') throw AppError.badRequest('Item is archived and cannot be used');
  return item;
}

async function buildValidatedLines(tenantId, itemsInput) {
  const lines = [];
  for (const line of itemsInput) {
    const item = await assertItemUsable(tenantId, line.itemId);
    const { taxAmount, lineTotalAmount } = computeLineAmounts(line);
    lines.push({
      itemId: line.itemId,
      uomId: item.baseUomId,
      purchasedQuantity: line.purchasedQuantity,
      unitPrice: line.unitPrice,
      taxPercentage: line.taxPercentage,
      taxAmount,
      lineTotalAmount,
    });
  }
  return lines;
}

function sumPurchaseTotals(lines) {
  const subtotalAmount = lines.reduce((sum, l) => sum + (l.lineTotalAmount - l.taxAmount), 0);
  const taxAmount = lines.reduce((sum, l) => sum + l.taxAmount, 0);
  const totalAmount = lines.reduce((sum, l) => sum + l.lineTotalAmount, 0);
  return {
    subtotalAmount: Math.round(subtotalAmount * 100) / 100,
    taxAmount: Math.round(taxAmount * 100) / 100,
    totalAmount: Math.round(totalAmount * 100) / 100,
  };
}

async function listPurchases({ tenantId, auth, query }) {
  const { page, limit, offset, order } = parseListQuery(query, {
    sortableFields: SORTABLE_FIELDS,
    defaultSort: DEFAULT_SORT,
  });

  const where = scopeToSite({}, auth, 'siteId');
  const status = parseEnumFilter(query.status, Purchase.STATUSES, 'Status');
  if (status) where.status = status;

  const search = typeof query.search === 'string' ? query.search.trim() : '';
  if (search) where.purchaseNumber = { [Op.like]: containsPattern(search) };

  const { rows, count } = await repo.findAndCountAll(tenantId, { where, order, limit, offset });

  return buildListResponse(rows.map(toPublic), { page, limit, total: count });
}

async function getPurchase({ tenantId, auth, id }) {
  // Names come with the document, so it still reads correctly after a record it used is archived.
  const purchase = await repo.findByPk(tenantId, id, {
    include: [
      { model: Supplier, as: 'supplier', attributes: ['supplierName'] },
      { model: Site, as: 'site', attributes: ['name'] },
      {
        model: PurchaseItem,
        as: 'items',
        include: [
          { model: Item, as: 'item', attributes: ['itemName'] },
          { model: UnitOfMeasure, as: 'uom', attributes: ['uomName'] },
        ],
      },
    ],
  });
  if (!purchase) throw AppError.notFound('Purchase not found');
  assertSiteAllowed(auth, purchase.siteId, 'Purchase not found');
  return { ...toPublic(purchase), ...(await receiptsOf(tenantId, purchase)) };
}

// Every time stock was received on this purchase, and what was ordered, received and not received, all incl. tax.
async function receiptsOf(tenantId, purchase) {
  const lines = purchase.items ?? [];
  const lineById = new Map(lines.map((l) => [l.id, l]));
  const postings = lines.length
    ? await InventoryTransaction.findAll({
        where: { tenantId, transactionType: 'PURCHASE_RECEIPT', referenceType: 'PURCHASE_ITEM', referenceId: lines.map((l) => l.id) },
        order: [['transactionAt', 'ASC'], ['id', 'ASC']],
      })
    : [];
  const users = postings.length ? await User.findAll({ where: { tenantId, id: [...new Set(postings.map((p) => p.createdBy))] }, attributes: ['id', 'name'] }) : [];
  const userNames = new Map(users.map((u) => [u.id, u.name]));

  const receipts = postings.map((p) => {
    const line = lineById.get(Number(p.referenceId));
    return {
      id: p.id,
      receivedAt: p.transactionAt,
      itemId: p.itemId,
      itemName: line?.item?.itemName ?? null,
      uomName: line?.uom?.uomName ?? null,
      quantity: Number(p.quantity),
      unitCost: Number(p.unitCost),
      totalCost: Number(p.totalCost),
      receivedByName: userNames.get(p.createdBy) ?? null,
    };
  });
  const round = (v) => Math.round(v * 100) / 100;
  const orderedValue = Number(purchase.totalAmount);
  const receivedValue = round(receipts.reduce((sum, r) => sum + r.totalCost, 0));
  // Not received: what is still to come, or for a closed purchase what never came.
  const pendingValue = round(
    lines.reduce((sum, l) => sum + Math.max(Number(l.purchasedQuantity) - Number(l.receivedQuantity), 0) * l.unitPriceInclTax, 0)
  );
  return { receipts, orderedValue, receivedValue, pendingValue };
}

async function createPurchase({ tenantId, auth, actingUserId, payload }) {
  const ownSiteId = ownSiteFor(auth, payload.siteId);
  const siteId = ownSiteId !== null ? ownSiteId : optionalNumber(payload.siteId, 'Site', { min: 1 });
  if (siteId == null) throw AppError.badRequest('Site is required');
  await assertSiteAssignable(tenantId, siteId);

  const input = readPurchaseInput(payload);
  await assertSupplierUsable(tenantId, input.supplierId);

  const itemsInput = readPurchaseItemsInput(payload.items);
  const lines = await buildValidatedLines(tenantId, itemsInput);
  const totals = sumPurchaseTotals(lines);

  const purchase = await sequelize.transaction(async (transaction) => {
    let created;
    for (let attempt = 1; attempt <= PURCHASE_NUMBER_GENERATION_ATTEMPTS; attempt += 1) {
      const purchaseNumber = await generatePurchaseNumber(tenantId, { transaction });
      try {
        created = await repo.create(
          tenantId,
          {
            siteId,
            ...input,
            ...totals,
            purchaseNumber,
            status: 'draft',
            createdBy: actingUserId,
            updatedBy: actingUserId,
          },
          { transaction }
        );
        break;
      } catch (error) {
        const isLastAttempt = attempt === PURCHASE_NUMBER_GENERATION_ATTEMPTS;
        if (!isPurchaseNumberCollision(error) || isLastAttempt) throw error;
      }
    }

    for (const line of lines) {
      await PurchaseItem.create(
        { tenantId, purchaseId: created.id, ...line },
        { transaction }
      );
    }

    await recordCreate(
      { tenantId, entityType: 'Purchase', entityId: created.id, performedBy: actingUserId, after: created },
      { transaction }
    );

    return created;
  });

  return getPurchase({ tenantId, auth, id: purchase.id });
}

async function updatePurchase({ tenantId, auth, actingUserId, id, payload }) {
  const updated = await sequelize.transaction(async (transaction) => {
    // The row lock makes this take turns with a receive of the same purchase.
    const purchase = await repo.findByPk(tenantId, id, { transaction, lock: transaction.LOCK.UPDATE });
    if (!purchase) throw AppError.notFound('Purchase not found');
    assertSiteAllowed(auth, purchase.siteId, 'Purchase not found');

    if (purchase.status !== 'draft') {
      throw AppError.conflict('This purchase has already been received and can no longer be edited');
    }

    const input = readPurchaseInput(payload, { partial: true });
    // Only a new supplier is checked: a draft may keep one that was archived after it was chosen.
    if (input.supplierId !== undefined && input.supplierId !== purchase.supplierId) {
      await assertSupplierUsable(tenantId, input.supplierId);
    }

    const hasNewItems = payload.items !== undefined;
    const lines = hasNewItems
      ? await buildValidatedLines(tenantId, readPurchaseItemsInput(payload.items))
      : null;

    const before = purchase.toJSON();
    const fields = { ...input, updatedBy: actingUserId };

    if (lines) {
      Object.assign(fields, sumPurchaseTotals(lines));
      await PurchaseItem.destroy({ where: { tenantId, purchaseId: purchase.id }, transaction });
      for (const line of lines) {
        await PurchaseItem.create({ tenantId, purchaseId: purchase.id, ...line }, { transaction });
      }
    }

    await purchase.update(fields, { transaction });

    await recordUpdate(
      { tenantId, entityType: 'Purchase', entityId: purchase.id, performedBy: actingUserId, before, after: purchase },
      { transaction }
    );

    return purchase;
  });

  return getPurchase({ tenantId, auth, id: updated.id });
}

// Receiving can happen in parts: each receipt takes what came this time, up to what is still to come on each line, and
// adds it to stock on the date it came. The purchase is "partially_received" until every line has all of it.
const RECEIVABLE = ['draft', 'partially_received'];

async function receivePurchase({ tenantId, auth, actingUserId, id, payload }) {
  const receivedDate =
    payload?.receivedDate === undefined || payload?.receivedDate === null || payload?.receivedDate === ''
      ? todayDateOnly()
      : requireBusinessDate(payload.receivedDate, 'Received date');

  const updated = await sequelize.transaction(async (transaction) => {
    // Checked under the row lock, so the same purchase received twice at once can only post once.
    // These reads stay locking: a plain read here would start the snapshot before stock postings take their turn.
    const purchase = await repo.findByPk(tenantId, id, { transaction, lock: transaction.LOCK.UPDATE });
    if (!purchase) throw AppError.notFound('Purchase not found');
    assertSiteAllowed(auth, purchase.siteId, 'Purchase not found');

    if (!RECEIVABLE.includes(purchase.status)) {
      throw AppError.conflict(purchase.status === 'closed' ? 'This purchase is closed, so nothing more can be received on it' : 'This purchase has already been fully received');
    }
    if (receivedDate < purchase.purchaseDate) throw AppError.badRequest('The received date cannot be before the purchase date');

    const lines = await PurchaseItem.findAll({
      where: { tenantId, purchaseId: purchase.id },
      order: [['id', 'ASC']],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (lines.length === 0) throw AppError.badRequest('This purchase has no items to receive');

    const remainingOf = (line) => Math.round((Number(line.purchasedQuantity) - Number(line.receivedQuantity)) * 1000) / 1000;

    // What came this time, line by line. Without a list, everything still to come is received.
    const now = new Map();
    if (Array.isArray(payload?.items)) {
      for (const [index, entry] of payload.items.entries()) {
        const purchaseItemId = requireNumber(entry?.purchaseItemId, `Item ${index + 1}`, { min: 1 });
        const quantity = Math.round(requireNumber(entry?.quantity ?? entry?.receivedQuantity, `Item ${index + 1}: quantity received`, { min: 0 }) * 1000) / 1000;
        const line = lines.find((l) => l.id === purchaseItemId);
        if (!line) throw AppError.badRequest(`Item ${index + 1} is not on this purchase`);
        if (now.has(purchaseItemId)) throw AppError.badRequest(`Item ${index + 1} is listed twice`);
        if (quantity > remainingOf(line)) {
          throw AppError.badRequest(`Item ${index + 1}: only ${remainingOf(line)} is still to come on this purchase`);
        }
        now.set(purchaseItemId, quantity);
      }
    } else {
      for (const line of lines) now.set(line.id, remainingOf(line));
    }
    if (![...now.values()].some((q) => q > 0)) throw AppError.badRequest('Enter the quantity received for at least one item');

    await assertItemsCanTakeStock(tenantId, lines.filter((l) => (now.get(l.id) ?? 0) > 0).map((l) => l.itemId), transaction);

    const transactionAt = postingTime(receivedDate);
    for (const line of lines) {
      const quantity = now.get(line.id) ?? 0;
      if (quantity <= 0) continue;

      await postInventoryTransaction({
        tenantId,
        siteId: purchase.siteId,
        itemId: line.itemId,
        uomId: line.uomId,
        transactionType: 'PURCHASE_RECEIPT',
        direction: 'IN',
        quantity,
        unitCost: line.unitPriceInclTax,
        // The batch remembers this purchase line, so wherever its stock goes its purchase rate and GST can be shown.
        incomingBatches: [{ quantity, unitCost: line.unitPriceInclTax, receivedAt: transactionAt, purchaseItemId: line.id }],
        referenceType: 'PURCHASE_ITEM',
        referenceId: line.id,
        transactionAt,
        createdBy: actingUserId,
        transaction,
      });

      const receivedQuantity = Math.round((Number(line.receivedQuantity) + quantity) * 1000) / 1000;
      await line.update(
        { receivedQuantity, lineStatus: receivedQuantity >= Number(line.purchasedQuantity) ? 'received' : 'pending' },
        { transaction }
      );
    }

    const allIn = lines.every((l) => Number(l.receivedQuantity) >= Number(l.purchasedQuantity));
    const before = purchase.toJSON();
    await purchase.update({ status: allIn ? 'received' : 'partially_received', updatedBy: actingUserId }, { transaction });

    await recordUpdate(
      { tenantId, entityType: 'Purchase', entityId: purchase.id, performedBy: actingUserId, before, after: purchase },
      { transaction }
    );

    return purchase;
  });

  return getPurchase({ tenantId, auth, id: updated.id });
}

// The rest of a partly received purchase will not come. Nothing moves in stock: what came stays, and the purchase shows
// what was not received.
async function closePurchase({ tenantId, auth, actingUserId, id, payload }) {
  const reason = requireText(payload?.reason, 'Reason', { max: 500 });

  const updated = await sequelize.transaction(async (transaction) => {
    const purchase = await repo.findByPk(tenantId, id, { transaction, lock: transaction.LOCK.UPDATE });
    if (!purchase) throw AppError.notFound('Purchase not found');
    assertSiteAllowed(auth, purchase.siteId, 'Purchase not found');
    if (purchase.status !== 'partially_received') {
      throw AppError.conflict(
        purchase.status === 'draft' ? 'Nothing has been received on this purchase yet, so it cannot be closed' : `This purchase is already ${purchase.status === 'closed' ? 'closed' : 'fully received'}`
      );
    }

    const before = purchase.toJSON();
    await purchase.update({ status: 'closed', closeReason: reason, closedAt: new Date(), closedBy: actingUserId, updatedBy: actingUserId }, { transaction });
    await recordUpdate(
      { tenantId, entityType: 'Purchase', entityId: purchase.id, performedBy: actingUserId, before, after: purchase },
      { transaction }
    );
    return purchase;
  });

  return getPurchase({ tenantId, auth, id: updated.id });
}

module.exports = {
  listPurchases,
  getPurchase,
  createPurchase,
  updatePurchase,
  receivePurchase,
  closePurchase,
};
