const { Op, Transaction, QueryTypes } = require('sequelize');

const { sequelize, InventoryTransaction, StockBalance, StockBatch, StockBatchMovement, Item } = require('../models');
const AppError = require('../utils/AppError');
const { nextSequentialCode } = require('./codeGenerator');

const TRANSACTION_NUMBER_PREFIX = 'TXN-';
const TRANSACTION_NUMBER_GENERATION_ATTEMPTS = 5;
const QUANTITY_EPSILON = 0.0005;

const BATCH_SOURCE_BY_TRANSACTION_TYPE = {
  PURCHASE_RECEIPT: 'PURCHASE_RECEIPT',
  ISSUE_REVERSAL: 'ISSUE_REVERSAL',
  ADJUSTMENT: 'ADJUSTMENT',
  TRANSFER_IN: 'TRANSFER_IN',
};

const round = (value, places) => {
  const factor = 10 ** places;
  return Math.round((value + Number.EPSILON) * factor) / factor;
};
const roundQuantity = (value) => round(value, 3);
const roundMoney = (value) => round(value, 2);
const roundUnitCost = (value) => round(value, 4);

// A posting's value with its sign: what came in adds, what went out takes away. An adjustment's direction is on its line.
const SIGNED_VALUE = `CASE WHEN t.transaction_type IN ('ISSUE', 'TRANSFER_OUT') THEN -t.total_cost
                         WHEN t.transaction_type = 'ADJUSTMENT' THEN SIGN(sai.adjustment_quantity) * t.total_cost
                         ELSE t.total_cost END`;
const SIGNED_JOIN = `LEFT JOIN stock_adjustment_items sai
                       ON t.transaction_type = 'ADJUSTMENT' AND t.reference_type = 'STOCK_ADJUSTMENT_ITEM' AND sai.id = t.reference_id`;

// The value of stock held, by site and item, from the ledger — the same figures the Stock Register adds up, so the
// Stock page and the register always agree. Map of "siteId:itemId" -> value.
async function ledgerValues(tenantId, pairs, transaction) {
  if (pairs.length === 0) return new Map();
  const rows = await sequelize.query(
    `SELECT t.site_id AS siteId, t.item_id AS itemId, SUM(${SIGNED_VALUE}) AS value
       FROM inventory_transactions t ${SIGNED_JOIN}
      WHERE t.tenant_id = :tenantId AND t.status = 'posted' AND (t.site_id, t.item_id) IN (:pairs)
      GROUP BY t.site_id, t.item_id`,
    { replacements: { tenantId, pairs: pairs.map((p) => [p.siteId, p.itemId]) }, type: QueryTypes.SELECT, transaction }
  );
  return new Map(rows.map((r) => [`${r.siteId}:${r.itemId}`, roundMoney(Number(r.value))]));
}

async function generateTransactionNumber(tenantId, { transaction } = {}) {
  return nextSequentialCode(InventoryTransaction, 'transactionNumber', TRANSACTION_NUMBER_PREFIX, { tenantId, transaction });
}

function isTransactionNumberCollision(error) {
  return (
    error.name === 'SequelizeUniqueConstraintError' &&
    Object.keys(error.fields ?? {}).includes('uq_inventory_transactions_tenant_number')
  );
}

async function alignBatchesWithBalance({ tenantId, key, quantityOnHand, transaction }) {
  const batches = await StockBatch.findAll({
    where: { tenantId, ...key, remainingQuantity: { [Op.gt]: 0 } },
    order: [['receivedAt', 'ASC'], ['id', 'ASC']],
    transaction,
    lock: Transaction.LOCK.UPDATE,
  });
  const inBatches = roundQuantity(batches.reduce((sum, b) => sum + Number(b.remainingQuantity), 0));
  const gap = roundQuantity(quantityOnHand - inBatches);

  // Stock always goes out of a batch at that batch's own purchase cost. Stock with no batch behind it would have no
  // purchase cost to go out at, so it is never made up from an average: the posting is refused instead.
  if (gap > QUANTITY_EPSILON) {
    throw AppError.conflict(
      `${roundQuantity(gap)} of this item at this site is not in any purchase batch, so its purchase cost is not known. Ask the Admin to check the stock records.`
    );
  }

  let excess = -gap;
  for (const batch of batches) {
    if (excess <= QUANTITY_EPSILON) break;
    const available = Number(batch.remainingQuantity);
    const take = roundQuantity(Math.min(available, excess));
    await batch.update({ remainingQuantity: roundQuantity(available - take) }, { transaction });
    excess = roundQuantity(excess - take);
  }
}

// The local calendar day of a moment, as YYYY-MM-DD.
function dayOf(moment) {
  const d = new Date(moment);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// The day each batch reached this site: the day of the posting that brought it here (a transfer keeps its original
// receivedAt for oldest-first order, but it reached this site when the transfer was received).
async function arrivalDays(tenantId, batches, transaction) {
  const ids = [...new Set(batches.map((b) => b.inventoryTransactionId).filter(Boolean))];
  const postings = ids.length ? await InventoryTransaction.findAll({ where: { tenantId, id: ids }, attributes: ['id', 'transactionAt'], transaction }) : [];
  const postedAt = new Map(postings.map((p) => [Number(p.id), p.transactionAt]));
  return new Map(batches.map((b) => [b.id, dayOf(postedAt.get(Number(b.inventoryTransactionId)) ?? b.receivedAt)]));
}

// Stock taken out on a date can only be stock that was at the site on that date. Stock that arrived later is skipped;
// if what was there is not enough, nothing is taken and the posting is refused.
class StockNotThereYet extends Error {
  constructor(availableThen, day) {
    super('stock not there yet');
    this.availableThen = availableThen;
    this.day = day;
  }
}

async function consumeOldestBatches({ tenantId, key, quantity, transactionAt, transaction }) {
  const batches = await StockBatch.findAll({
    where: { tenantId, ...key, remainingQuantity: { [Op.gt]: 0 } },
    order: [['receivedAt', 'ASC'], ['id', 'ASC']],
    transaction,
    lock: Transaction.LOCK.UPDATE,
  });

  const day = dayOf(transactionAt);
  const arrived = await arrivalDays(tenantId, batches, transaction);
  const usable = batches.filter((b) => arrived.get(b.id) <= day);
  if (usable.length < batches.length) {
    const availableThen = roundQuantity(usable.reduce((sum, b) => sum + Number(b.remainingQuantity), 0));
    if (availableThen + QUANTITY_EPSILON < quantity) throw new StockNotThereYet(availableThen, day);
  }

  const pieces = [];
  let left = quantity;
  for (const batch of usable) {
    if (left <= QUANTITY_EPSILON) break;
    const available = Number(batch.remainingQuantity);
    const take = roundQuantity(Math.min(available, left));
    if (take <= 0) continue;
    await batch.update({ remainingQuantity: roundQuantity(available - take) }, { transaction });
    pieces.push({ batch, movementType: 'CONSUME', quantity: take, unitCost: Number(batch.unitCost), receivedAt: batch.receivedAt });
    left = roundQuantity(left - take);
  }

  // Never valued at an average: every unit that goes out must come from a batch.
  if (left > QUANTITY_EPSILON) {
    throw AppError.conflict('Not enough stock in purchase batches at this site for this quantity.');
  }

  return pieces;
}

async function restoreIntoOriginalBatches({ tenantId, quantity, reversesTransactionId, transaction }) {
  const [consumed, alreadyRestored] = await Promise.all([
    StockBatchMovement.findAll({
      where: { tenantId, inventoryTransactionId: reversesTransactionId, movementType: 'CONSUME' },
      order: [['id', 'DESC']],
      transaction,
    }),
    StockBatchMovement.findAll({
      where: { tenantId, reversesTransactionId, movementType: 'RESTORE' },
      transaction,
    }),
  ]);

  const restoredByBatch = new Map();
  for (const movement of alreadyRestored) {
    restoredByBatch.set(movement.stockBatchId, (restoredByBatch.get(movement.stockBatchId) ?? 0) + Number(movement.quantity));
  }

  const pieces = [];
  let left = quantity;
  for (const movement of consumed) {
    if (left <= QUANTITY_EPSILON) break;
    const restored = restoredByBatch.get(movement.stockBatchId) ?? 0;
    const restorable = roundQuantity(Number(movement.quantity) - restored);
    if (restorable <= 0) continue;
    const put = roundQuantity(Math.min(restorable, left));
    restoredByBatch.set(movement.stockBatchId, restored + put);

    const batch = await StockBatch.findOne({
      where: { tenantId, id: movement.stockBatchId },
      transaction,
      lock: Transaction.LOCK.UPDATE,
    });
    await batch.update({ remainingQuantity: roundQuantity(Number(batch.remainingQuantity) + put) }, { transaction });
    pieces.push({ batch, movementType: 'RESTORE', quantity: put, unitCost: Number(batch.unitCost), receivedAt: batch.receivedAt });
    left = roundQuantity(left - put);
  }

  return { pieces, left };
}

async function createIncomingBatches({ tenantId, key, specs, sourceType, transaction }) {
  const pieces = [];
  for (const spec of specs) {
    const quantity = roundQuantity(spec.quantity);
    if (quantity <= 0) continue;
    const batch = await StockBatch.create(
      {
        tenantId,
        ...key,
        unitCost: spec.unitCost,
        receivedQuantity: quantity,
        remainingQuantity: quantity,
        receivedAt: spec.receivedAt,
        sourceType,
        purchaseItemId: spec.purchaseItemId ?? null,
        originBatchId: spec.originBatchId ?? null,
      },
      { transaction }
    );
    pieces.push({ batch, movementType: 'RECEIVE', quantity, unitCost: Number(spec.unitCost), receivedAt: spec.receivedAt });
  }
  return pieces;
}

async function batchStockValue({ tenantId, key, transaction }) {
  const batches = await StockBatch.findAll({
    where: { tenantId, ...key, remainingQuantity: { [Op.gt]: 0 } },
    attributes: ['remainingQuantity', 'unitCost'],
    transaction,
  });
  return batches.reduce((sum, b) => sum + Number(b.remainingQuantity) * Number(b.unitCost), 0);
}

async function postInventoryTransaction({
  tenantId,
  siteId,
  itemId,
  uomId,
  transactionType,
  direction,
  quantity,
  unitCost = 0,
  incomingBatches = null,
  reversesTransactionId = null,
  referenceType = null,
  referenceId = null,
  transactionAt = new Date(),
  remarks = null,
  createdBy,
  transaction,
  // When given, the stock on hand must still be exactly this when the posting takes its lock (a stock count checks the
  // quantity it was worked out from); otherwise `changedMessage` is the error.
  expectedOnHand = null,
  changedMessage = null,
  // For an IN posting: the exact value it carries, when it must match another posting (a transfer's two ends).
  totalCostOverride = null,
}) {
  if (direction !== 'IN' && direction !== 'OUT') {
    throw new Error(`postInventoryTransaction: direction must be "IN" or "OUT", got "${direction}"`);
  }
  if (!(quantity > 0)) {
    throw new Error('postInventoryTransaction: quantity must be a positive number');
  }

  // Reserving the number first makes every posting in an organization lock in one order: number, then stock.
  let transactionNumber = await generateTransactionNumber(tenantId, { transaction });

  let balance = await StockBalance.findOne({
    where: { tenantId, siteId, itemId },
    transaction,
    lock: Transaction.LOCK.UPDATE,
  });

  const existingQuantity = balance ? Number(balance.quantityOnHand) : 0;
  const existingAverageCost = balance ? Number(balance.averageUnitCost) : 0;
  const existingReserved = balance ? Number(balance.reservedQuantity) : 0;

  if (expectedOnHand !== null && roundQuantity(existingQuantity) !== roundQuantity(expectedOnHand)) {
    throw AppError.conflict(changedMessage ?? 'The stock changed while this was being entered. Check it and save again.');
  }

  const delta = direction === 'IN' ? quantity : -quantity;
  const nextQuantity = roundQuantity(existingQuantity + delta);

  if (nextQuantity < 0) {
    throw AppError.conflict('This would take stock below zero — not enough quantity on hand.');
  }

  const key = { siteId, itemId };
  await alignBatchesWithBalance({ tenantId, key, quantityOnHand: existingQuantity, transaction });
  let pieces;

  if (direction === 'OUT') {
    try {
      pieces = await consumeOldestBatches({ tenantId, key, quantity, transactionAt, transaction });
    } catch (error) {
      if (!(error instanceof StockNotThereYet)) throw error;
      const item = await Item.findOne({ where: { tenantId, id: itemId }, attributes: ['itemName'], transaction });
      const [y, m, d] = error.day.split('-').map(Number);
      const when = new Date(y, m - 1, d).toLocaleDateString('en-IN', { dateStyle: 'medium' });
      throw AppError.conflict(
        `On ${when} only ${error.availableThen} of ${item?.itemName ?? 'this item'} was at this site. Stock that arrived later can't be used on an earlier date — use a later date, or first remove the later entries that used the earlier stock.`
      );
    }
  } else {
    pieces = [];
    let left = quantity;
    if (reversesTransactionId) {
      const restored = await restoreIntoOriginalBatches({ tenantId, quantity, reversesTransactionId, transaction });
      pieces.push(...restored.pieces);
      left = restored.left;
    }
    if (left > QUANTITY_EPSILON) {
      const specs =
        Array.isArray(incomingBatches) && incomingBatches.length > 0
          ? incomingBatches
          : [{ quantity: left, unitCost, receivedAt: transactionAt }];
      const sourceType = BATCH_SOURCE_BY_TRANSACTION_TYPE[transactionType] ?? 'ADJUSTMENT';
      pieces.push(...(await createIncomingBatches({ tenantId, key, specs, sourceType, transaction })));
    }
  }

  let totalCost = roundMoney(pieces.reduce((sum, p) => sum + p.quantity * p.unitCost, 0));
  if (direction === 'OUT' && nextQuantity === 0) {
    // The last of an item at a site takes exactly the value its ledger still holds, so no paise are left behind.
    const held = (await ledgerValues(tenantId, [key], transaction)).get(`${siteId}:${itemId}`) ?? 0;
    totalCost = roundMoney(Math.max(held, 0));
  } else if (direction === 'IN' && totalCostOverride !== null) {
    // Stock arriving from a transfer is worth exactly what left the other site.
    totalCost = roundMoney(totalCostOverride);
  }
  const entryUnitCost = roundUnitCost(totalCost / quantity);

  const stockValue = await batchStockValue({ tenantId, key, transaction });
  const nextAverageCost = nextQuantity > 0 ? roundUnitCost(stockValue / nextQuantity) : existingAverageCost;

  const balanceFields = {
    quantityOnHand: nextQuantity,
    availableQuantity: nextQuantity - existingReserved,
    averageUnitCost: nextAverageCost,
    lastTransactionAt: transactionAt,
  };

  if (balance) {
    await balance.update(balanceFields, { transaction });
  } else {
    balance = await StockBalance.create(
      { tenantId, siteId, itemId, reservedQuantity: 0, ...balanceFields },
      { transaction }
    );
  }

  let created;
  for (let attempt = 1; attempt <= TRANSACTION_NUMBER_GENERATION_ATTEMPTS; attempt += 1) {
    if (attempt > 1) transactionNumber = await generateTransactionNumber(tenantId, { transaction });
    try {
      created = await InventoryTransaction.create(
        {
          tenantId,
          siteId,
          itemId,
          transactionNumber,
          transactionType,
          quantity,
          uomId,
          unitCost: entryUnitCost,
          totalCost,
          referenceType,
          referenceId,
          transactionAt,
          remarks,
          createdBy,
        },
        { transaction }
      );
      break;
    } catch (error) {
      const isLastAttempt = attempt === TRANSACTION_NUMBER_GENERATION_ATTEMPTS;
      if (!isTransactionNumberCollision(error) || isLastAttempt) throw error;
    }
  }

  const movements = [];
  for (const piece of pieces) {
    if (!piece.batch) continue;
    if (piece.movementType === 'RECEIVE') {
      await piece.batch.update({ inventoryTransactionId: created.id }, { transaction });
    }
    movements.push({
      tenantId,
      stockBatchId: piece.batch.id,
      inventoryTransactionId: created.id,
      movementType: piece.movementType,
      quantity: piece.quantity,
      unitCost: piece.unitCost,
      reversesTransactionId: piece.movementType === 'RESTORE' ? reversesTransactionId : null,
    });
  }
  if (movements.length > 0) {
    await StockBatchMovement.bulkCreate(movements, { transaction });
  }

  created.costPieces = pieces.map((p) => ({ quantity: p.quantity, unitCost: p.unitCost, receivedAt: p.receivedAt }));
  return created;
}

// The cost layers an OUT posting took (oldest first), so the same stock can arrive elsewhere later at exactly that cost:
// a transfer is taken from its site on dispatch and added to the other site when received.
async function costPiecesOf({ tenantId, transactionId, transaction }) {
  const posted = await InventoryTransaction.findOne({ where: { tenantId, id: transactionId }, transaction });
  if (!posted) throw new Error(`costPiecesOf: inventory transaction ${transactionId} not found`);
  const movements = await StockBatchMovement.findAll({
    where: { tenantId, inventoryTransactionId: transactionId, movementType: 'CONSUME' },
    order: [['id', 'ASC']],
    transaction,
  });
  const batches = movements.length
    ? await StockBatch.findAll({ where: { tenantId, id: movements.map((m) => m.stockBatchId) }, attributes: ['id', 'receivedAt', 'purchaseItemId', 'originBatchId'], transaction })
    : [];
  const batchById = new Map(batches.map((b) => [b.id, b]));

  // Each piece keeps the purchase it was bought on, so the batch it makes at the other site still shows that purchase.
  const pieces = movements.map((m) => {
    const batch = batchById.get(m.stockBatchId);
    return {
      quantity: Number(m.quantity),
      unitCost: Number(m.unitCost),
      receivedAt: batch?.receivedAt ?? posted.transactionAt,
      purchaseItemId: batch?.purchaseItemId ?? null,
      originBatchId: batch ? (batch.originBatchId ?? batch.id) : null,
    };
  });
  // Anything not taken from a batch was valued at the site's average; it is whatever quantity and cost are left over.
  const quantityLeft = roundQuantity(Number(posted.quantity) - pieces.reduce((sum, p) => sum + p.quantity, 0));
  if (quantityLeft > QUANTITY_EPSILON) {
    const costLeft = Number(posted.totalCost) - pieces.reduce((sum, p) => sum + p.quantity * p.unitCost, 0);
    pieces.push({ quantity: quantityLeft, unitCost: Math.max(costLeft, 0) / quantityLeft, receivedAt: posted.transactionAt });
  }
  return pieces;
}

// The moment a business date (YYYY-MM-DD) is posted at: now when it is today, otherwise midday of that day, so it
// lands on that day in every report.
function postingTime(dateOnly) {
  const [year, month, day] = dateOnly.split('-').map(Number);
  const now = new Date();
  if (now.getFullYear() === year && now.getMonth() === month - 1 && now.getDate() === day) return now;
  return new Date(year, month - 1, day, 12, 0, 0);
}

module.exports = { postInventoryTransaction, costPiecesOf, postingTime, ledgerValues, SIGNED_VALUE, SIGNED_JOIN };
