const { QueryTypes } = require('sequelize');

const { sequelize } = require('../models');
const { roundQuantity, roundMoney, roundUnitCost } = require('./fuelCommon');

// Centring purchase batches — Centring's own, never mixed with Inventory's. Every purchase line is a batch with its own
// base price, GST % and cost per unit incl. GST. Every quantity that comes into or leaves a site (its store, or its
// workers' hands) is a "move" of a batch at that batch's own cost:
//   purchase                 +store at the site, a new batch
//   stock count (found)      +store at the site, a new "found" batch at the rate of the site's last purchase batch
//   dispatch                 −store at the sending site (leg 1) on the dispatch date; +store at the receiving site
//                            (leg 0) on the received date, for what arrived — the same batches at the same cost
//   Found (missing found)    +store at the receiving site, from the batches that went missing
//   scrap, lost, used, count −store at the site
//   issue                    −store, +workers at the site
//   return                   −workers, +store at the site; what came back damaged, lost or used then leaves the store
//                            as scrap, loss or used — the very batches that came back
// Stock always leaves oldest batch first (by purchase date). Nothing is ever valued at an average or a latest rate.

const EPSILON = 0.0005;

// The moves that count: those of active entries, and of dispatches that were not cancelled. Uses :tenantId.
const ACTIVE_MOVES_SQL = `
  SELECT m.id, m.batch_id, m.entry_id, m.line_id, m.site_id, m.item_id, m.leg, m.place, m.quantity, m.amount, m.move_date
    FROM centring_batch_moves m JOIN centring_entries e ON e.id = m.entry_id
   WHERE m.tenant_id = :tenantId AND e.status = 'active' AND (e.entry_type <> 'dispatch' OR e.dispatch_status IN ('in_transit', 'received'))`;

const asDay = (value) => (value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10));

async function createBatch(tenantId, { itemId, originEntryId, originLineId, kind, unitPrice, taxPercent = 0, batchDate }, transaction) {
  const unitCost = roundUnitCost(Number(unitPrice) * (1 + Number(taxPercent) / 100));
  const [id] = await sequelize.query(
    `INSERT INTO centring_batches (tenant_id, item_id, origin_entry_id, origin_line_id, kind, unit_price, tax_percent, unit_cost, batch_date, created_at)
     VALUES (:tenantId, :itemId, :originEntryId, :originLineId, :kind, :unitPrice, :taxPercent, :unitCost, :batchDate, NOW())`,
    { replacements: { tenantId, itemId, originEntryId, originLineId, kind, unitPrice, taxPercent, unitCost, batchDate }, type: QueryTypes.INSERT, transaction }
  );
  return { id: Number(id), unitCost };
}

// rows: { batchId, entryId, lineId, siteId, itemId, leg, place, quantity (signed), amount (signed), moveDate }
async function writeMoves(tenantId, rows, transaction) {
  const kept = rows.filter((r) => Math.abs(r.quantity) > EPSILON);
  if (kept.length === 0) return;
  const values = kept.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())').join(', ');
  const replacements = kept.flatMap((r) => [
    tenantId,
    r.batchId,
    r.entryId,
    r.lineId,
    r.siteId,
    r.itemId,
    r.leg ?? 0,
    r.place ?? 'store',
    roundQuantity(r.quantity),
    roundMoney(r.amount),
    r.moveDate,
  ]);
  await sequelize.query(
    `INSERT INTO centring_batch_moves (tenant_id, batch_id, entry_id, line_id, site_id, item_id, leg, place, quantity, amount, move_date, created_at) VALUES ${values}`,
    { replacements, type: QueryTypes.INSERT, transaction }
  );
}

// Takes `quantity` from a list of holdings { batchId, quantity, amount, unitCost }, oldest first. A piece that takes all
// that is left of a holding takes all of its value, so no paise are left behind; a part takes quantity × the batch cost.
function takeOldestFirst(holdings, quantity) {
  const pieces = [];
  let left = roundQuantity(quantity);
  for (const h of holdings) {
    if (left <= EPSILON) break;
    if (h.quantity <= EPSILON) continue;
    const take = roundQuantity(Math.min(h.quantity, left));
    const all = roundQuantity(h.quantity - take) <= EPSILON;
    const amount = all ? roundMoney(Math.max(h.amount, 0)) : roundMoney(take * h.unitCost);
    pieces.push({ batchId: h.batchId, quantity: take, amount, unitCost: h.unitCost });
    left = roundQuantity(left - take);
  }
  return { pieces, left };
}

// What a site's store (or workers) holds of an item, batch by batch, oldest first, that can be used on `date`: never
// more than it held at the end of that day, nor at the end of any later day (so a later entry is never left short).
async function usableHoldings(tenantId, { siteId, itemId, date, place = 'store' }, transaction) {
  const rows = await sequelize.query(
    `SELECT x.batch_id AS batchId, x.move_date AS moveDate, SUM(x.quantity) AS quantity, SUM(x.amount) AS amount,
            b.unit_cost AS unitCost, b.batch_date AS batchDate
       FROM (${ACTIVE_MOVES_SQL}) x JOIN centring_batches b ON b.id = x.batch_id
      WHERE x.site_id = :siteId AND x.item_id = :itemId AND x.place = :place
      GROUP BY x.batch_id, x.move_date, b.unit_cost, b.batch_date
      ORDER BY b.batch_date ASC, x.batch_id ASC, x.move_date ASC`,
    { replacements: { tenantId, siteId, itemId, place }, type: QueryTypes.SELECT, transaction }
  );
  const byBatch = new Map();
  for (const r of rows) {
    const id = Number(r.batchId);
    if (!byBatch.has(id)) byBatch.set(id, { batchId: id, unitCost: Number(r.unitCost), batchDate: asDay(r.batchDate), days: [] });
    byBatch.get(id).days.push({ day: asDay(r.moveDate), quantity: Number(r.quantity), amount: Number(r.amount) });
  }
  const day = asDay(date);
  const holdings = [];
  for (const b of byBatch.values()) {
    let running = 0;
    let amount = 0;
    let atDate = 0;
    let lowestAfter = Infinity;
    for (const d of b.days) {
      running = roundQuantity(running + d.quantity);
      amount += d.amount;
      if (d.day <= day) atDate = running;
      else lowestAfter = Math.min(lowestAfter, running);
    }
    const usable = roundQuantity(Math.max(Math.min(atDate, lowestAfter), 0));
    if (running > EPSILON) holdings.push({ batchId: b.batchId, unitCost: b.unitCost, quantity: usable, held: running, amount: usable >= running - EPSILON ? roundMoney(amount) : roundMoney(usable * b.unitCost) });
  }
  return holdings;
}

class NotThereOnDate extends Error {
  constructor(availableThen) {
    super('not there on date');
    this.availableThen = availableThen;
  }
}

// The batches `quantity` of an item leaves a site's store (or workers) with on `date`, oldest first.
async function pickOldestFirst(tenantId, { siteId, itemId, quantity, date, place = 'store' }, transaction) {
  const holdings = await usableHoldings(tenantId, { siteId, itemId, date, place }, transaction);
  const { pieces, left } = takeOldestFirst(holdings, quantity);
  if (left > EPSILON) throw new NotThereOnDate(roundQuantity(holdings.reduce((sum, h) => sum + h.quantity, 0)));
  return pieces;
}

// What an issue still has with the workers of one item, batch by batch, oldest first.
async function withWorkersOfIssue(tenantId, { issueId, itemId }, transaction) {
  const rows = await sequelize.query(
    `SELECT x.batch_id AS batchId, SUM(x.quantity) AS quantity, SUM(x.amount) AS amount, b.unit_cost AS unitCost
       FROM (${ACTIVE_MOVES_SQL}) x
       JOIN centring_entries e ON e.id = x.entry_id
       JOIN centring_batches b ON b.id = x.batch_id
      WHERE x.place = 'workers' AND x.item_id = :itemId AND (e.id = :issueId OR (e.entry_type = 'return' AND e.related_entry_id = :issueId))
      GROUP BY x.batch_id, b.unit_cost, b.batch_date
      ORDER BY b.batch_date ASC, x.batch_id ASC`,
    { replacements: { tenantId, issueId, itemId }, type: QueryTypes.SELECT, transaction }
  );
  return rows.map((r) => ({ batchId: Number(r.batchId), quantity: roundQuantity(Number(r.quantity)), amount: roundMoney(Number(r.amount)), unitCost: Number(r.unitCost) }));
}

// One dispatch line, batch by batch: what was sent, what arrived and what was found later, and so what is still missing.
async function dispatchLineBatches(tenantId, { dispatchId, lineId, itemId }, transaction) {
  const rows = await sequelize.query(
    `SELECT x.batch_id AS batchId, b.unit_cost AS unitCost,
            SUM(CASE WHEN x.line_id = :lineId AND x.leg = 1 THEN -x.quantity ELSE 0 END) AS sent,
            SUM(CASE WHEN x.line_id = :lineId AND x.leg = 1 THEN -x.amount ELSE 0 END) AS sentAmount,
            SUM(CASE WHEN x.line_id = :lineId AND x.leg = 0 THEN x.quantity ELSE 0 END) AS received,
            SUM(CASE WHEN x.line_id = :lineId AND x.leg = 0 THEN x.amount ELSE 0 END) AS receivedAmount,
            SUM(CASE WHEN x.entry_id <> :dispatchId THEN x.quantity ELSE 0 END) AS found,
            SUM(CASE WHEN x.entry_id <> :dispatchId THEN x.amount ELSE 0 END) AS foundAmount
       FROM (${ACTIVE_MOVES_SQL}) x
       JOIN centring_entries e ON e.id = x.entry_id
       JOIN centring_batches b ON b.id = x.batch_id
      WHERE x.item_id = :itemId AND (x.line_id = :lineId OR (e.related_entry_id = :dispatchId AND e.entry_type = 'adjustment'))
      GROUP BY x.batch_id, b.unit_cost, b.batch_date
      ORDER BY b.batch_date ASC, x.batch_id ASC`,
    { replacements: { tenantId, dispatchId, lineId, itemId }, type: QueryTypes.SELECT, transaction }
  );
  return rows.map((r) => {
    const sent = roundQuantity(Number(r.sent));
    const received = roundQuantity(Number(r.received));
    const found = roundQuantity(Number(r.found));
    return {
      batchId: Number(r.batchId),
      unitCost: Number(r.unitCost),
      sent,
      sentAmount: roundMoney(Number(r.sentAmount)),
      received,
      receivedAmount: roundMoney(Number(r.receivedAmount)),
      missing: roundQuantity(sent - received - found),
      missingAmount: roundMoney(Number(r.sentAmount) - Number(r.receivedAmount) - Number(r.foundAmount)),
    };
  });
}

// The rate of the last purchase batch that came to a site's store (bought there, or arrived by dispatch). Null when no
// purchased batch of the item ever came to this site. With `date` (YYYY-MM-DD), only batches that came on or before it.
async function lastPurchaseRate(tenantId, { siteId, itemId, date = null }, transaction) {
  const [row] = await sequelize.query(
    `SELECT b.unit_cost AS unitCost
       FROM (${ACTIVE_MOVES_SQL}) x
       JOIN centring_batches b ON b.id = x.batch_id
       JOIN centring_entries e ON e.id = x.entry_id
      WHERE x.site_id = :siteId AND x.item_id = :itemId AND x.place = 'store' AND x.leg = 0 AND x.quantity > 0
        AND b.kind = 'purchase' AND e.entry_type IN ('purchase', 'dispatch', 'adjustment') AND (e.entry_type <> 'adjustment' OR e.reason = 'Found')
        ${date ? 'AND x.move_date <= :date' : ''}
      ORDER BY x.move_date DESC, x.id DESC
      LIMIT 1`,
    { replacements: { tenantId, siteId, itemId, date }, type: QueryTypes.SELECT, transaction }
  );
  return row ? Number(row.unitCost) : null;
}

// After a change, no batch may be short anywhere on any day: the first (batch, site, place, day) that goes below zero,
// with the entry that took it there. Null when all is well.
async function firstShortfall(tenantId, batchIds, transaction) {
  const ids = [...new Set(batchIds.map(Number))];
  if (ids.length === 0) return null;
  const rows = await sequelize.query(
    `SELECT x.batch_id AS batchId, x.site_id AS siteId, x.item_id AS itemId, x.place, x.move_date AS moveDate, SUM(x.quantity) AS quantity,
            MAX(CASE WHEN x.quantity < 0 THEN x.entry_id END) AS takenBy
       FROM (${ACTIVE_MOVES_SQL}) x
      WHERE x.batch_id IN (:ids)
      GROUP BY x.batch_id, x.site_id, x.item_id, x.place, x.move_date
      ORDER BY x.batch_id, x.site_id, x.place, x.move_date`,
    { replacements: { tenantId, ids }, type: QueryTypes.SELECT, transaction }
  );
  let key = null;
  let running = 0;
  for (const r of rows) {
    const k = `${r.batchId}:${r.siteId}:${r.place}`;
    if (k !== key) {
      key = k;
      running = 0;
    }
    running = roundQuantity(running + Number(r.quantity));
    if (running < -EPSILON) return { batchId: Number(r.batchId), siteId: Number(r.siteId), itemId: Number(r.itemId), place: r.place, takenBy: r.takenBy ? Number(r.takenBy) : null };
  }
  return null;
}

async function batchIdsOfEntry(tenantId, entryId, transaction) {
  const rows = await sequelize.query('SELECT DISTINCT batch_id AS batchId FROM centring_batch_moves WHERE tenant_id = :tenantId AND entry_id = :entryId', {
    replacements: { tenantId, entryId },
    type: QueryTypes.SELECT,
    transaction,
  });
  return rows.map((r) => Number(r.batchId));
}

// ---------------------------------------------------------------------------------------------------------------------
// Showing batch-wise cost. Each line is { batchId, source, reference, referenceDate, purchaseId, supplierName,
// billNumber, quantity, basePrice, taxPercent, taxAmount, unitCost, amount } — the same shape as Inventory's.

async function describeBatches(tenantId, batchIds) {
  const ids = [...new Set(batchIds.map(Number))];
  if (ids.length === 0) return new Map();
  const rows = await sequelize.query(
    `SELECT b.id, b.kind, b.unit_price AS unitPrice, b.tax_percent AS taxPercent, b.unit_cost AS unitCost, b.batch_date AS batchDate,
            e.id AS entryId, e.entry_number AS entryNumber, e.bill_number AS billNumber, s.supplier_name AS supplierName
       FROM centring_batches b
       JOIN centring_entries e ON e.id = b.origin_entry_id
       LEFT JOIN centring_suppliers s ON s.id = e.supplier_id
      WHERE b.tenant_id = :tenantId AND b.id IN (:ids)`,
    { replacements: { tenantId, ids }, type: QueryTypes.SELECT }
  );
  return new Map(
    rows.map((r) => {
      const bought = r.kind === 'purchase';
      return [
        Number(r.id),
        {
          source: bought ? 'PURCHASE' : 'FOUND',
          reference: r.entryNumber,
          referenceDate: asDay(r.batchDate),
          purchaseId: Number(r.entryId),
          supplierName: r.supplierName ?? null,
          billNumber: r.billNumber ?? null,
          basePrice: bought ? Number(r.unitPrice) : null,
          taxPercent: bought ? Number(r.taxPercent) : null,
          unitCost: Number(r.unitCost),
        },
      ];
    })
  );
}

function costLine(batchId, d, quantity, amount) {
  const description = d ?? { source: 'UNKNOWN', reference: null, referenceDate: null, purchaseId: null, supplierName: null, billNumber: null, basePrice: null, taxPercent: null, unitCost: 0 };
  return {
    batchId,
    ...description,
    quantity: roundQuantity(quantity),
    taxAmount: description.basePrice != null ? roundMoney(quantity * description.basePrice * (description.taxPercent / 100)) : null,
    amount: roundMoney(amount),
  };
}

// For entry lines: lineId -> { leg0: { store: [...], workers: [...] }, leg1: [...] }, each a batch-wise cost list (positive
// quantities). Which part matters depends on the entry: see linePieces.
async function lineBatchCosts(tenantId, lineIds) {
  const ids = [...new Set(lineIds.map(Number))];
  if (ids.length === 0) return new Map();
  const rows = await sequelize.query(
    `SELECT m.line_id AS lineId, m.batch_id AS batchId, m.leg, m.place, SUM(m.quantity) AS quantity, SUM(m.amount) AS amount, MIN(m.id) AS firstId
       FROM centring_batch_moves m
      WHERE m.tenant_id = :tenantId AND m.line_id IN (:ids)
      GROUP BY m.line_id, m.batch_id, m.leg, m.place
      ORDER BY firstId`,
    { replacements: { tenantId, ids }, type: QueryTypes.SELECT }
  );
  const described = await describeBatches(tenantId, rows.map((r) => r.batchId));
  const result = new Map();
  for (const r of rows) {
    const lineId = Number(r.lineId);
    if (!result.has(lineId)) result.set(lineId, { store: [], workers: [], sent: [] });
    const parts = result.get(lineId);
    const list = Number(r.leg) === 1 ? parts.sent : parts[r.place];
    const batchId = Number(r.batchId);
    list.push(costLine(batchId, described.get(batchId), Math.abs(Number(r.quantity)), Math.abs(Number(r.amount))));
  }
  return result;
}

// The batches one entry line moved, as shown with it: a dispatch the batches it sent (and, separately, those that
// arrived); an issue the batches handed to the workers; anything else the batches into or out of the store.
function linePieces(parts, entryType, { arrived = false } = {}) {
  if (!parts) return [];
  if (entryType === 'dispatch') return arrived ? parts.store : parts.sent;
  if (entryType === 'issue') return parts.workers;
  return parts.store;
}

// What each site holds of each item, batch by batch (store and workers together): "siteId:itemId" -> cost list.
async function siteBatchHoldings(tenantId, siteIds) {
  if (siteIds && siteIds.length === 0) return new Map();
  const rows = await sequelize.query(
    `SELECT x.site_id AS siteId, x.item_id AS itemId, x.batch_id AS batchId, SUM(x.quantity) AS quantity, SUM(x.amount) AS amount
       FROM (${ACTIVE_MOVES_SQL}) x JOIN centring_batches b ON b.id = x.batch_id
      WHERE 1 = 1${siteIds ? ' AND x.site_id IN (:siteIds)' : ''}
      GROUP BY x.site_id, x.item_id, x.batch_id, b.batch_date
     HAVING SUM(x.quantity) > 0.0005
      ORDER BY b.batch_date ASC, x.batch_id ASC`,
    { replacements: { tenantId, siteIds }, type: QueryTypes.SELECT }
  );
  const described = await describeBatches(tenantId, rows.map((r) => r.batchId));
  const result = new Map();
  for (const r of rows) {
    const key = `${r.siteId}:${r.itemId}`;
    if (!result.has(key)) result.set(key, []);
    const batchId = Number(r.batchId);
    result.get(key).push(costLine(batchId, described.get(batchId), Number(r.quantity), Number(r.amount)));
  }
  return result;
}

module.exports = {
  ACTIVE_MOVES_SQL,
  EPSILON,
  NotThereOnDate,
  createBatch,
  writeMoves,
  takeOldestFirst,
  usableHoldings,
  pickOldestFirst,
  withWorkersOfIssue,
  dispatchLineBatches,
  lastPurchaseRate,
  firstShortfall,
  batchIdsOfEntry,
  lineBatchCosts,
  linePieces,
  siteBatchHoldings,
};
