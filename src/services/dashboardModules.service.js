const { QueryTypes } = require('sequelize');

const { sequelize } = require('../models');
const { siteFilterIds, siteSqlClause } = require('./siteAccess');
const { can } = require('../config/permissions');
const { roundMoney, roundQuantity, todayDateOnly } = require('./fuelCommon');
const { readMonthRange } = require('./monthRange');
const tyreService = require('./tyre.service');
const batteryService = require('./battery.service');
const adblueService = require('./adblue.service');
const centringStock = require('./centringStock');

// Dashboard sections for Tyres, AdBlue and Centring: where things stand now, and what happened in the Dashboard's period
// (?from=YYYY-MM&to=YYYY-MM, this month when not given). Each one covers the site asked for, or every site the user may see.

const num = (value) => (value == null ? 0 : Number(value));

function query(sql, replacements) {
  return sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
}

// The period's first and last day, as business dates.
function scope(tenantId, siteIds, params) {
  const { from, to, fromDate, toDate } = readMonthRange(params);
  return { range: { from, to }, replacements: { tenantId, siteIds, monthFrom: fromDate, monthTo: toDate }, siteClause: siteSqlClause(siteIds) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Tyres: how many are fitted, in each store, away for remould; the period's purchases, punctures and scraps. A scrapped
// tyre's cost is what it cost in all (bought + repairs), as Tyre Stores shows it.

async function getTyreSummary({ tenantId, auth, query: params }) {
  const siteIds = siteFilterIds(auth, params.siteId);
  const { range, replacements, siteClause } = scope(tenantId, siteIds, params);

  const none = siteIds && siteIds.length === 0;
  const [{ counts, newStoreValue, scrapped }, events, [scrappedInPeriod]] = await Promise.all([
    tyreService.summary({ tenantId, auth, query: { siteId: params.siteId } }),
    none
      ? []
      : query(
          `SELECT event_type AS eventType, COUNT(*) AS total, SUM(COALESCE(amount, 0)) AS amount
             FROM tyre_events
            WHERE tenant_id = :tenantId AND event_date BETWEEN :monthFrom AND :monthTo
              AND event_type IN ('purchased', 'puncture', 'remould_back')${siteClause('site_id')}
            GROUP BY event_type`,
          replacements
        ),
    none
      ? [{}]
      : query(
          `SELECT COUNT(*) AS total, SUM(purchase_cost + repair_cost) AS cost, SUM(COALESCE(scrap_value, 0)) AS scrapValue
             FROM tyres
            WHERE tenant_id = :tenantId AND tyre_status = 'scrapped' AND scrapped_at BETWEEN :monthFrom AND :monthTo${siteClause('site_id')}`,
          replacements
        ),
  ]);

  const event = (type) => events.find((e) => e.eventType === type) ?? {};
  return {
    range,
    counts,
    newStoreValue,
    scrapped,
    inPeriod: {
      purchased: { count: num(event('purchased').total), cost: roundMoney(num(event('purchased').amount)) },
      punctures: num(event('puncture').total),
      remoulds: num(event('remould_back').total),
      repairCost: roundMoney(num(event('puncture').amount) + num(event('remould_back').amount)),
      scrapped: { count: num(scrappedInPeriod.total), cost: roundMoney(num(scrappedInPeriod.cost)), scrapValue: roundMoney(num(scrappedInPeriod.scrapValue)) },
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// AdBlue: litres in stock and their value; the period's purchases and fillings.

async function getAdBlueSummary({ tenantId, auth, query: params }) {
  const siteIds = siteFilterIds(auth, params.siteId);
  const { range, replacements, siteClause } = scope(tenantId, siteIds, params);
  const none = siteIds && siteIds.length === 0;

  const monthTotals = (table, dateColumn) =>
    none
      ? [{}]
      : query(
          `SELECT COUNT(*) AS entries, SUM(quantity) AS quantity, SUM(total_cost) AS cost
             FROM ${table}
            WHERE tenant_id = :tenantId AND status = 'active' AND ${dateColumn} BETWEEN :monthFrom AND :monthTo${siteClause('site_id')}`,
          replacements
        );

  const [overview, [bought], [used]] = await Promise.all([
    adblueService.getOverview({ tenantId, auth, query: { siteId: params.siteId } }),
    monthTotals('adblue_purchases', 'purchase_date'),
    monthTotals('adblue_fillings', 'filling_date'),
  ]);

  const totals = (row) => ({ entries: num(row.entries), quantity: roundQuantity(num(row.quantity)), cost: roundMoney(num(row.cost)) });
  return {
    range,
    stock: overview.totals.remaining,
    inPeriod: { purchased: totals(bought), filled: totals(used) },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Centring: what is held at the sites (and its value, for those who see costs); the period's movements.

async function getCentringSummary({ tenantId, auth, query: params }) {
  const siteIds = centringStock.siteFilter(auth, params.siteId);
  const { range, replacements } = scope(tenantId, siteIds, params);
  const withCost = can(auth, 'CENTRING', 'VIEW_COST');
  const none = siteIds && siteIds.length === 0;

  const [stock, moves, [transit]] = await Promise.all([
    centringStock.stockRows(tenantId, { siteIds }),
    none
      ? []
      : query(
          `SELECT x.kind, COUNT(DISTINCT x.entry_id) AS entries, SUM(x.amount) AS amount
             FROM (
               SELECT e.id AS entry_id, e.to_site_id AS site_id, e.from_site_id, l.amount,
                      CASE WHEN e.entry_type <> 'adjustment' THEN e.entry_type
                           WHEN l.direction = 'out' THEN 'loss' ELSE 'found' END AS kind
                 FROM centring_entries e JOIN centring_entry_lines l ON l.entry_id = e.id
                WHERE e.tenant_id = :tenantId AND e.status = 'active' AND e.entry_date BETWEEN :monthFrom AND :monthTo
                  AND (e.entry_type <> 'dispatch' OR e.dispatch_status <> 'cancelled')
             ) x
            WHERE 1 = 1${siteIds ? " AND (x.site_id IN (:siteIds) OR (x.kind = 'dispatch' AND x.from_site_id IN (:siteIds)))" : ''}
            GROUP BY x.kind`,
          replacements
        ),
    // Dispatches on their way now, to or from these sites.
    none
      ? [{}]
      : query(
          `SELECT COUNT(*) AS entries FROM centring_entries e
            WHERE e.tenant_id = :tenantId AND e.status = 'active' AND e.entry_type = 'dispatch' AND e.dispatch_status = 'in_transit'
              ${siteIds ? 'AND (e.to_site_id IN (:siteIds) OR e.from_site_id IN (:siteIds))' : ''}`,
          replacements
        ),
  ]);

  const held = stock.filter((r) => r.quantity > 0);
  const move = (kind) => moves.find((m) => m.kind === kind) ?? {};
  const figure = (kind) => ({ entries: num(move(kind).entries), ...(withCost ? { value: roundMoney(num(move(kind).amount)) } : {}) });

  // Each site's own value of what it holds, added up.
  const stockValue = withCost ? roundMoney(held.reduce((sum, r) => sum + r.value, 0)) : undefined;

  return {
    range,
    withCost,
    stock: {
      items: new Set(held.map((r) => r.itemId)).size,
      ...(withCost ? { value: stockValue } : {}),
      inTransit: num(transit?.entries),
    },
    inPeriod: {
      purchase: figure('purchase'),
      dispatch: { entries: num(move('dispatch').entries) },
      scrap: figure('scrap'),
      loss: figure('loss'),
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Batteries: how many are fitted, in store and under repair, and how many fitted or stored batteries come off warranty in
// the next 30 days; the period's purchases, repairs and scraps.

const WARRANTY_SOON_DAYS = 30;

async function getBatterySummary({ tenantId, auth, query: params }) {
  const siteIds = siteFilterIds(auth, params.siteId);
  const { range, replacements, siteClause } = scope(tenantId, siteIds, params);

  const none = siteIds && siteIds.length === 0;
  const [counts, events, [warranty]] = await Promise.all([
    batteryService.summary({ tenantId, auth, query: { siteId: params.siteId } }),
    none
      ? []
      : query(
          `SELECT event_type AS eventType, COUNT(*) AS total, SUM(COALESCE(amount, 0)) AS amount
             FROM battery_events
            WHERE tenant_id = :tenantId AND event_date BETWEEN :monthFrom AND :monthTo
              AND event_type IN ('purchased', 'repaired', 'scrapped')${siteClause('site_id')}
            GROUP BY event_type`,
          replacements
        ),
    // A fitted battery's site follows its vehicle, so site_id is where every one of them is now. MySQL's month
    // arithmetic clamps to the month's last day, the same as Battery.warrantyUntil.
    none
      ? [{}]
      : query(
          `SELECT COUNT(*) AS total
             FROM batteries
            WHERE tenant_id = :tenantId AND battery_status IN ('ready', 'fitted', 'needs_repair') AND warranty_months > 0
              AND DATE_ADD(purchase_date, INTERVAL warranty_months MONTH) BETWEEN :today AND DATE_ADD(:today, INTERVAL :days DAY)${siteClause('site_id')}`,
          { ...replacements, today: todayDateOnly(), days: WARRANTY_SOON_DAYS }
        ),
  ]);

  const event = (type) => events.find((e) => e.eventType === type) ?? {};
  return {
    range,
    counts,
    warrantyEndingSoon: { count: num(warranty.total), days: WARRANTY_SOON_DAYS },
    inPeriod: {
      purchased: { count: num(event('purchased').total), cost: roundMoney(num(event('purchased').amount)) },
      repaired: { count: num(event('repaired').total), cost: roundMoney(num(event('repaired').amount)) },
      scrapped: { count: num(event('scrapped').total), scrapValue: roundMoney(num(event('scrapped').amount)) },
    },
  };
}

module.exports = { getTyreSummary, getAdBlueSummary, getCentringSummary, getBatterySummary };
