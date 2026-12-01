const { Op, QueryTypes } = require('sequelize');

const { sequelize, FuelTransaction, FuelCollection, FuelStation, Vehicle, Machinery, ExternalFuelEntry } = require('../models');
const AppError = require('../utils/AppError');
const { parseEnumFilter } = require('../utils/queryOptions');
const { siteScope } = require('./fuelStock.service');
const { siteFilterIds } = require('./siteAccess');
const { summariseEfficiency } = require('./fuelTransaction.service');
const {
  STORABLE_FUEL_TYPES,
  roundQuantity,
  roundMoney,
  optionalDateFilter,
  siteNamesById,
} = require('./fuelCommon');

function readRange(query) {
  const dateFrom = optionalDateFilter(query.dateFrom, 'From date') ?? null;
  const dateTo = optionalDateFilter(query.dateTo, 'To date') ?? null;
  if (dateFrom && dateTo && dateFrom > dateTo) throw AppError.badRequest('From date must be on or before To date');
  return { dateFrom, dateTo };
}

function sqlDateRange(column, { dateFrom, dateTo }) {
  let clause = '';
  if (dateFrom) clause += ` AND ${column} >= :dateFrom`;
  if (dateTo) clause += ` AND ${column} <= :dateTo`;
  return clause;
}

function whereDateRange({ dateFrom, dateTo }) {
  if (dateFrom && dateTo) return { [Op.between]: [dateFrom, dateTo] };
  if (dateFrom) return { [Op.gte]: dateFrom };
  if (dateTo) return { [Op.lte]: dateTo };
  return undefined;
}

const emptyAmount = () => ({ quantity: 0, value: 0 });

function addTo(target, quantity, value) {
  target.quantity = roundQuantity(target.quantity + Number(quantity));
  target.value = roundMoney(target.value + Number(value));
}

async function siteRegister({ tenantId, auth, query }) {
  const range = readRange(query);
  const { dateFrom, dateTo } = range;
  const siteIds = siteFilterIds(auth, query.siteId);
  const fuelType = parseEnumFilter(query.fuelType, STORABLE_FUEL_TYPES, 'Fuel type');

  const filters = ['tenant_id = :tenantId'];
  if (siteIds) filters.push('site_id IN (:siteIds)');
  if (fuelType) filters.push('fuel_type = :fuelType');
  const replacements = { tenantId, siteIds, fuelType, dateFrom, dateTo };
  const base = filters.join(' AND ');

  const [opening, movements, collections, inTransit, losses, directPump] = await Promise.all([
    dateFrom
      ? sequelize.query(
          `SELECT site_id AS siteId, fuel_type AS fuelType,
                  SUM(CASE WHEN direction = 'IN' THEN quantity ELSE -quantity END) AS quantity,
                  SUM(CASE WHEN direction = 'IN' THEN total_cost ELSE -total_cost END) AS value
             FROM fuel_stock_ledger
            WHERE ${base} AND entry_date < :dateFrom
            GROUP BY site_id, fuel_type`,
          { replacements, type: QueryTypes.SELECT }
        )
      : [],
    sequelize.query(
      `SELECT site_id AS siteId, fuel_type AS fuelType, entry_type AS entryType, direction,
              SUM(quantity) AS quantity, SUM(total_cost) AS value
         FROM fuel_stock_ledger
        WHERE ${base}${sqlDateRange('entry_date', range)}
        GROUP BY site_id, fuel_type, entry_type, direction`,
      { replacements, type: QueryTypes.SELECT }
    ),
    sequelize.query(
      `SELECT site_id AS siteId, fuel_type AS fuelType, COUNT(*) AS trips,
              SUM(quantity) AS quantity, SUM(amount) AS amount
         FROM fuel_collections
        WHERE ${base} AND status <> 'cancelled'${sqlDateRange('collection_date', range)}
        GROUP BY site_id, fuel_type`,
      { replacements, type: QueryTypes.SELECT }
    ),
    sequelize.query(
      `SELECT site_id AS siteId, fuel_type AS fuelType, SUM(quantity) AS quantity
         FROM fuel_collections
        WHERE ${base} AND status = 'in_transit'
        GROUP BY site_id, fuel_type`,
      { replacements, type: QueryTypes.SELECT }
    ),
    sequelize.query(
      `SELECT site_id AS siteId, fuel_type AS fuelType,
              SUM(shortage_quantity) AS quantity, SUM(shortage_value) AS value
         FROM fuel_collections
        WHERE ${base} AND status = 'received'${sqlDateRange('received_date', range)}
        GROUP BY site_id, fuel_type`,
      { replacements, type: QueryTypes.SELECT }
    ),
    sequelize.query(
      `SELECT site_id AS siteId, fuel_type AS fuelType, COUNT(*) AS fills,
              SUM(quantity) AS quantity, SUM(amount) AS value
         FROM fuel_transactions
        WHERE ${base} AND status = 'active' AND source = 'DIRECT_PUMP'${sqlDateRange('txn_date', range)}
        GROUP BY site_id, fuel_type`,
      { replacements, type: QueryTypes.SELECT }
    ),
  ]);

  const rows = new Map();
  const rowFor = (siteId, type) => {
    const key = `${siteId}:${type}`;
    if (!rows.has(key)) {
      rows.set(key, {
        siteId,
        fuelType: type,
        opening: emptyAmount(),
        received: emptyAmount(),
        issued: emptyAmount(),
        external: emptyAmount(),
        // Dip-test adjustments: found (+) less lost (−).
        adjusted: emptyAmount(),
        closing: emptyAmount(),
        collected: { trips: 0, quantity: 0, amount: 0 },
        transitLoss: emptyAmount(),
        inTransitNow: 0,
        directPump: { fills: 0, quantity: 0, value: 0 },
      });
    }
    return rows.get(key);
  };

  for (const r of opening) addTo(rowFor(r.siteId, r.fuelType).opening, r.quantity, r.value);
  for (const r of movements) {
    const row = rowFor(r.siteId, r.fuelType);
    if (r.entryType === 'RECEIPT') addTo(row.received, r.quantity, r.value);
    else if (r.entryType === 'ISSUE') addTo(row.issued, r.quantity, r.value);
    else if (r.entryType === 'ISSUE_REVERSAL') addTo(row.issued, -r.quantity, -r.value);
    else if (r.entryType === 'EXTERNAL_ISSUE') addTo(row.external, r.quantity, r.value);
    else if (r.entryType === 'EXTERNAL_ISSUE_REVERSAL') addTo(row.external, -r.quantity, -r.value);
    else if (r.entryType === 'ADJUSTMENT') addTo(row.adjusted, r.direction === 'IN' ? r.quantity : -r.quantity, r.direction === 'IN' ? r.value : -r.value);
  }
  for (const r of collections) {
    const row = rowFor(r.siteId, r.fuelType);
    row.collected = {
      trips: Number(r.trips),
      quantity: roundQuantity(Number(r.quantity)),
      amount: roundMoney(Number(r.amount)),
    };
  }
  for (const r of losses) addTo(rowFor(r.siteId, r.fuelType).transitLoss, r.quantity ?? 0, r.value ?? 0);
  for (const r of inTransit) rowFor(r.siteId, r.fuelType).inTransitNow = roundQuantity(Number(r.quantity));
  for (const r of directPump) {
    rowFor(r.siteId, r.fuelType).directPump = {
      fills: Number(r.fills),
      quantity: roundQuantity(Number(r.quantity)),
      value: roundMoney(Number(r.value)),
    };
  }

  for (const row of rows.values()) {
    row.closing = {
      quantity: roundQuantity(row.opening.quantity + row.received.quantity - row.issued.quantity - row.external.quantity + row.adjusted.quantity),
      value: roundMoney(row.opening.value + row.received.value - row.issued.value - row.external.value + row.adjusted.value),
    };
  }

  const names = await siteNamesById(tenantId, [...rows.values()].map((r) => r.siteId));
  const data = [...rows.values()]
    .map((row) => ({ ...row, siteName: names.get(row.siteId) ?? null }))
    .sort((a, b) => String(a.siteName).localeCompare(String(b.siteName)) || a.fuelType.localeCompare(b.fuelType));

  return { dateFrom, dateTo, rows: data };
}

async function assetConsumption({ tenantId, auth, query }) {
  const range = readRange(query);
  const { dateFrom, dateTo } = range;
  const scope = siteScope(auth, query);

  const where = { tenantId, status: 'active' };
  const txnDate = whereDateRange(range);
  if (txnDate) where.txnDate = txnDate;
  if (scope.siteId) where.siteId = scope.siteId;
  const assetType = parseEnumFilter(query.assetType, FuelTransaction.ASSET_TYPES, 'Asset type');
  if (assetType) where.assetType = assetType;

  const entries = await FuelTransaction.findAll({ where, order: [['txnDate', 'ASC'], ['txnTime', 'ASC'], ['id', 'ASC']] });

  const groups = new Map();
  for (const entry of entries) {
    const key = `${entry.assetType}:${entry.assetId}:${entry.meterType}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }

  const vehicleIds = [...new Set(entries.filter((e) => e.assetType === 'VEHICLE').map((e) => e.assetId))];
  const machineIds = [...new Set(entries.filter((e) => e.assetType === 'MACHINERY').map((e) => e.assetId))];
  const [vehicles, machines] = await Promise.all([
    vehicleIds.length ? Vehicle.findAll({ where: { tenantId, assetId: vehicleIds }, attributes: ['assetId', 'registrationNumber', 'currentSiteId'] }) : [],
    machineIds.length ? Machinery.findAll({ where: { tenantId, assetId: machineIds }, attributes: ['assetId', 'name', 'rcpl', 'currentSiteId'] }) : [],
  ]);
  const labels = new Map();
  for (const v of vehicles) labels.set(`VEHICLE:${v.assetId}`, v.registrationNumber);
  for (const m of machines) labels.set(`MACHINERY:${m.assetId}`, Machinery.label(m));

  const rows = [...groups.values()].map((group) => {
    const first = group[0];
    const summary = summariseEfficiency({
      assetType: first.assetType,
      assetId: first.assetId,
      meterType: first.meterType,
      entries: group,
    });
    const litresFrom = (source) =>
      roundQuantity(group.filter((e) => e.source === source).reduce((sum, e) => sum + Number(e.quantity), 0));
    return {
      ...summary,
      assetLabel: labels.get(`${first.assetType}:${first.assetId}`) ?? null,
      siteStockLitres: litresFrom('SITE_STOCK'),
      directPumpLitres: litresFrom('DIRECT_PUMP'),
    };
  });

  rows.sort((a, b) => b.totalCost - a.totalCost);

  const totals = rows.reduce(
    (sum, r) => ({ litres: roundQuantity(sum.litres + r.totalLitres), cost: roundMoney(sum.cost + r.totalCost) }),
    { litres: 0, cost: 0 }
  );

  return { dateFrom, dateTo, totals, rows };
}

function summariseCollections(collections, keyOf, labelOf) {
  const groups = new Map();
  for (const c of collections) {
    const key = keyOf(c);
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        label: labelOf(c),
        trips: 0,
        collectedQuantity: 0,
        amount: 0,
        receivedQuantity: 0,
        shortageQuantity: 0,
        shortageValue: 0,
        inTransit: 0,
      });
    }
    const g = groups.get(key);
    g.trips += 1;
    g.collectedQuantity = roundQuantity(g.collectedQuantity + Number(c.quantity));
    g.amount = roundMoney(g.amount + Number(c.amount));
    if (c.status === 'received') {
      g.receivedQuantity = roundQuantity(g.receivedQuantity + Number(c.receivedQuantity));
      g.shortageQuantity = roundQuantity(g.shortageQuantity + Number(c.shortageQuantity));
      g.shortageValue = roundMoney(g.shortageValue + Number(c.shortageValue));
    } else {
      g.inTransit += 1;
    }
  }
  return [...groups.values()].sort((a, b) => b.amount - a.amount);
}

async function collectionsSummary({ tenantId, auth, query }) {
  const range = readRange(query);
  const { dateFrom, dateTo } = range;
  const scope = siteScope(auth, query);

  const where = { tenantId, status: { [Op.ne]: 'cancelled' } };
  const collectionDate = whereDateRange(range);
  if (collectionDate) where.collectionDate = collectionDate;
  if (scope.siteId) where.siteId = scope.siteId;
  const fuelType = parseEnumFilter(query.fuelType, STORABLE_FUEL_TYPES, 'Fuel type');
  if (fuelType) where.fuelType = fuelType;

  const collections = await FuelCollection.findAll({
    where,
    include: [
      { model: FuelStation, as: 'fuelStation', attributes: ['stationName'] },
      { model: Vehicle, as: 'carrierVehicle', attributes: ['assetId', 'registrationNumber'] },
    ],
  });

  const byStation = summariseCollections(collections, (c) => c.fuelStationId, (c) => c.fuelStation?.stationName ?? null);
  const byCarrier = summariseCollections(
    collections,
    (c) => c.carrierVehicleId,
    (c) => (c.carrierVehicle ? `${c.carrierVehicle.registrationNumber} (${c.carrierVehicle.assetId})` : null)
  );
  const [totals] = summariseCollections(collections, () => 'all', () => 'All');

  return {
    dateFrom,
    dateTo,
    totals: totals ?? { trips: 0, collectedQuantity: 0, amount: 0, receivedQuantity: 0, shortageQuantity: 0, shortageValue: 0, inTransit: 0 },
    byStation,
    byCarrier,
  };
}

const vehicleKey = (vehicleNumber) => String(vehicleNumber).replace(/[\s-]+/g, '').toUpperCase();

function emptyExternalGroup(extra) {
  return { ...extra, entries: 0, vehicles: new Set(), litres: 0, value: 0 };
}

function addExternal(group, entry) {
  group.entries += 1;
  group.vehicles.add(vehicleKey(entry.vehicleNumber));
  group.litres = roundQuantity(group.litres + Number(entry.quantity));
  group.value = roundMoney(group.value + Number(entry.amount));
}

const finishExternalGroup = ({ vehicles, ...rest }) => ({ ...rest, vehicles: vehicles.size });

// Fuel given from site stock to vehicles outside the organization. Valued at the site's average cost.
async function externalFuel({ tenantId, auth, query }) {
  const range = readRange(query);
  const { dateFrom, dateTo } = range;
  const scope = siteScope(auth, query);

  const where = { tenantId, status: 'active' };
  const entryDate = whereDateRange(range);
  if (entryDate) where.entryDate = entryDate;
  if (scope.siteId) where.siteId = scope.siteId;
  const fuelType = parseEnumFilter(query.fuelType, STORABLE_FUEL_TYPES, 'Fuel type');
  if (fuelType) where.fuelType = fuelType;
  const category = parseEnumFilter(query.category, ExternalFuelEntry.CATEGORIES, 'Category');
  if (category) where.category = category;

  const entries = await ExternalFuelEntry.findAll({
    where,
    order: [['entryDate', 'DESC'], ['entryTime', 'DESC'], ['id', 'DESC']],
  });
  const names = await siteNamesById(tenantId, entries.map((e) => e.siteId));

  const totals = emptyExternalGroup({});
  const parties = new Map();
  const categories = new Map();
  for (const entry of entries) {
    addExternal(totals, entry);

    const partyKey = entry.partyName.trim().toLowerCase();
    if (!parties.has(partyKey)) parties.set(partyKey, emptyExternalGroup({ partyName: entry.partyName, categories: new Set() }));
    const party = parties.get(partyKey);
    party.categories.add(entry.category);
    addExternal(party, entry);

    if (!categories.has(entry.category)) categories.set(entry.category, emptyExternalGroup({ category: entry.category }));
    addExternal(categories.get(entry.category), entry);
  }

  const byParty = [...parties.values()]
    .map(({ categories: seen, ...party }) => ({ ...finishExternalGroup(party), categories: [...seen].sort() }))
    .sort((a, b) => b.value - a.value || a.partyName.localeCompare(b.partyName));
  const byCategory = [...categories.values()].map(finishExternalGroup).sort((a, b) => b.value - a.value);

  return {
    dateFrom,
    dateTo,
    totals: finishExternalGroup(totals),
    byParty,
    byCategory,
    entries: entries.map((e) => ({ ...e.toPublicJSON(), siteName: names.get(e.siteId) ?? null })),
  };
}

module.exports = { siteRegister, assetConsumption, collectionsSummary, externalFuel };
