const { Transaction, Op, fn, col } = require('sequelize');

const { sequelize, SiteFuelStock, FuelStockLedger, FuelStockAdjustment, FuelCollection, FuelTransaction, ExternalFuelEntry } = require('../models');
const AppError = require('../utils/AppError');
const { parseListQuery, parseEnumFilter } = require('../utils/queryOptions');
const { buildListResponse } = require('../utils/listResponse');
const { siteFilterIds, siteCondition, ownSiteFor } = require('./siteAccess');
const { requireText, requireNumber, optionalNumber } = require('../utils/validation');
const { nextSequentialCode } = require('./codeGenerator');
const { recordCreate } = require('./audit.service');
const { assertSiteAssignable } = require('./site.service');
const {
  STORABLE_FUEL_TYPES,
  roundQuantity,
  roundMoney,
  roundUnitCost,
  optionalDateFilter,
  siteNamesById,
  requireBusinessDate,
  requireStorableFuelType,
} = require('./fuelCommon');

// A where-clause fragment for the sites asked for, or every site the user covers.
function siteScope(auth, query) {
  const siteIds = siteFilterIds(auth, query.siteId);
  return siteIds ? { siteId: siteCondition(siteIds) } : {};
}

async function lockSiteStock({ tenantId, siteId, fuelType, transaction }) {
  const where = { tenantId, siteId, fuelType };
  const existing = await SiteFuelStock.findOne({ where, transaction, lock: Transaction.LOCK.UPDATE });
  if (existing) return existing;

  try {
    return await SiteFuelStock.create({ ...where, quantityOnHand: 0, stockValue: 0, averageCost: 0 }, { transaction });
  } catch (error) {
    if (error.name !== 'SequelizeUniqueConstraintError') throw error;
    return SiteFuelStock.findOne({ where, transaction, lock: Transaction.LOCK.UPDATE });
  }
}

async function postFuelMovement({
  tenantId,
  siteId,
  fuelType,
  entryType,
  direction,
  quantity,
  unitCost,
  totalCost: totalCostOverride,
  entryDate,
  referenceType,
  referenceId,
  createdBy,
  transaction,
}) {
  if (direction !== 'IN' && direction !== 'OUT') {
    throw new Error(`postFuelMovement: direction must be "IN" or "OUT", got "${direction}"`);
  }
  if (!(quantity > 0)) {
    throw new Error('postFuelMovement: quantity must be a positive number');
  }

  const stock = await lockSiteStock({ tenantId, siteId, fuelType, transaction });
  const onHand = Number(stock.quantityOnHand);
  const value = Number(stock.stockValue);
  const average = Number(stock.averageCost);

  let entryUnitCost;
  let entryTotalCost;
  let nextQuantity;
  let nextValue;
  let nextAverage = average;

  if (direction === 'OUT') {
    if (roundQuantity(onHand - quantity) < 0) {
      throw AppError.conflict(
        `Not enough ${fuelType} in this site's stock — ${onHand.toLocaleString('en-IN')} L available.`
      );
    }
    nextQuantity = roundQuantity(onHand - quantity);
    entryUnitCost = average;
    entryTotalCost = nextQuantity === 0 ? value : roundMoney(quantity * average);
    nextValue = nextQuantity === 0 ? 0 : roundMoney(value - entryTotalCost);
  } else {
    entryUnitCost = roundUnitCost(unitCost ?? average);
    entryTotalCost = totalCostOverride != null ? roundMoney(totalCostOverride) : roundMoney(quantity * entryUnitCost);
    nextQuantity = roundQuantity(onHand + quantity);
    nextValue = roundMoney(value + entryTotalCost);
    nextAverage = roundUnitCost(nextValue / nextQuantity);
  }

  await stock.update(
    { quantityOnHand: nextQuantity, stockValue: nextValue, averageCost: nextAverage, lastMovementAt: new Date() },
    { transaction }
  );

  return FuelStockLedger.create(
    {
      tenantId,
      siteId,
      fuelType,
      entryType,
      direction,
      quantity: roundQuantity(quantity),
      unitCost: entryUnitCost,
      totalCost: entryTotalCost,
      balanceQuantity: nextQuantity,
      balanceValue: nextValue,
      entryDate,
      referenceType,
      referenceId,
      createdBy,
    },
    { transaction }
  );
}

async function listSiteFuelStock({ tenantId, auth, query }) {
  const where = { tenantId, ...siteScope(auth, query) };
  const fuelType = parseEnumFilter(query.fuelType, STORABLE_FUEL_TYPES, 'Fuel type');
  if (fuelType) where.fuelType = fuelType;

  const [stocks, inTransit] = await Promise.all([
    SiteFuelStock.findAll({ where }),
    FuelCollection.findAll({
      where: { ...where, status: 'in_transit' },
      attributes: ['siteId', 'fuelType', [fn('SUM', col('quantity')), 'litres'], [fn('COUNT', col('id')), 'trips']],
      group: ['siteId', 'fuelType'],
      raw: true,
    }),
  ]);

  const rows = new Map();
  const keyOf = (siteId, type) => `${siteId}:${type}`;
  for (const stock of stocks) {
    rows.set(keyOf(stock.siteId, stock.fuelType), {
      ...stock.toPublicJSON(),
      inTransitQuantity: 0,
      inTransitCollections: 0,
    });
  }
  for (const transit of inTransit) {
    const key = keyOf(transit.siteId, transit.fuelType);
    const row = rows.get(key) ?? {
      id: null,
      siteId: transit.siteId,
      fuelType: transit.fuelType,
      quantityOnHand: 0,
      stockValue: 0,
      averageCost: 0,
      lastMovementAt: null,
    };
    rows.set(key, { ...row, inTransitQuantity: roundQuantity(Number(transit.litres)), inTransitCollections: Number(transit.trips) });
  }

  const names = await siteNamesById(tenantId, [...rows.values()].map((r) => r.siteId));
  const data = [...rows.values()]
    .map((row) => ({ ...row, siteName: names.get(row.siteId) ?? null }))
    .sort((a, b) => String(a.siteName).localeCompare(String(b.siteName)) || a.fuelType.localeCompare(b.fuelType));

  return { data };
}

async function referenceLabels(tenantId, entries) {
  const idsOf = (type) => entries.filter((e) => e.referenceType === type).map((e) => e.referenceId);
  const [collections, issues, external, adjustments] = await Promise.all([
    FuelCollection.findAll({ where: { tenantId, id: idsOf('FUEL_COLLECTION') }, attributes: ['id', 'collectionNumber'] }),
    FuelTransaction.findAll({ where: { tenantId, id: idsOf('FUEL_TRANSACTION') }, attributes: ['id', 'assetType', 'assetId'] }),
    ExternalFuelEntry.findAll({ where: { tenantId, id: idsOf('EXTERNAL_FUEL_ENTRY') }, attributes: ['id', 'vehicleNumber'] }),
    FuelStockAdjustment.findAll({ where: { tenantId, id: idsOf('FUEL_STOCK_ADJUSTMENT') }, attributes: ['id', 'adjustmentNumber', 'reason'] }),
  ]);

  const labels = new Map();
  for (const c of collections) labels.set(`FUEL_COLLECTION:${c.id}`, c.collectionNumber);
  for (const t of issues) labels.set(`FUEL_TRANSACTION:${t.id}`, t.assetId);
  for (const e of external) labels.set(`EXTERNAL_FUEL_ENTRY:${e.id}`, e.vehicleNumber);
  for (const a of adjustments) labels.set(`FUEL_STOCK_ADJUSTMENT:${a.id}`, `${a.adjustmentNumber} · ${a.reason}`);
  return labels;
}

async function listFuelLedger({ tenantId, auth, query }) {
  const { page, limit, offset } = parseListQuery(query, { sortableFields: ['id'], defaultSort: 'id:desc' });

  const where = { ...siteScope(auth, query) };
  const fuelType = parseEnumFilter(query.fuelType, STORABLE_FUEL_TYPES, 'Fuel type');
  if (fuelType) where.fuelType = fuelType;
  const entryType = parseEnumFilter(query.entryType, FuelStockLedger.ENTRY_TYPES, 'Entry type');
  if (entryType) where.entryType = entryType;

  const dateFrom = optionalDateFilter(query.dateFrom, 'From date');
  const dateTo = optionalDateFilter(query.dateTo, 'To date');
  if (dateFrom || dateTo) {
    where.entryDate = {};
    if (dateFrom) where.entryDate[Op.gte] = dateFrom;
    if (dateTo) where.entryDate[Op.lte] = dateTo;
  }

  const { rows, count } = await FuelStockLedger.findAndCountAll({
    where: { ...where, tenantId },
    order: [['id', 'DESC']],
    limit,
    offset,
  });

  const [labels, names] = await Promise.all([
    referenceLabels(tenantId, rows),
    siteNamesById(tenantId, rows.map((r) => r.siteId)),
  ]);

  const data = rows.map((row) => ({
    ...row.toPublicJSON(),
    siteName: names.get(row.siteId) ?? null,
    referenceLabel: labels.get(`${row.referenceType}:${row.referenceId}`) ?? null,
  }));

  return buildListResponse(data, { page, limit, total: count });
}

// ---------------------------------------------------------------------------------------------------------------------
// Dip test: set a site's stock of a fuel to the litres measured. The difference goes to the ledger as an ADJUSTMENT:
//   less than the system  — taken away at the site's average rate (the last litres take whatever value is left)
//   more than the system  — added at the site's average rate; if it holds none, the rate fuel last came in at; if fuel
//                           never came to this site, the rate entered. Another site's rate is never used.
// The system litres the form showed must still be the same when it is saved, so fuel issued meanwhile is never lost.

async function lastInRate(tenantId, siteId, fuelType, transaction) {
  const last = await FuelStockLedger.findOne({
    where: { tenantId, siteId, fuelType, direction: 'IN', quantity: { [Op.gt]: 0 } },
    order: [['entryDate', 'DESC'], ['id', 'DESC']],
    transaction,
  });
  return last ? Number(last.unitCost) : null;
}

async function createFuelStockAdjustment({ tenantId, auth, actingUserId, payload }) {
  const ownSiteId = ownSiteFor(auth, payload.siteId);
  const siteId = ownSiteId !== null ? ownSiteId : requireNumber(payload.siteId, 'Site', { min: 1 });
  await assertSiteAssignable(tenantId, siteId);
  const fuelType = requireStorableFuelType(payload.fuelType);
  const adjustmentDate = requireBusinessDate(payload.adjustmentDate, 'Date');
  const measured = roundQuantity(requireNumber(payload.measuredQuantity, 'Litres measured', { min: 0 }));
  const seen = optionalNumber(payload.systemQuantity, 'System litres', { min: 0 });
  const enteredRate = optionalNumber(payload.unitCost, 'Rate per litre', { min: 0 });
  const reason = requireText(payload.reason, 'Reason', { max: 500 });

  const id = await sequelize.transaction(async (transaction) => {
    const stock = await lockSiteStock({ tenantId, siteId, fuelType, transaction });
    const system = roundQuantity(Number(stock.quantityOnHand));
    if (seen !== null && roundQuantity(seen) !== system) {
      throw AppError.conflict(`The ${fuelType} stock changed while you were measuring (it was ${roundQuantity(seen)} L, now it is ${system} L). Check it and save again.`);
    }
    const difference = roundQuantity(measured - system);
    if (difference === 0) throw AppError.badRequest('The litres measured match the stock, so there is nothing to adjust.');

    let unitCost;
    if (difference > 0) {
      unitCost = system > 0 ? Number(stock.averageCost) : (await lastInRate(tenantId, siteId, fuelType, transaction)) ?? enteredRate;
      if (unitCost == null) throw AppError.badRequest(`${fuelType} has never come to this site, so it has no rate here. Enter the rate per litre.`);
    }

    const adjustmentNumber = await nextSequentialCode(FuelStockAdjustment, 'adjustmentNumber', 'FSA-', { tenantId, transaction });
    const record = await FuelStockAdjustment.create(
      { tenantId, adjustmentNumber, siteId, fuelType, adjustmentDate, systemQuantity: system, measuredQuantity: measured, difference, unitCost: 0, totalCost: 0, reason, createdBy: actingUserId },
      { transaction }
    );
    const ledger = await postFuelMovement({
      tenantId,
      siteId,
      fuelType,
      entryType: 'ADJUSTMENT',
      direction: difference > 0 ? 'IN' : 'OUT',
      quantity: Math.abs(difference),
      unitCost,
      entryDate: adjustmentDate,
      referenceType: 'FUEL_STOCK_ADJUSTMENT',
      referenceId: record.id,
      createdBy: actingUserId,
      transaction,
    });
    await record.update({ ledgerEntryId: ledger.id, unitCost: Number(ledger.unitCost), totalCost: Number(ledger.totalCost) }, { transaction });
    await recordCreate({ tenantId, entityType: 'FuelStockAdjustment', entityId: record.id, performedBy: actingUserId, after: record }, { transaction });
    return record.id;
  });

  const saved = await FuelStockAdjustment.findOne({ where: { tenantId, id } });
  return saved.toPublicJSON();
}

module.exports = { lockSiteStock, postFuelMovement, listSiteFuelStock, listFuelLedger, siteScope, createFuelStockAdjustment };
