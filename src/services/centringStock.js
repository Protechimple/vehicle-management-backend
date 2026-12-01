const { QueryTypes } = require('sequelize');

const { sequelize } = require('../models');
const AppError = require('../utils/AppError');
const { allowedSiteIds, includesSite } = require('./siteAccess');
const { roundQuantity, roundMoney, roundUnitCost } = require('./fuelCommon');

// Centring is always held at a site. A user sees the sites they cover; the Admin sees every site.

function canSeeSite(auth, siteId) {
  const siteIds = allowedSiteIds(auth);
  return siteIds === null || includesSite(siteIds, siteId);
}

function readSite(value, label = 'Site') {
  const id = Number(value);
  if (value === '' || value === null || value === undefined || !Number.isInteger(id) || id < 1) throw AppError.badRequest(`Choose the ${label.toLowerCase()}`);
  return id;
}

// The sites a list covers: the one asked for, or all this user sees. Null means every site.
function siteFilter(auth, requested) {
  const siteIds = allowedSiteIds(auth);
  if (requested === undefined || requested === null || requested === '') return siteIds ? siteIds.map(Number) : null;
  const siteId = readSite(requested);
  if (!canSeeSite(auth, siteId)) throw AppError.notFound('Site not found');
  return [siteId];
}

// ---------------------------------------------------------------------------------------------------------------------
// Stock and value: never stored, always the sum of the active entries, and always site by site. Every entry line is one
// or two "legs", each a quantity and value added to (+) or taken from (−) one site on one date:
//   purchase, scrap, adjustment — one leg at the entry's site (to_site_id), by the line's direction, on the entry date
//   dispatch — leaves the sending site (from_site_id) on the dispatch date, in full, unless it was cancelled; and
//              reaches the receiving site (to_site_id) on the day it was received, with only what arrived
// Material in transit is at neither site; material that never arrived is at no site (it is missing).
//
// Each leg: entry_id, leg (0 = at to_site_id, 1 = leaving from_site_id), site_id, other_site_id, line_id, item_id,
// quantity and value (signed), move_date (YYYY-MM-DD) and moved_at (when it was recorded). Uses :tenantId.
const LEGS_SQL = `
  SELECT e.id AS entry_id, 0 AS leg, e.to_site_id AS site_id, e.from_site_id AS other_site_id, l.id AS line_id, l.item_id,
         CASE WHEN e.entry_type = 'dispatch' THEN l.received_quantity WHEN l.direction = 'out' THEN -l.quantity ELSE l.quantity END AS quantity,
         CASE WHEN e.entry_type = 'dispatch' THEN l.received_amount WHEN l.direction = 'out' THEN -l.amount ELSE l.amount END AS value,
         CASE WHEN e.entry_type = 'dispatch' THEN e.received_date ELSE e.entry_date END AS move_date,
         CASE WHEN e.entry_type = 'dispatch' THEN e.received_at ELSE e.created_at END AS moved_at
    FROM centring_entries e JOIN centring_entry_lines l ON l.entry_id = e.id
   WHERE e.tenant_id = :tenantId AND e.status = 'active' AND (e.entry_type <> 'dispatch' OR e.dispatch_status = 'received')
  UNION ALL
  SELECT e.id, 1, e.from_site_id, e.to_site_id, l.id, l.item_id, -l.quantity, -l.amount, e.entry_date, e.created_at
    FROM centring_entries e JOIN centring_entry_lines l ON l.entry_id = e.id
   WHERE e.tenant_id = :tenantId AND e.status = 'active' AND e.entry_type = 'dispatch' AND e.dispatch_status IN ('in_transit', 'received')`;

// One row per site and item: { siteId, itemId, quantity, value }. With `dateTo` (YYYY-MM-DD) only what moved on or
// before it counts; with `before` only what moved before it.
async function stockRows(tenantId, { siteIds = null, itemIds = null, dateTo = null, before = null } = {}, transaction) {
  if (itemIds && itemIds.length === 0) return [];
  if (siteIds && siteIds.length === 0) return [];
  const filters = [
    siteIds ? ' AND x.site_id IN (:siteIds)' : '',
    itemIds ? ' AND x.item_id IN (:itemIds)' : '',
    dateTo ? ' AND x.move_date <= :dateTo' : '',
    before ? ' AND x.move_date < :before' : '',
  ].join('');
  const rows = await sequelize.query(
    `SELECT x.site_id AS siteId, x.item_id AS itemId, SUM(x.quantity) AS quantity, SUM(x.value) AS value
       FROM (${LEGS_SQL}) x
      WHERE 1 = 1${filters}
      GROUP BY x.site_id, x.item_id`,
    { replacements: { tenantId, siteIds, itemIds, dateTo, before }, type: QueryTypes.SELECT, transaction }
  );
  return rows.map((r) => ({
    siteId: Number(r.siteId),
    itemId: Number(r.itemId),
    quantity: roundQuantity(Number(r.quantity)),
    value: roundMoney(Number(r.value)),
  }));
}

// What one site holds of these items: itemId -> { quantity, value }.
async function holdingsAt(tenantId, siteId, itemIds, transaction) {
  const rows = await stockRows(tenantId, { siteIds: [siteId], itemIds }, transaction);
  return new Map(rows.map((r) => [r.itemId, { quantity: r.quantity, value: r.value }]));
}

async function stockAt(tenantId, siteId, itemIds, transaction) {
  const held = await holdingsAt(tenantId, siteId, itemIds, transaction);
  return new Map([...held].map(([itemId, h]) => [itemId, h.quantity]));
}

// What is on its way to each site (dispatched, not yet received): one row per receiving site and item.
async function incomingRows(tenantId, { siteIds = null } = {}, transaction) {
  if (siteIds && siteIds.length === 0) return [];
  const rows = await sequelize.query(
    `SELECT e.to_site_id AS siteId, l.item_id AS itemId, SUM(l.quantity) AS quantity, SUM(l.amount) AS value
       FROM centring_entries e JOIN centring_entry_lines l ON l.entry_id = e.id
      WHERE e.tenant_id = :tenantId AND e.status = 'active' AND e.entry_type = 'dispatch' AND e.dispatch_status = 'in_transit'
        ${siteIds ? 'AND e.to_site_id IN (:siteIds)' : ''}
      GROUP BY e.to_site_id, l.item_id`,
    { replacements: { tenantId, siteIds }, type: QueryTypes.SELECT, transaction }
  );
  return rows.map((r) => ({ siteId: Number(r.siteId), itemId: Number(r.itemId), quantity: roundQuantity(Number(r.quantity)), value: roundMoney(Number(r.value)) }));
}

// The rate each item last came into this site at (a purchase, a dispatch received, or stock found), for when the site
// holds none of it now. An item that never came to this site has no entry: another site's rate is never used.
async function lastRatesAt(tenantId, siteId, itemIds, transaction) {
  if (itemIds.length === 0) return new Map();
  const rows = await sequelize.query(
    `SELECT x.item_id AS itemId, x.value AS amount, x.quantity AS quantity
       FROM (${LEGS_SQL}) x
      WHERE x.site_id = :siteId AND x.quantity > 0 AND x.item_id IN (:itemIds)
      ORDER BY x.moved_at DESC, x.entry_id DESC, x.line_id DESC`,
    { replacements: { tenantId, siteId, itemIds }, type: QueryTypes.SELECT, transaction }
  );
  const rates = new Map();
  for (const r of rows) {
    const itemId = Number(r.itemId);
    if (!rates.has(itemId)) rates.set(itemId, roundUnitCost(Number(r.amount) / Number(r.quantity)));
  }
  return rates;
}

// The weighted average rate of what a site holds.
function averageRate(holding) {
  if (!holding || holding.quantity <= 0) return 0;
  return roundUnitCost(Math.max(holding.value, 0) / holding.quantity);
}

// The part of a holding's value this quantity carries, worked from the exact value so the parts add up to the whole.
function shareOfValue(quantity, holding) {
  if (!holding || holding.quantity <= 0) return 0;
  return roundMoney((Math.max(holding.value, 0) * quantity) / holding.quantity);
}

// What taking this quantity away from a site's holding is worth. The last of it takes whatever value is left.
function valueOut(quantity, holding) {
  if (!holding || holding.quantity <= 0) return 0;
  if (roundQuantity(holding.quantity - quantity) <= 0) return roundMoney(Math.max(holding.value, 0));
  return shareOfValue(quantity, holding);
}

module.exports = {
  LEGS_SQL,
  canSeeSite,
  readSite,
  siteFilter,
  stockRows,
  holdingsAt,
  stockAt,
  incomingRows,
  lastRatesAt,
  averageRate,
  shareOfValue,
  valueOut,
};
