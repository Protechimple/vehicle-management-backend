const { Op, Transaction, QueryTypes } = require('sequelize');

const { sequelize, CentringCategory, CentringSubCategory, CentringSupplier, CentringItem, CentringEntry, CentringEntryLine, Site, User, Vehicle } = require('../models');
const AppError = require('../utils/AppError');
const { requireText, optionalText, requireNumber, optionalNumber } = require('../utils/validation');
const { parseListQuery, parseEnumFilter, containsPattern } = require('../utils/queryOptions');
const { buildListResponse } = require('../utils/listResponse');
const { recordArchive, recordCreate, recordUpdate } = require('./audit.service');
const { nextSequentialCode } = require('./codeGenerator');
const { roundQuantity, roundMoney, roundUnitCost, requireBusinessDate, optionalDateFilter, siteNamesById } = require('./fuelCommon');
const { ownSiteFor, allowedSiteIds } = require('./siteAccess');
const { can } = require('../config/permissions');
const {
  LEGS_SQL,
  WORK_SQL,
  canSeeSite,
  readSite,
  siteFilter,
  stockRows,
  workRows,
  incomingRows,
  holdingsWithStoreAt,
  storeAt,
  averageRate,
} = require('./centringStock');
const batches = require('./centringBatches');

// Centring Inventory, site by site. Material is bought into a site, used there, carried to the next site and used again,
// until it is scrapped:
//   purchase   — bought from a supplier into a site
//   dispatch   — sent from one site to another by vehicle. It leaves the sending site at once and is in transit until
//                the receiving site counts what arrived; only that is added there, and the rest is missing. Missing
//                material that turns up later is added to the receiving site by a "Found" adjustment.
//   scrap      — damaged or worn-out material taken out of a site's stock, with what it is worth as scrap
//   adjustment — lost at a site, or a stock count that corrects a site's stock
//   issue      — from a site's store to its workers, for a piece of work; the material stays the site's
//   return     — back from the workers to the same store, against one issue; what came back damaged is scrapped, what
//                was lost is written off and what was used up at work (cement and the like) is consumed, by a scrap, a
//                "Lost" adjustment and a consume entry linked to the return
//   consume    — material used up at work, made by a return

const MAX_LINES = 200;
const MAX_QUANTITY = 10000000;
const MAX_PRICE = 10000000;

// Return is not created through createEntry: it is made against an issue (returnIssue).
const ACTION_FOR = { purchase: 'PURCHASE', dispatch: 'DISPATCH', scrap: 'SCRAP', adjustment: 'ADJUST', issue: 'ISSUE' };
const TYPE_LABEL = { purchase: 'Purchase', dispatch: 'Dispatch', scrap: 'Scrap', adjustment: 'Adjustment', issue: 'Issue', return: 'Return', consume: 'Used' };

const seesCost = (auth) => can(auth, 'CENTRING', 'VIEW_COST');

function formatQuantity(value, unit) {
  return `${Number(value).toLocaleString('en-IN', { maximumFractionDigits: 3 })} ${unit}`;
}

function readId(value, label) {
  const id = requireNumber(value, label, { min: 1 });
  if (!Number.isInteger(id)) throw AppError.badRequest(`Choose the ${label.toLowerCase()}`);
  return id;
}

function siteName(names, id) {
  return names.get(Number(id)) ?? 'Unknown site';
}

const num = (value) => (value == null ? 0 : Number(value));

// ---------------------------------------------------------------------------------------------------------------------
// The sites a user picks from: their own, or every active site for the Admin. A dispatch may go to any active site.

async function getSites({ tenantId, auth }) {
  const own = allowedSiteIds(auth);
  const sites = await Site.findAll({ where: { tenantId, status: 'active' }, attributes: ['id', 'name'], order: [['name', 'ASC']] });
  const all = sites.map((s) => ({ id: s.id, name: s.name }));
  return { own: own ? all.filter((s) => own.map(Number).includes(s.id)) : all, all: can(auth, 'CENTRING', 'DISPATCH') ? all : [] };
}

// ---------------------------------------------------------------------------------------------------------------------
// Stock: item by item, how much is at each site, how much is on its way there, and (for those who see costs) the value
// held. Each site's value and rate are its own: what it paid, less what left it, plus what reached it at the sending
// site's rate.

const itemInclude = [
  { model: CentringCategory, as: 'category', attributes: ['id', 'categoryName'] },
  { model: CentringSubCategory, as: 'subCategory', attributes: ['id', 'subCategoryName'] },
];

// With `asOf` (YYYY-MM-DD) the stock as it stood at the end of that day (what a stock count dated then is compared
// with): what was held, in the store and with the workers. Material on its way and the batches held are then not given.
async function getStock({ tenantId, auth, query }) {
  const siteIds = siteFilter(auth, query.siteId);
  const withCost = seesCost(auth);
  const asOf = optionalDateFilter(query.asOf, 'As of date') ?? null;
  const [held, incoming, work] = await Promise.all([
    stockRows(tenantId, { siteIds, dateTo: asOf }),
    asOf ? [] : incomingRows(tenantId, { siteIds }),
    workRows(tenantId, { siteIds, dateTo: asOf }),
  ]);

  // One record per site and item, holding what is there (in the store and with the workers) and what is coming.
  const bySiteItem = new Map();
  const at = (siteId, itemId) => {
    const key = `${siteId}:${itemId}`;
    if (!bySiteItem.has(key)) bySiteItem.set(key, { siteId, itemId, quantity: 0, value: 0, incoming: 0, withWorkers: 0 });
    return bySiteItem.get(key);
  };
  for (const r of held) if (r.quantity !== 0) Object.assign(at(r.siteId, r.itemId), { quantity: r.quantity, value: r.value });
  for (const r of incoming) at(r.siteId, r.itemId).incoming = r.quantity;
  for (const r of work) at(r.siteId, r.itemId).withWorkers = r.quantity;
  const rows = [...bySiteItem.values()];
  if (rows.length === 0) return { items: [], ...(withCost ? { totalValue: 0 } : {}) };

  const itemWhere = { tenantId, id: [...new Set(rows.map((r) => r.itemId))] };
  if (query.categoryId) itemWhere.categoryId = readId(query.categoryId, 'Category');
  if (query.subCategoryId) itemWhere.subCategoryId = readId(query.subCategoryId, 'Sub category');
  const search = typeof query.search === 'string' ? query.search.trim() : '';
  if (search) itemWhere.itemName = { [Op.like]: containsPattern(search) };

  const [items, names, heldBatches] = await Promise.all([
    CentringItem.findAll({ where: itemWhere, include: itemInclude, order: [['itemName', 'ASC']] }),
    siteNamesById(tenantId, rows.map((r) => r.siteId)),
    withCost && !asOf ? batches.siteBatchHoldings(tenantId, siteIds) : new Map(),
  ]);

  const byItem = new Map();
  for (const r of rows) byItem.set(r.itemId, [...(byItem.get(r.itemId) ?? []), r]);

  const result = items
    .map((item) => {
      const sites = (byItem.get(item.id) ?? [])
        .map((r) => ({
          siteId: r.siteId,
          siteName: siteName(names, r.siteId),
          // quantity: all the site holds; available: what of it is in the store; withWorkers: issued, not yet returned.
          quantity: r.quantity,
          withWorkers: r.withWorkers,
          available: roundQuantity(r.quantity - r.withWorkers),
          incoming: r.incoming,
          // The batches held, each at its own purchase cost — what the value is made of.
          ...(withCost ? { averageRate: averageRate(r), value: r.value, ...(asOf ? {} : { batches: heldBatches.get(`${r.siteId}:${r.itemId}`) ?? [] }) } : {}),
        }))
        .sort((a, b) => a.siteName.localeCompare(b.siteName));
      const quantity = roundQuantity(sites.reduce((sum, s) => sum + s.quantity, 0));
      const total = (key) => roundQuantity(sites.reduce((sum, s) => sum + s[key], 0));
      const base = { ...item.toPublicJSON(), quantity, withWorkers: total('withWorkers'), available: total('available'), incoming: total('incoming'), sites };
      if (!withCost) return base;
      // The item's totals are the sum of its sites; its rate here is only that total's average, for display.
      const value = roundMoney(sites.reduce((sum, s) => sum + s.value, 0));
      return { ...base, averageRate: averageRate({ quantity, value }), value };
    })
    .sort(
      (a, b) =>
        String(a.categoryName).localeCompare(String(b.categoryName)) ||
        String(a.subCategoryName).localeCompare(String(b.subCategoryName)) ||
        a.itemName.localeCompare(b.itemName)
    );

  return withCost ? { items: result, totalValue: roundMoney(result.reduce((sum, i) => sum + i.value, 0)) } : { items: result };
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading an entry

function readLines(value, { label = 'quantity', priced = false, counted = false, scrap = false } = {}) {
  if (!Array.isArray(value) || value.length === 0) throw AppError.badRequest('Add at least one item');
  if (value.length > MAX_LINES) throw AppError.badRequest(`An entry can list at most ${MAX_LINES} items`);
  const lines = value.map((line, index) => {
    const name = `Item ${index + 1}`;
    const itemId = readId(line?.itemId, `${name}: item`);
    const quantity = roundQuantity(requireNumber(counted ? line?.countedQuantity : line?.quantity, `${name}: ${label}`, { min: 0 }));
    if (!counted && quantity <= 0) throw AppError.badRequest(`${name}: ${label} must be greater than 0`);
    if (quantity > MAX_QUANTITY) throw AppError.badRequest(`${name}: ${label} cannot be more than ${MAX_QUANTITY.toLocaleString('en-IN')}`);
    if (counted) {
      // A rate is asked for only when stock is found of an item that never came to this site, so it has no rate yet.
      const rate = optionalNumber(line?.unitPrice, `${name}: rate`, { min: 0 });
      if (rate != null && rate > MAX_PRICE) throw AppError.badRequest(`${name}: rate is too large`);
      return { itemId, quantity, unitPrice: rate == null ? null : roundUnitCost(rate) };
    }
    if (scrap) {
      // What this quantity is worth as scrap, in all — sold, or expected to be sold, for this much.
      const scrapValue = roundMoney(requireNumber(line?.scrapValue, `${name}: scrap value`, { min: 0 }));
      if (scrapValue > MAX_PRICE * 10) throw AppError.badRequest(`${name}: scrap value is too large`);
      return { itemId, quantity, scrapValue };
    }
    if (!priced) return { itemId, quantity };
    const unitPrice = roundUnitCost(requireNumber(line?.unitPrice, `${name}: unit price`, { min: 0 }));
    if (unitPrice > MAX_PRICE) throw AppError.badRequest(`${name}: unit price is too large`);
    const taxPercent = optionalNumber(line?.taxPercent, `${name}: tax %`, { min: 0, max: 100 }) ?? 0;
    return { itemId, quantity, unitPrice, taxPercent: roundMoney(taxPercent) };
  });
  if (new Set(lines.map((l) => l.itemId)).size !== lines.length) throw AppError.badRequest('The same item is listed twice. Put its full quantity on one line.');
  return lines;
}

// The site an entry happens at. A user with one site always gets it; others must name one of theirs.
function readOwnSite(auth, value, label = 'Site') {
  return ownSiteFor(auth, value) ?? readSite(value, label);
}

// The vehicle that carries a dispatch: one of the organization's vehicles, or the number of a hired one. Both optional.
async function readVehicle(tenantId, payload) {
  if (payload.vehicleId !== undefined && payload.vehicleId !== null && payload.vehicleId !== '') {
    const vehicleId = readId(payload.vehicleId, 'Vehicle');
    const vehicle = await Vehicle.findOne({ where: { tenantId, id: vehicleId }, attributes: ['id'] });
    if (!vehicle) throw AppError.badRequest('Vehicle not found');
    return { vehicleId, vehicleNumber: null };
  }
  const typed = optionalText(payload.vehicleNumber, 'Vehicle no.', { max: 32 });
  return { vehicleId: null, vehicleNumber: typed ? typed.toUpperCase() : null };
}

// Turns a request into the entry to save: where it happens and what it moves.
async function readEntry(tenantId, auth, payload) {
  const entryType = parseEnumFilter(payload.entryType, CentringEntry.TYPES, 'Entry type');
  if (!entryType) throw AppError.badRequest('Entry type is required');
  if (!ACTION_FOR[entryType]) throw AppError.badRequest('A return, or material used at work, is recorded from its issue');
  if (!can(auth, 'CENTRING', ACTION_FOR[entryType])) throw AppError.forbidden(`You are not allowed to record a centring ${TYPE_LABEL[entryType].toLowerCase()}`);
  const common = { entryType, entryDate: requireBusinessDate(payload.entryDate, 'Date'), remarks: optionalText(payload.remarks, 'Remarks', { max: 1000 }) };

  if (entryType === 'purchase') {
    const supplierId = readId(payload.supplierId, 'Supplier');
    const supplier = await CentringSupplier.findOne({ where: { tenantId, id: supplierId } });
    if (!supplier) throw AppError.badRequest('Supplier not found');
    if (supplier.status !== 'active') throw AppError.badRequest('This supplier is archived. Restore it first.');
    return {
      ...common,
      from: null,
      to: readOwnSite(auth, payload.siteId),
      supplierId,
      billNumber: optionalText(payload.billNumber, 'Bill no.', { max: 60 }),
      lines: readLines(payload.lines, { priced: true }),
    };
  }

  if (entryType === 'dispatch') {
    const from = readSite(payload.fromSiteId, 'From site');
    if (!canSeeSite(auth, from)) throw AppError.forbidden('You can only dispatch from your own sites');
    const to = readSite(payload.toSiteId, 'To site');
    if (to === from) throw AppError.badRequest('Choose a different site to dispatch to');
    return {
      ...common,
      from,
      to,
      ...(await readVehicle(tenantId, payload)),
      driverName: optionalText(payload.driverName, 'Driver', { max: 150 }),
      lines: readLines(payload.lines),
    };
  }

  if (entryType === 'scrap') {
    return { ...common, from: null, to: readOwnSite(auth, payload.siteId), lines: readLines(payload.lines, { scrap: true }) };
  }

  if (entryType === 'issue') {
    return {
      ...common,
      from: null,
      to: readOwnSite(auth, payload.siteId),
      purpose: requireText(payload.purpose, 'Work / purpose', { max: 255 }),
      issuedTo: optionalText(payload.issuedTo, 'Issued to', { max: 150 }),
      lines: readLines(payload.lines),
    };
  }

  const reason = requireText(payload.reason, 'Reason', { max: 40 });
  if (!CentringEntry.ADJUSTMENT_REASONS.includes(reason)) throw AppError.badRequest(`Reason must be one of: ${CentringEntry.ADJUSTMENT_REASONS.join(', ')}`);
  const counted = reason === 'Stock count';
  return {
    ...common,
    from: null,
    to: readOwnSite(auth, payload.siteId),
    reason,
    counted,
    lines: readLines(payload.lines, { counted, label: counted ? 'counted quantity' : 'quantity' }),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Saving an entry

// Every change to centring stock runs in one of these. Its items are locked (lockItems) so that changes to the same item
// take turns, and READ COMMITTED makes every read after the lock see what the change before it saved. Under MySQL's
// default (REPEATABLE READ) a transaction keeps reading the data as it was at its first read, which may come before
// the lock: two changes saved at the same moment would then both see the old stock, and both could take the same
// material (stock below zero). `SET TRANSACTION` applies to this transaction only, not to the pooled connection.
function stockTransaction(work) {
  return sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED }, work);
}

// Items are locked in id order: every stock change of an item, at any site, takes its turn.
async function lockItems(tenantId, itemIds, transaction) {
  const ids = [...new Set(itemIds)].sort((a, b) => a - b);
  const items = await CentringItem.findAll({ where: { tenantId, id: ids }, order: [['id', 'ASC']], transaction, lock: Transaction.LOCK.UPDATE });
  return new Map(items.map((i) => [i.id, i]));
}

async function assertSitesActive(tenantId, siteIds, transaction) {
  const ids = siteIds.filter((id) => id !== null);
  const sites = await Site.findAll({ where: { tenantId, id: ids }, transaction });
  for (const id of ids) {
    const site = sites.find((s) => s.id === id);
    if (!site) throw AppError.badRequest('Site not found');
    if (site.status !== 'active') throw AppError.badRequest(`${site.name} is archived, so centring cannot be recorded at it`);
  }
  return new Map(sites.map((s) => [s.id, s.name]));
}

// `available` is what is in the site's store (material with the workers must be returned first).
function assertEnough(lines, available, itemsById, place) {
  for (const line of lines) {
    const item = itemsById.get(line.itemId);
    const have = available.get(line.itemId) ?? 0;
    if (line.quantity > have) {
      throw AppError.conflict(
        have > 0 ? `Only ${formatQuantity(have, item.unit)} of ${item.itemName} is available in the store at ${place}.` : `There is no ${item.itemName} in the store at ${place}.`
      );
    }
  }
}

// The lines as saved, with their direction and value. Every line that takes material from a site takes purchase batches,
// oldest first, each at its own cost incl. GST — never an average or a latest rate. Its amount is the sum of those
// batches (`pieces`, saved with the entry):
//   purchase          — at its price incl. tax; it becomes a new batch
//   dispatch          — the sending site's oldest batches; the same batches reach the other site
//   scrap, loss, used — that site's oldest batches; from a return, the very batches that came back (`forced`)
//   issue             — the store's oldest batches, handed to the workers (the site still holds them)
//   stock found       — a new batch at the rate of the last purchase batch that came to this site; if none ever did,
//                       the rate entered on the count
async function valueLines(tenantId, entry, itemsById, siteNames, transaction, forced = null) {
  if (entry.entryType === 'purchase') {
    return entry.lines.map((l) => ({ ...l, direction: 'in', amount: roundMoney(l.quantity * l.unitPrice * (1 + l.taxPercent / 100)) }));
  }

  const source = entry.from ?? entry.to;
  const place = siteNames.get(source) ?? 'this site';
  // The batches `quantity` of an item leaves the store with on the entry's date, oldest first.
  const pick = async (itemId, quantity) => {
    if (forced?.has(itemId)) return forced.get(itemId);
    try {
      return await batches.pickOldestFirst(tenantId, { siteId: source, itemId, quantity, date: entry.entryDate }, transaction);
    } catch (error) {
      if (!(error instanceof batches.NotThereOnDate)) throw error;
      const item = itemsById.get(itemId);
      throw AppError.conflict(
        `On ${entry.entryDate} only ${formatQuantity(error.availableThen, item.unit)} of ${item.itemName} could be taken from the store at ${place}. Material that came later can't be used on an earlier date, and material that a later entry used can't be taken again. Use a later date.`
      );
    }
  };
  const priced = (l, pieces) => {
    const amount = roundMoney(pieces.reduce((sum, p) => sum + p.amount, 0));
    return { ...l, unitPrice: roundUnitCost(amount / l.quantity), taxPercent: 0, amount, pieces };
  };
  const itemIds = entry.lines.map((l) => l.itemId);

  // A count sets the store to what was counted (material with the workers is not counted): the difference is added or
  // taken away. It is compared with the store as it stood on the count's date (everything up to the end of that day),
  // not with today's store: a count dated in the past corrects that day, and what happened after it still follows.
  if (entry.counted) {
    const thatDay = await holdingsWithStoreAt(tenantId, source, itemIds, transaction, { dateTo: entry.entryDate });
    const lines = entry.lines
      .map((l) => {
        const difference = roundQuantity(l.quantity - (thatDay.get(l.itemId)?.store ?? 0));
        return { itemId: l.itemId, direction: difference < 0 ? 'out' : 'in', quantity: Math.abs(difference), enteredRate: l.unitPrice };
      })
      .filter((l) => l.quantity > 0);
    if (lines.length === 0) throw AppError.badRequest('The counted quantities match the stock, so there is nothing to adjust.');

    const valued = [];
    for (const { enteredRate, ...l } of lines) {
      if (l.direction === 'out') {
        valued.push(priced(l, await pick(l.itemId, l.quantity)));
        continue;
      }
      // Found on the count: a new batch, at the rate of this site's last purchase batch up to the count's date (never an
      // average, and never a purchase that came after the count).
      let rate = await batches.lastPurchaseRate(tenantId, { siteId: source, itemId: l.itemId, date: entry.entryDate }, transaction);
      if (rate == null) rate = enteredRate;
      if (rate == null) {
        const item = itemsById.get(l.itemId);
        throw AppError.badRequest(`No purchased ${item.itemName} has come to ${place}, so it has no purchase rate there. Enter its rate on the count.`);
      }
      const amount = roundMoney(l.quantity * rate);
      valued.push({ ...l, unitPrice: roundUnitCost(rate), taxPercent: 0, amount, newBatch: { kind: 'found', unitPrice: roundUnitCost(rate), taxPercent: 0 } });
    }
    return valued;
  }

  const held = await holdingsWithStoreAt(tenantId, source, itemIds, transaction);
  assertEnough(entry.lines, new Map([...held].map(([itemId, h]) => [itemId, h.store])), itemsById, place);
  // An issue moves material from the store to the workers: the site keeps it (its value does not change), but the
  // batches it handed over, and what they cost, are kept with it.
  // A dispatch's lines are what reaches the receiving site (and leaves the sending one); scrap and losses take stock
  // away. Either way the value is that of the batches that leave.
  const direction = entry.entryType === 'dispatch' ? 'in' : 'out';
  const valued = [];
  for (const l of entry.lines) valued.push(priced({ ...l, direction }, await pick(l.itemId, l.quantity)));
  return valued;
}

async function createEntry({ tenantId, auth, actingUserId, payload }) {
  const entry = await readEntry(tenantId, auth, payload);

  const id = await stockTransaction(async (transaction) => {
    const siteNames = await assertSitesActive(tenantId, [entry.from, entry.to], transaction);
    const itemsById = await lockItems(tenantId, entry.lines.map((l) => l.itemId), transaction);
    for (const line of entry.lines) {
      const item = itemsById.get(line.itemId);
      if (!item) throw AppError.badRequest('One of the items was not found. Reload and try again.');
      if (item.status !== 'active') throw AppError.badRequest(`${item.itemName} is archived. Restore it first.`);
    }
    const lines = await valueLines(tenantId, entry, itemsById, siteNames, transaction);
    return (await saveEntry(tenantId, actingUserId, entry, lines, transaction)).id;
  });

  return getEntry({ tenantId, auth, id });
}

// Saves an entry and its valued lines, numbered by its type, and records it in the audit log.
async function saveEntry(tenantId, actingUserId, entry, lines, transaction) {
  const isDispatch = entry.entryType === 'dispatch';
  const isScrap = entry.entryType === 'scrap';
  const entryNumber = await nextSequentialCode(CentringEntry, 'entryNumber', CentringEntry.PREFIXES[entry.entryType], { tenantId, transaction });
  const saved = await CentringEntry.create(
    {
      tenantId,
      entryNumber,
      entryType: entry.entryType,
      dispatchStatus: isDispatch ? 'in_transit' : null,
      entryDate: entry.entryDate,
      fromSiteId: entry.from,
      toSiteId: entry.to,
      vehicleId: entry.vehicleId ?? null,
      vehicleNumber: entry.vehicleNumber ?? null,
      driverName: entry.driverName ?? null,
      supplierId: entry.supplierId ?? null,
      billNumber: entry.billNumber ?? null,
      reason: entry.reason ?? null,
      purpose: entry.purpose ?? null,
      issuedTo: entry.issuedTo ?? null,
      relatedEntryId: entry.relatedEntryId ?? null,
      remarks: entry.remarks,
      totalAmount: roundMoney(lines.reduce((sum, l) => sum + l.amount, 0)),
      scrapValue: isScrap ? roundMoney(lines.reduce((sum, l) => sum + l.scrapValue, 0)) : null,
      createdBy: actingUserId,
    },
    { transaction }
  );
  const moves = [];
  for (const l of lines) {
    const savedLine = await CentringEntryLine.create(
      {
        tenantId,
        entryId: saved.id,
        itemId: l.itemId,
        direction: l.direction,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        taxPercent: l.taxPercent,
        amount: l.amount,
        scrapValue: isScrap ? l.scrapValue : null,
        damagedQuantity: l.damagedQuantity ?? null,
        lostQuantity: l.lostQuantity ?? null,
        usedQuantity: l.usedQuantity ?? null,
      },
      { transaction }
    );
    moves.push(...(await batchMovesOf(tenantId, saved, l, savedLine.id, transaction)));
  }
  await batches.writeMoves(tenantId, moves, transaction);
  const logged = lines.map(({ pieces, newBatch, ...l }) => ({ ...l, ...(pieces ? { batches: pieces.map((p) => ({ batchId: p.batchId, quantity: p.quantity, amount: p.amount })) } : {}) }));
  await recordCreate({ tenantId, entityType: 'CentringEntry', entityId: saved.id, performedBy: actingUserId, after: { ...saved.toPublicJSON(), lines: logged } }, { transaction });
  return saved;
}

// The batch moves one saved line makes (see centringBatches.js). A purchase, and stock found on a count, start a batch.
async function batchMovesOf(tenantId, entry, line, lineId, transaction) {
  const base = { entryId: entry.id, lineId, itemId: line.itemId, moveDate: entry.entryDate };
  const at = (siteId, extra) => ({ ...base, siteId, ...extra });
  if (entry.entryType === 'purchase' || line.newBatch) {
    const spec = line.newBatch ?? { kind: 'purchase', unitPrice: line.unitPrice, taxPercent: line.taxPercent };
    const batch = await batches.createBatch(tenantId, { itemId: line.itemId, originEntryId: entry.id, originLineId: lineId, batchDate: entry.entryDate, ...spec }, transaction);
    return [at(entry.toSiteId, { batchId: batch.id, quantity: line.quantity, amount: line.amount })];
  }
  const pieces = line.pieces ?? [];
  switch (entry.entryType) {
    case 'dispatch':
      return pieces.map((p) => at(entry.fromSiteId, { batchId: p.batchId, leg: 1, quantity: -p.quantity, amount: -p.amount }));
    case 'issue':
      return pieces.flatMap((p) => [
        at(entry.toSiteId, { batchId: p.batchId, quantity: -p.quantity, amount: -p.amount }),
        at(entry.toSiteId, { batchId: p.batchId, place: 'workers', quantity: p.quantity, amount: p.amount }),
      ]);
    case 'return':
      return pieces.flatMap((p) => [
        at(entry.toSiteId, { batchId: p.batchId, place: 'workers', quantity: -p.quantity, amount: -p.amount }),
        at(entry.toSiteId, { batchId: p.batchId, quantity: p.quantity, amount: p.amount }),
      ]);
    default:
      // scrap, used at work, loss, stock count short: out of the store.
      return pieces.map((p) => at(entry.toSiteId, { batchId: p.batchId, quantity: -p.quantity, amount: -p.amount }));
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Returning from the workers. Each item of an issue can come back in parts, on any number of returns, until all of it
// is accounted for. On a return, for each item, the site says how much came back in good order, how much came back
// damaged (with its scrap value) and how much was lost. All of it leaves the workers and comes into the store; the
// damaged part is then scrapped and the lost part written off, by a scrap and a "Lost" adjustment linked to the return,
// valued like any other scrap or loss at that site.

// For these issues: "issueId:itemId" -> { quantity, damaged, lost, used } accounted for so far (quantity includes the
// other three).
async function returnedSoFar(tenantId, issueIds, transaction) {
  if (issueIds.length === 0) return new Map();
  const rows = await sequelize.query(
    `SELECT e.related_entry_id AS issueId, l.item_id AS itemId, SUM(l.quantity) AS quantity,
            SUM(COALESCE(l.damaged_quantity, 0)) AS damaged, SUM(COALESCE(l.lost_quantity, 0)) AS lost,
            SUM(COALESCE(l.used_quantity, 0)) AS used
       FROM centring_entries e JOIN centring_entry_lines l ON l.entry_id = e.id
      WHERE e.tenant_id = :tenantId AND e.status = 'active' AND e.entry_type = 'return' AND e.related_entry_id IN (:issueIds)
      GROUP BY e.related_entry_id, l.item_id`,
    { replacements: { tenantId, issueIds }, type: QueryTypes.SELECT, transaction }
  );
  return new Map(
    rows.map((r) => [`${r.issueId}:${r.itemId}`, { quantity: roundQuantity(num(r.quantity)), damaged: roundQuantity(num(r.damaged)), lost: roundQuantity(num(r.lost)), used: roundQuantity(num(r.used)) }])
  );
}

async function returnIssue({ tenantId, auth, actingUserId, id, payload }) {
  const found = await CentringEntry.findOne({ where: { tenantId, id } });
  if (!found || found.status !== 'active' || found.entryType !== 'issue' || !canSeeEntry(auth, found)) throw AppError.notFound('Issue not found');

  const entryDate = requireBusinessDate(payload.returnDate, 'Return date');
  if (entryDate < found.entryDate) throw AppError.badRequest('Return date cannot be before the issue date');
  const remarks = optionalText(payload.remarks, 'Remarks', { max: 1000 });
  if (!Array.isArray(payload.lines)) throw AppError.badRequest('Enter what came back');
  const given = new Map();
  for (const [index, line] of payload.lines.entries()) {
    const name = `Item ${index + 1}`;
    const itemId = readId(line?.itemId, `${name}: item`);
    const quantityOf = (key, label) => roundQuantity(optionalNumber(line?.[key], `${name}: ${label}`, { min: 0 }) ?? 0);
    const good = quantityOf('returnedQuantity', 'returned');
    const damaged = quantityOf('damagedQuantity', 'damaged');
    const lost = quantityOf('lostQuantity', 'lost');
    const used = quantityOf('usedQuantity', 'used');
    let scrapValue = null;
    if (damaged > 0) {
      scrapValue = roundMoney(requireNumber(line?.scrapValue, `${name}: scrap value of the damaged material`, { min: 0 }));
      if (scrapValue > MAX_PRICE * 10) throw AppError.badRequest(`${name}: scrap value is too large`);
    }
    if (good + damaged + lost + used > 0) given.set(itemId, { good, damaged, lost, used, scrapValue });
  }
  if (given.size === 0) throw AppError.badRequest('Enter what came back for at least one item');

  const returnId = await stockTransaction(async (transaction) => {
    const issueLines = await CentringEntryLine.findAll({ where: { tenantId, entryId: found.id }, transaction });
    const itemsById = await lockItems(tenantId, issueLines.map((l) => l.itemId), transaction);
    // Under the row lock, so two returns against the same issue cannot both take what is left.
    const issue = await CentringEntry.findOne({ where: { tenantId, id }, transaction, lock: Transaction.LOCK.UPDATE });
    if (issue.status !== 'active') throw AppError.notFound('Issue not found');
    const siteNames = await assertSitesActive(tenantId, [issue.toSiteId], transaction);
    const back = await returnedSoFar(tenantId, [issue.id], transaction);

    const lines = [];
    // For each item, the batches that came back (oldest of what this issue still has with the workers first) and, of
    // them, which leave again as used, damaged and lost — those exact batches, at their own cost.
    const goingOut = { used: new Map(), damaged: new Map(), lost: new Map() };
    for (const [itemId, input] of given) {
      const line = issueLines.find((l) => l.itemId === itemId);
      const item = itemsById.get(itemId);
      if (!line || !item) throw AppError.badRequest('One of the items was not on this issue');
      const outstanding = roundQuantity(Number(line.quantity) - (back.get(`${issue.id}:${itemId}`)?.quantity ?? 0));
      const total = roundQuantity(input.good + input.damaged + input.lost + input.used);
      if (total > outstanding) {
        throw AppError.badRequest(
          outstanding > 0
            ? `${item.itemName}: only ${formatQuantity(outstanding, item.unit)} is still with the workers`
            : `${item.itemName}: everything issued has already been returned`
        );
      }
      const withWorkers = await batches.withWorkersOfIssue(tenantId, { issueId: issue.id, itemId }, transaction);
      const { pieces, left } = batches.takeOldestFirst(withWorkers, total);
      if (left > batches.EPSILON) throw AppError.conflict(`${item.itemName}: the batches issued on ${issue.entryNumber} could not be found. Ask the Admin to check this issue.`);
      let remaining = pieces.map((p) => ({ ...p }));
      for (const kind of ['used', 'damaged', 'lost']) {
        if (input[kind] <= 0) continue;
        const taken = batches.takeOldestFirst(remaining, input[kind]);
        goingOut[kind].set(itemId, taken.pieces);
        remaining = remaining.map((r) => {
          const t = taken.pieces.find((p) => p.batchId === r.batchId);
          return t ? { ...r, quantity: roundQuantity(r.quantity - t.quantity), amount: roundMoney(r.amount - t.amount) } : r;
        });
      }
      const amount = roundMoney(pieces.reduce((sum, p) => sum + p.amount, 0));
      lines.push({ itemId, quantity: total, direction: 'in', unitPrice: roundUnitCost(amount / total), taxPercent: 0, amount, pieces, damagedQuantity: input.damaged, lostQuantity: input.lost, usedQuantity: input.used });
    }

    const common = { entryDate, from: null, to: issue.toSiteId, remarks };
    const saved = await saveEntry(tenantId, actingUserId, { ...common, entryType: 'return', relatedEntryId: issue.id }, lines, transaction);

    // Damaged, lost and used-up material, now back in the store, leaves it as scrap, as a loss and as used at work.
    const note = `${saved.entryNumber}, returned from ${issue.entryNumber}`;
    const damaged = [...given].filter(([, g]) => g.damaged > 0).map(([itemId, g]) => ({ itemId, quantity: g.damaged, scrapValue: g.scrapValue }));
    if (damaged.length) {
      const scrap = { ...common, entryType: 'scrap', relatedEntryId: saved.id, remarks: `Damaged at work (${note})`, lines: damaged };
      await saveEntry(tenantId, actingUserId, scrap, await valueLines(tenantId, scrap, itemsById, siteNames, transaction, goingOut.damaged), transaction);
    }
    const lost = [...given].filter(([, g]) => g.lost > 0).map(([itemId, g]) => ({ itemId, quantity: g.lost }));
    if (lost.length) {
      const loss = { ...common, entryType: 'adjustment', reason: 'Lost', relatedEntryId: saved.id, remarks: `Lost at work (${note})`, lines: lost };
      await saveEntry(tenantId, actingUserId, loss, await valueLines(tenantId, loss, itemsById, siteNames, transaction, goingOut.lost), transaction);
    }
    const usedUp = [...given].filter(([, g]) => g.used > 0).map(([itemId, g]) => ({ itemId, quantity: g.used }));
    if (usedUp.length) {
      const consume = { ...common, entryType: 'consume', relatedEntryId: saved.id, remarks: `Used at work (${note})`, lines: usedUp };
      await saveEntry(tenantId, actingUserId, consume, await valueLines(tenantId, consume, itemsById, siteNames, transaction, goingOut.used), transaction);
    }
    return saved.id;
  });

  return getEntry({ tenantId, auth, id: returnId });
}

// ---------------------------------------------------------------------------------------------------------------------
// Receiving a dispatch: the receiving site counts each item. What arrived is added to that site, with its share of the
// value; the rest is missing, with an optional note of what happened to it.

async function receiveDispatch({ tenantId, auth, actingUserId, id, payload }) {
  const found = await CentringEntry.findOne({ where: { tenantId, id } });
  if (!found || found.status !== 'active' || found.entryType !== 'dispatch' || !canSeeEntry(auth, found)) throw AppError.notFound('Dispatch not found');
  if (!canSeeSite(auth, found.toSiteId)) throw AppError.forbidden('Only the receiving site can receive this dispatch');

  const receivedDate = requireBusinessDate(payload.receivedDate, 'Received date');
  if (receivedDate < found.entryDate) throw AppError.badRequest('Received date cannot be before the dispatch date');
  const remarks = optionalText(payload.remarks, 'Remarks', { max: 1000 });
  const given = new Map();
  if (!Array.isArray(payload.lines)) throw AppError.badRequest('Enter how much of each item arrived');
  for (const [index, line] of payload.lines.entries()) {
    const itemId = readId(line?.itemId, `Item ${index + 1}: item`);
    given.set(itemId, {
      receivedQuantity: roundQuantity(requireNumber(line?.receivedQuantity, `Item ${index + 1}: received quantity`, { min: 0 })),
      note: optionalText(line?.shortageNote, `Item ${index + 1}: note`, { max: 255 }),
    });
  }

  await stockTransaction(async (transaction) => {
    const lines = await CentringEntryLine.findAll({ where: { tenantId, entryId: found.id }, order: [['id', 'ASC']], transaction });
    const itemsById = await lockItems(tenantId, lines.map((l) => l.itemId), transaction);
    // Checked under the row lock, so the same dispatch received or cancelled twice at once can only happen once.
    const entry = await CentringEntry.findOne({ where: { tenantId, id }, transaction, lock: Transaction.LOCK.UPDATE });
    if (entry.status !== 'active') throw AppError.notFound('Dispatch not found');
    if (entry.dispatchStatus === 'received') throw AppError.conflict(`${entry.entryNumber} has already been received`);
    if (entry.dispatchStatus === 'cancelled') throw AppError.conflict(`${entry.entryNumber} was cancelled`);
    await assertSitesActive(tenantId, [entry.toSiteId], transaction);

    const before = { ...entry.toPublicJSON() };
    const counted = [];
    const moves = [];
    for (const line of lines) {
      const item = itemsById.get(line.itemId);
      const input = given.get(line.itemId);
      if (!input) throw AppError.badRequest(`Enter how much of ${item?.itemName ?? 'each item'} arrived`);
      const sent = Number(line.quantity);
      if (input.receivedQuantity > sent) {
        throw AppError.badRequest(`${item.itemName}: received cannot be more than the ${formatQuantity(sent, item.unit)} sent`);
      }
      const short = roundQuantity(sent - input.receivedQuantity) > 0;
      // What arrived is the oldest of the batches sent, each at its own cost; the rest of the batches are missing.
      const sentBatches = await batches.dispatchLineBatches(tenantId, { dispatchId: entry.id, lineId: line.id, itemId: line.itemId }, transaction);
      const arrived = batches.takeOldestFirst(
        sentBatches.map((b) => ({ batchId: b.batchId, quantity: b.sent, amount: b.sentAmount, unitCost: b.unitCost })),
        input.receivedQuantity
      ).pieces;
      const receivedAmount = roundMoney(arrived.reduce((sum, p) => sum + p.amount, 0));
      for (const p of arrived) {
        moves.push({ batchId: p.batchId, entryId: entry.id, lineId: line.id, siteId: entry.toSiteId, itemId: line.itemId, quantity: p.quantity, amount: p.amount, moveDate: receivedDate });
      }
      await line.update({ receivedQuantity: input.receivedQuantity, receivedAmount, shortageNote: short ? input.note : null }, { transaction });
      counted.push({ itemId: line.itemId, sent, received: input.receivedQuantity, receivedAmount, shortageNote: short ? input.note : null });
    }

    await batches.writeMoves(tenantId, moves, transaction);
    await entry.update(
      { dispatchStatus: 'received', receivedDate, receivedAt: new Date(), receivedBy: actingUserId, receiveRemarks: remarks },
      { transaction }
    );
    await recordUpdate(
      { tenantId, entityType: 'CentringEntry', entityId: entry.id, performedBy: actingUserId, before, after: { ...entry.toPublicJSON(), received: counted } },
      { transaction }
    );
  });

  return getEntry({ tenantId, auth, id });
}

// Cancelling a dispatch that has not been received: the material goes back to the sending site as if it never left.
async function cancelDispatch({ tenantId, auth, actingUserId, id }) {
  const found = await CentringEntry.findOne({ where: { tenantId, id } });
  if (!found || found.status !== 'active' || found.entryType !== 'dispatch' || !canSeeEntry(auth, found)) throw AppError.notFound('Dispatch not found');
  if (!canSeeSite(auth, found.fromSiteId)) throw AppError.forbidden('Only the sending site can cancel this dispatch');

  await stockTransaction(async (transaction) => {
    const lines = await CentringEntryLine.findAll({ where: { tenantId, entryId: found.id }, transaction });
    await lockItems(tenantId, lines.map((l) => l.itemId), transaction);
    const entry = await CentringEntry.findOne({ where: { tenantId, id }, transaction, lock: Transaction.LOCK.UPDATE });
    if (entry.status !== 'active') throw AppError.notFound('Dispatch not found');
    if (entry.dispatchStatus === 'received') throw AppError.conflict(`${entry.entryNumber} has already been received, so it can't be cancelled`);
    if (entry.dispatchStatus === 'cancelled') throw AppError.conflict(`${entry.entryNumber} is already cancelled`);
    const before = { ...entry.toPublicJSON() };
    await entry.update({ dispatchStatus: 'cancelled', cancelledAt: new Date(), cancelledBy: actingUserId }, { transaction });
    await recordUpdate({ tenantId, entityType: 'CentringEntry', entityId: entry.id, performedBy: actingUserId, before, after: entry.toPublicJSON() }, { transaction });
  });

  return getEntry({ tenantId, auth, id });
}

// ---------------------------------------------------------------------------------------------------------------------
// Missing material: what a dispatch sent that did not arrive, less anything found since.

// For these dispatches: "dispatchId:itemId" -> { quantity, amount } found so far.
async function foundSoFar(tenantId, dispatchIds, transaction) {
  if (dispatchIds.length === 0) return new Map();
  const rows = await sequelize.query(
    `SELECT e.related_entry_id AS dispatchId, l.item_id AS itemId, SUM(l.quantity) AS quantity, SUM(l.amount) AS amount
       FROM centring_entries e JOIN centring_entry_lines l ON l.entry_id = e.id
      WHERE e.tenant_id = :tenantId AND e.status = 'active' AND e.related_entry_id IN (:dispatchIds)
      GROUP BY e.related_entry_id, l.item_id`,
    { replacements: { tenantId, dispatchIds }, type: QueryTypes.SELECT, transaction }
  );
  return new Map(rows.map((r) => [`${r.dispatchId}:${r.itemId}`, { quantity: roundQuantity(num(r.quantity)), amount: roundMoney(num(r.amount)) }]));
}

// What is still missing of one dispatch line: { quantity, value }.
function stillMissing(line, found) {
  if (line.receivedQuantity == null) return { quantity: 0, value: 0 };
  const quantity = roundQuantity(Number(line.quantity) - Number(line.receivedQuantity) - (found?.quantity ?? 0));
  const value = roundMoney(Number(line.amount) - num(line.receivedAmount) - (found?.amount ?? 0));
  return quantity > 0 ? { quantity, value: Math.max(value, 0) } : { quantity: 0, value: 0 };
}

const MISSING_SQL = `
  SELECT e.id AS entryId, l.id AS lineId, l.item_id AS itemId, l.quantity AS sent, l.received_quantity AS received,
         l.amount AS amount, l.received_amount AS receivedAmount, l.shortage_note AS shortageNote,
         COALESCE(f.quantity, 0) AS foundQuantity, COALESCE(f.amount, 0) AS foundAmount
    FROM centring_entries e
    JOIN centring_entry_lines l ON l.entry_id = e.id
    LEFT JOIN (
      SELECT fe.related_entry_id, fl.item_id, SUM(fl.quantity) AS quantity, SUM(fl.amount) AS amount
        FROM centring_entries fe JOIN centring_entry_lines fl ON fl.entry_id = fe.id
       WHERE fe.tenant_id = :tenantId AND fe.status = 'active' AND fe.related_entry_id IS NOT NULL
       GROUP BY fe.related_entry_id, fl.item_id
    ) f ON f.related_entry_id = e.id AND f.item_id = l.item_id
   WHERE e.tenant_id = :tenantId AND e.status = 'active' AND e.entry_type = 'dispatch' AND e.dispatch_status = 'received'
     AND l.received_quantity < l.quantity`;

// Every dispatch line that arrived short. `open` keeps only what is still missing; `dateFrom`/`dateTo` are on the
// received date. Each row carries the dispatch's details.
async function missingRows(tenantId, auth, { siteIds, open = true, dateFrom, dateTo, itemId, limit, offset } = {}) {
  if (siteIds && siteIds.length === 0) return { rows: [], total: 0, totals: { quantityLines: 0, value: 0 } };
  const where = [
    siteIds ? ' AND (e.to_site_id IN (:siteIds) OR e.from_site_id IN (:siteIds))' : '',
    open ? ' AND l.quantity - l.received_quantity - COALESCE(f.quantity, 0) > 0' : '',
    dateFrom ? ' AND e.received_date >= :dateFrom' : '',
    dateTo ? ' AND e.received_date <= :dateTo' : '',
    itemId ? ' AND l.item_id = :itemId' : '',
  ].join('');
  const replacements = { tenantId, siteIds, dateFrom, dateTo, itemId, limit, offset };
  const paged = limit != null ? ' LIMIT :limit OFFSET :offset' : '';
  const [found, [counts]] = await Promise.all([
    sequelize.query(`${MISSING_SQL}${where} ORDER BY e.received_date DESC, e.id DESC, l.id ASC${paged}`, { replacements, type: QueryTypes.SELECT }),
    sequelize.query(
      `SELECT COUNT(*) AS total, SUM(GREATEST(x.amount - x.receivedAmount - x.foundAmount, 0)) AS value FROM (${MISSING_SQL}${where}) x`,
      { replacements, type: QueryTypes.SELECT }
    ),
  ]);
  const withCost = seesCost(auth);
  const totals = { lines: Number(counts.total), ...(withCost ? { value: roundMoney(num(counts.value)) } : {}) };
  if (found.length === 0) return { rows: [], total: Number(counts.total), totals };

  const entries = await CentringEntry.findAll({ where: { tenantId, id: [...new Set(found.map((r) => Number(r.entryId)))] } });
  const [decorated, items] = await Promise.all([
    decorateHeaders(tenantId, entries),
    CentringItem.findAll({ where: { tenantId, id: [...new Set(found.map((r) => Number(r.itemId)))] }, attributes: ['id', 'itemName', 'unit'] }),
  ]);
  const entryById = new Map(decorated.map((e) => [e.id, e]));
  const itemById = new Map(items.map((i) => [i.id, i]));

  const rows = found.map((r) => {
    const entry = entryById.get(Number(r.entryId));
    const item = itemById.get(Number(r.itemId));
    const missing = stillMissing(
      { quantity: r.sent, receivedQuantity: r.received, amount: r.amount, receivedAmount: r.receivedAmount },
      { quantity: num(r.foundQuantity), amount: num(r.foundAmount) }
    );
    return {
      id: `${r.entryId}-${r.lineId}`,
      entryId: Number(r.entryId),
      entryNumber: entry.entryNumber,
      entryDate: entry.entryDate,
      receivedDate: entry.receivedDate,
      receivedAt: entry.receivedAt,
      fromSiteId: entry.fromSiteId,
      fromSiteName: entry.fromSiteName,
      toSiteId: entry.toSiteId,
      toSiteName: entry.siteName,
      vehicleLabel: entry.vehicleLabel,
      driverName: entry.driverName,
      receivedByName: entry.receivedByName,
      itemId: Number(r.itemId),
      itemName: item?.itemName ?? null,
      unit: item?.unit ?? null,
      sentQuantity: roundQuantity(num(r.sent)),
      receivedQuantity: roundQuantity(num(r.received)),
      shortQuantity: roundQuantity(num(r.sent) - num(r.received)),
      foundQuantity: roundQuantity(num(r.foundQuantity)),
      missingQuantity: missing.quantity,
      shortageNote: r.shortageNote,
      // At the batches' own rates: what was sent less what arrived (short), less what was found since (missing).
      ...(withCost ? { shortValue: roundMoney(Math.max(num(r.amount) - num(r.receivedAmount), 0)), missingValue: missing.value } : {}),
    };
  });
  return { rows, total: Number(counts.total), totals };
}

async function getMissing({ tenantId, auth, query }) {
  const { page, limit, offset } = parseListQuery(query, { sortableFields: ['receivedDate'], defaultSort: 'receivedDate:desc' });
  const siteIds = siteFilter(auth, query.siteId);
  const dateFrom = optionalDateFilter(query.dateFrom, 'From date');
  const dateTo = optionalDateFilter(query.dateTo, 'To date');
  if (dateFrom && dateTo && dateFrom > dateTo) throw AppError.badRequest('From date must be on or before To date');
  const itemId = query.itemId ? readId(query.itemId, 'Item') : null;
  const { rows, total, totals } = await missingRows(tenantId, auth, { siteIds, dateFrom, dateTo, itemId, limit, offset });
  return { ...buildListResponse(rows, { page, limit, total }), totals };
}

// Missing material that turned up: it is added to the receiving site by a "Found" adjustment linked to the dispatch,
// carrying the missing material's share of the value it left the sending site with.
async function markFound({ tenantId, auth, actingUserId, id, payload }) {
  const dispatch = await CentringEntry.findOne({ where: { tenantId, id } });
  if (!dispatch || dispatch.status !== 'active' || dispatch.entryType !== 'dispatch' || !canSeeEntry(auth, dispatch)) throw AppError.notFound('Dispatch not found');
  if (!canSeeSite(auth, dispatch.toSiteId)) throw AppError.forbidden('Only the receiving site can mark missing material found');
  const itemId = readId(payload.itemId, 'Item');
  const quantity = roundQuantity(requireNumber(payload.quantity, 'Quantity found', { min: 0 }));
  if (quantity <= 0) throw AppError.badRequest('Quantity found must be greater than 0');
  const entryDate = requireBusinessDate(payload.entryDate, 'Date');
  const remarks = optionalText(payload.remarks, 'Remarks', { max: 1000 });

  const savedId = await stockTransaction(async (transaction) => {
    const itemsById = await lockItems(tenantId, [itemId], transaction);
    const entry = await CentringEntry.findOne({ where: { tenantId, id }, transaction, lock: Transaction.LOCK.UPDATE });
    if (entry.status !== 'active') throw AppError.notFound('Dispatch not found');
    if (entry.dispatchStatus !== 'received') throw AppError.conflict(`${entry.entryNumber} has not been received yet`);
    if (entryDate < entry.receivedDate) throw AppError.badRequest('Date cannot be before the dispatch was received');
    const line = await CentringEntryLine.findOne({ where: { tenantId, entryId: entry.id, itemId }, transaction });
    const item = itemsById.get(itemId);
    if (!line || !item) throw AppError.badRequest('This item was not on the dispatch');
    const missing = stillMissing(line, (await foundSoFar(tenantId, [entry.id], transaction)).get(`${entry.id}:${itemId}`));
    if (missing.quantity <= 0) throw AppError.conflict(`Nothing of ${item.itemName} is missing on ${entry.entryNumber}`);
    if (quantity > missing.quantity) throw AppError.badRequest(`Only ${formatQuantity(missing.quantity, item.unit)} of ${item.itemName} is missing`);
    await assertSitesActive(tenantId, [entry.toSiteId], transaction);

    // What turned up is the oldest of the batches that went missing, each at its own cost.
    const missingBatches = (await batches.dispatchLineBatches(tenantId, { dispatchId: entry.id, lineId: line.id, itemId }, transaction)).filter((b) => b.missing > 0);
    const foundPieces = batches.takeOldestFirst(
      missingBatches.map((b) => ({ batchId: b.batchId, quantity: b.missing, amount: b.missingAmount, unitCost: b.unitCost })),
      quantity
    ).pieces;
    const amount = roundMoney(foundPieces.reduce((sum, p) => sum + p.amount, 0));
    const entryNumber = await nextSequentialCode(CentringEntry, 'entryNumber', CentringEntry.PREFIXES.adjustment, { tenantId, transaction });
    const saved = await CentringEntry.create(
      {
        tenantId,
        entryNumber,
        entryType: 'adjustment',
        entryDate,
        fromSiteId: null,
        toSiteId: entry.toSiteId,
        reason: CentringEntry.FOUND_REASON,
        relatedEntryId: entry.id,
        remarks,
        totalAmount: amount,
        createdBy: actingUserId,
      },
      { transaction }
    );
    const savedLine = { itemId, direction: 'in', quantity, unitPrice: roundUnitCost(amount / quantity), taxPercent: 0, amount };
    const createdLine = await CentringEntryLine.create({ tenantId, entryId: saved.id, ...savedLine }, { transaction });
    await batches.writeMoves(
      tenantId,
      foundPieces.map((p) => ({ batchId: p.batchId, entryId: saved.id, lineId: createdLine.id, siteId: entry.toSiteId, itemId, quantity: p.quantity, amount: p.amount, moveDate: entryDate })),
      transaction
    );
    await recordCreate({ tenantId, entityType: 'CentringEntry', entityId: saved.id, performedBy: actingUserId, after: { ...saved.toPublicJSON(), lines: [savedLine] } }, { transaction });
    return saved.id;
  });

  return getEntry({ tenantId, auth, id: savedId });
}

// ---------------------------------------------------------------------------------------------------------------------
// Listing and showing entries

function canSeeEntry(auth, entry) {
  return canSeeSite(auth, entry.toSiteId) || (entry.fromSiteId !== null && canSeeSite(auth, entry.fromSiteId));
}

// An entry's own details in words: sites, people, vehicle, and the dispatch a "Found" adjustment belongs to.
async function decorateHeaders(tenantId, entries) {
  if (entries.length === 0) return [];
  const userIds = [...new Set(entries.flatMap((e) => [e.createdBy, e.receivedBy, e.cancelledBy]).filter(Boolean))];
  const [names, users, suppliers, vehicles, related] = await Promise.all([
    siteNamesById(tenantId, entries.flatMap((e) => [e.fromSiteId, e.toSiteId])),
    User.findAll({ where: { tenantId, id: userIds }, attributes: ['id', 'name'] }),
    CentringSupplier.findAll({ where: { tenantId, id: [...new Set(entries.map((e) => e.supplierId).filter(Boolean))] }, attributes: ['id', 'supplierName'] }),
    Vehicle.findAll({ where: { tenantId, id: [...new Set(entries.map((e) => e.vehicleId).filter(Boolean))] }, attributes: ['id', 'registrationNumber'] }),
    CentringEntry.findAll({ where: { tenantId, id: [...new Set(entries.map((e) => e.relatedEntryId).filter(Boolean))] }, attributes: ['id', 'entryNumber', 'entryType'] }),
  ]);
  const userNames = new Map(users.map((u) => [u.id, u.name]));
  const supplierNames = new Map(suppliers.map((s) => [s.id, s.supplierName]));
  const vehicleNumbers = new Map(vehicles.map((v) => [v.id, v.registrationNumber]));
  const relatedNumbers = new Map(related.map((r) => [r.id, r.entryNumber]));
  const relatedTypes = new Map(related.map((r) => [r.id, r.entryType]));

  return entries.map((e) => ({
    ...e.toPublicJSON(),
    typeLabel: TYPE_LABEL[e.entryType],
    siteName: siteName(names, e.toSiteId),
    fromSiteName: e.fromSiteId ? siteName(names, e.fromSiteId) : null,
    supplierName: e.supplierId ? (supplierNames.get(e.supplierId) ?? null) : null,
    vehicleLabel: e.vehicleId ? (vehicleNumbers.get(e.vehicleId) ?? null) : e.vehicleNumber,
    relatedEntryNumber: e.relatedEntryId ? (relatedNumbers.get(e.relatedEntryId) ?? null) : null,
    // What the related entry is: a dispatch (for "Found"), an issue (for a return) or a return (for its scrap and loss).
    relatedEntryType: e.relatedEntryId ? (relatedTypes.get(e.relatedEntryId) ?? null) : null,
    createdByName: userNames.get(e.createdBy) ?? null,
    receivedByName: e.receivedBy ? (userNames.get(e.receivedBy) ?? null) : null,
    cancelledByName: e.cancelledBy ? (userNames.get(e.cancelledBy) ?? null) : null,
  }));
}

async function decorate(tenantId, auth, entries) {
  if (entries.length === 0) return [];
  const withCost = seesCost(auth);
  const dispatchIds = entries.filter((e) => e.entryType === 'dispatch').map((e) => e.id);
  const issueIds = entries.filter((e) => e.entryType === 'issue').map((e) => e.id);
  const returnIds = new Set(entries.filter((e) => e.entryType === 'return').map((e) => e.id));
  const [headers, lines, found, returned] = await Promise.all([
    decorateHeaders(tenantId, entries),
    CentringEntryLine.findAll({
      where: { tenantId, entryId: entries.map((e) => e.id) },
      include: [{ model: CentringItem, as: 'item', attributes: ['id', 'itemName', 'unit'], include: itemInclude }],
      order: [['id', 'ASC']],
    }),
    foundSoFar(tenantId, dispatchIds),
    returnedSoFar(tenantId, issueIds),
  ]);
  const typeOf = new Map(entries.map((e) => [e.id, e.entryType]));
  // Batch by batch: which purchase each part of every line came from, at that purchase's own cost.
  const costs = withCost ? await batches.lineBatchCosts(tenantId, lines.map((l) => l.id)) : null;
  const linesByEntry = new Map();
  for (const l of lines) {
    const isDispatch = dispatchIds.includes(l.entryId);
    const foundHere = isDispatch ? found.get(`${l.entryId}:${l.itemId}`) : null;
    const missing = isDispatch ? stillMissing(l, foundHere) : null;
    // An issue: what has come back of each item so far, and what is still with the workers.
    const back = issueIds.includes(l.entryId) ? (returned.get(`${l.entryId}:${l.itemId}`) ?? { quantity: 0, damaged: 0, lost: 0, used: 0 }) : null;
    // A return: of what came back, how much was in good order, damaged or lost.
    const isReturn = returnIds.has(l.entryId);
    linesByEntry.set(l.entryId, [
      ...(linesByEntry.get(l.entryId) ?? []),
      {
        itemId: l.itemId,
        itemName: l.item?.itemName ?? null,
        unit: l.item?.unit ?? null,
        categoryName: l.item?.category?.categoryName ?? null,
        subCategoryName: l.item?.subCategory?.subCategoryName ?? null,
        direction: l.direction,
        quantity: Number(l.quantity),
        ...(isDispatch
          ? {
              receivedQuantity: l.receivedQuantity == null ? null : Number(l.receivedQuantity),
              shortQuantity: l.receivedQuantity == null ? 0 : roundQuantity(Number(l.quantity) - Number(l.receivedQuantity)),
              foundQuantity: foundHere?.quantity ?? 0,
              missingQuantity: missing.quantity,
              shortageNote: l.shortageNote,
            }
          : {}),
        ...(back
          ? {
              returnedQuantity: roundQuantity(back.quantity - back.damaged - back.lost - back.used),
              damagedQuantity: back.damaged,
              lostQuantity: back.lost,
              usedQuantity: back.used,
              withWorkers: roundQuantity(Number(l.quantity) - back.quantity),
            }
          : {}),
        ...(isReturn
          ? {
              returnedQuantity: roundQuantity(Number(l.quantity) - num(l.damagedQuantity) - num(l.lostQuantity) - num(l.usedQuantity)),
              damagedQuantity: num(l.damagedQuantity),
              lostQuantity: num(l.lostQuantity),
              usedQuantity: num(l.usedQuantity),
            }
          : {}),
        ...(withCost
          ? {
              unitPrice: Number(l.unitPrice),
              taxPercent: Number(l.taxPercent),
              amount: Number(l.amount),
              ...(isDispatch ? { receivedAmount: l.receivedAmount == null ? null : Number(l.receivedAmount), missingValue: missing.value } : {}),
              ...(l.scrapValue != null ? { scrapValue: Number(l.scrapValue) } : {}),
              batches: batches.linePieces(costs.get(l.id), typeOf.get(l.entryId)),
              ...(isDispatch ? { receivedBatches: batches.linePieces(costs.get(l.id), 'dispatch', { arrived: true }) } : {}),
            }
          : {}),
      },
    ]);
  }

  return headers.map((json) => {
    const entryLines = linesByEntry.get(json.id) ?? [];
    const result = { ...json, lines: entryLines };
    if (!withCost) {
      delete result.totalAmount;
      delete result.scrapValue;
    }
    if (json.entryType === 'dispatch') {
      result.missingQuantity = roundQuantity(entryLines.reduce((sum, l) => sum + l.missingQuantity, 0));
      result.shortLines = entryLines.filter((l) => l.shortQuantity > 0).length;
      if (withCost) result.missingValue = roundMoney(entryLines.reduce((sum, l) => sum + l.missingValue, 0));
    }
    if (json.entryType === 'issue') {
      result.withWorkers = roundQuantity(entryLines.reduce((sum, l) => sum + l.withWorkers, 0));
      // Open until everything issued is accounted for (returned, damaged or lost).
      result.issueStatus = result.withWorkers > 0 ? 'open' : 'closed';
    }
    // Issue and return move material within a site and carry no value.
    if (json.entryType === 'issue' || json.entryType === 'return') {
      delete result.totalAmount;
      for (const l of entryLines) {
        delete l.unitPrice;
        delete l.taxPercent;
        delete l.amount;
      }
    }
    return result;
  });
}

async function listEntries({ tenantId, auth, query }) {
  const { page, limit, offset } = parseListQuery(query, { sortableFields: ['entryDate'], defaultSort: 'entryDate:desc' });
  const and = [{ tenantId, status: 'active' }];
  const siteIds = siteFilter(auth, query.siteId);
  if (siteIds) and.push({ [Op.or]: [{ toSiteId: { [Op.in]: siteIds } }, { fromSiteId: { [Op.in]: siteIds } }] });
  const entryType = parseEnumFilter(query.entryType, CentringEntry.TYPES, 'Type');
  if (entryType) and.push({ entryType });
  const dispatchStatus = parseEnumFilter(query.dispatchStatus, CentringEntry.DISPATCH_STATUSES, 'Status');
  if (dispatchStatus) and.push({ entryType: 'dispatch', dispatchStatus });
  // Dispatches on their way to the user's sites (or to the site asked for).
  if (query.incoming === 'true') {
    and.push({ entryType: 'dispatch', dispatchStatus: 'in_transit' });
    if (siteIds) and.push({ toSiteId: { [Op.in]: siteIds } });
  }
  // Issues with material still with the workers.
  if (query.openIssues === 'true') {
    const t = sequelize.escape(tenantId);
    and.push({ entryType: 'issue' });
    and.push({
      id: {
        [Op.in]: sequelize.literal(`(
          SELECT i.id FROM centring_entries i JOIN centring_entry_lines il ON il.entry_id = i.id
           WHERE i.tenant_id = ${t} AND i.entry_type = 'issue' AND i.status = 'active'
           GROUP BY i.id
          HAVING SUM(il.quantity) > COALESCE((
            SELECT SUM(rl.quantity) FROM centring_entries r JOIN centring_entry_lines rl ON rl.entry_id = r.id
             WHERE r.tenant_id = ${t} AND r.entry_type = 'return' AND r.status = 'active' AND r.related_entry_id = i.id), 0))`),
      },
    });
  }
  const dateFrom = optionalDateFilter(query.dateFrom, 'From date');
  const dateTo = optionalDateFilter(query.dateTo, 'To date');
  if (dateFrom && dateTo && dateFrom > dateTo) throw AppError.badRequest('From date must be on or before To date');
  if (dateFrom) and.push({ entryDate: { [Op.gte]: dateFrom } });
  if (dateTo) and.push({ entryDate: { [Op.lte]: dateTo } });
  if (query.itemId) {
    const itemId = readId(query.itemId, 'Item');
    and.push({ id: { [Op.in]: sequelize.literal(`(SELECT entry_id FROM centring_entry_lines WHERE tenant_id = ${sequelize.escape(tenantId)} AND item_id = ${itemId})`) } });
  }
  const search = typeof query.search === 'string' ? query.search.trim() : '';
  if (search) {
    const pattern = { [Op.like]: containsPattern(search) };
    and.push({
      [Op.or]: [
        { entryNumber: pattern },
        { billNumber: pattern },
        { vehicleNumber: pattern },
        { driverName: pattern },
        { purpose: pattern },
        { issuedTo: pattern },
        { vehicleId: { [Op.in]: sequelize.literal(`(SELECT id FROM vehicles WHERE tenant_id = ${sequelize.escape(tenantId)} AND registration_number LIKE ${sequelize.escape(containsPattern(search))})`) } },
      ],
    });
  }

  const { rows, count } = await CentringEntry.findAndCountAll({ where: { [Op.and]: and }, order: [['entryDate', 'DESC'], ['id', 'DESC']], limit, offset });
  return buildListResponse(await decorate(tenantId, auth, rows), { page, limit, total: count });
}

async function getEntry({ tenantId, auth, id }) {
  const entry = await CentringEntry.findOne({ where: { tenantId, id } });
  if (!entry || entry.status !== 'active' || !canSeeEntry(auth, entry)) throw AppError.notFound('Centring entry not found');
  const [json] = await decorate(tenantId, auth, [entry]);
  if (entry.entryType === 'dispatch') {
    // The "Found" adjustments made for this dispatch, so its page can link to them.
    const foundEntries = await CentringEntry.findAll({ where: { tenantId, relatedEntryId: entry.id, status: 'active' }, attributes: ['id', 'entryNumber', 'entryDate'], order: [['id', 'ASC']] });
    json.foundEntries = foundEntries.map((f) => ({ id: f.id, entryNumber: f.entryNumber, entryDate: f.entryDate }));
  }
  if (entry.entryType === 'issue' || entry.entryType === 'return') {
    // An issue's returns; a return's scrap and loss.
    const linked = await CentringEntry.findAll({
      where: { tenantId, relatedEntryId: entry.id, status: 'active' },
      attributes: ['id', 'entryNumber', 'entryType', 'entryDate'],
      order: [['id', 'ASC']],
    });
    json.linkedEntries = linked.map((f) => ({ id: f.id, entryNumber: f.entryNumber, entryType: f.entryType, typeLabel: TYPE_LABEL[f.entryType], entryDate: f.entryDate }));
  }
  return json;
}

// ---------------------------------------------------------------------------------------------------------------------
// Deleting an entry undoes it, batch by batch. That is refused when a batch it brought somewhere has since been used
// there (any batch, at any site, would go below zero on some day), or when a later stock count at the site counted
// what it brought. A received dispatch whose missing material was found needs its "Found" adjustments deleted first.

async function deleteEntry({ tenantId, auth, actingUserId, id, confirmation }) {
  if (confirmation !== 'DELETE') throw AppError.badRequest('Type DELETE to confirm this action.');
  const found = await CentringEntry.findOne({ where: { tenantId, id } });
  if (!found || !canSeeEntry(auth, found)) throw AppError.notFound('Centring entry not found');

  await stockTransaction(async (transaction) => {
    const lines = await CentringEntryLine.findAll({ where: { tenantId, entryId: found.id }, transaction });
    const itemsById = await lockItems(tenantId, lines.map((l) => l.itemId), transaction);
    const entry = await CentringEntry.findOne({ where: { tenantId, id }, transaction, lock: Transaction.LOCK.UPDATE });
    if (entry.status !== 'active') throw AppError.conflict('This entry is already deleted');

    const isDispatch = entry.entryType === 'dispatch';
    if (isDispatch && entry.dispatchStatus === 'received') {
      const linked = await CentringEntry.findOne({ where: { tenantId, relatedEntryId: entry.id, status: 'active' }, transaction });
      if (linked) throw AppError.conflict(`${entry.entryNumber} can't be deleted: ${linked.entryNumber} marked some of its missing material found. Delete ${linked.entryNumber} first.`);
    }
    // An issue goes after its returns; a return after the scrap and loss it made.
    if (entry.entryType === 'issue' || entry.entryType === 'return') {
      const linked = await CentringEntry.findOne({ where: { tenantId, relatedEntryId: entry.id, status: 'active' }, order: [['id', 'DESC']], transaction });
      if (linked) {
        const what = entry.entryType === 'issue' ? 'a return against it' : `the ${{ scrap: 'scrap', consume: 'used material' }[linked.entryType] ?? 'loss'} it recorded`;
        throw AppError.conflict(`${entry.entryNumber} can't be deleted: ${linked.entryNumber} is ${what}. Delete ${linked.entryNumber} first.`);
      }
    }

    // What this entry added to its site's store: a dispatch only what arrived, and only once received; a return what
    // came back from the workers. Deleting it is refused if the store no longer has that much.
    const added = lines
      .map((l) => ({ itemId: l.itemId, quantity: isDispatch ? num(l.receivedQuantity) : l.direction === 'in' ? Number(l.quantity) : 0 }))
      .filter((l) => l.quantity > 0 && (!isDispatch || entry.dispatchStatus === 'received'));
    if (added.length) {
      const site = entry.toSiteId;
      const place = siteName(await siteNamesById(tenantId, [site]), site);
      const available = await storeAt(tenantId, site, added.map((l) => l.itemId), transaction);
      for (const line of added) {
        const item = itemsById.get(line.itemId);
        const have = available.get(line.itemId) ?? 0;
        if (line.quantity > have) {
          throw AppError.conflict(
            `${entry.entryNumber} can't be deleted: it brought ${formatQuantity(line.quantity, item.unit)} of ${item.itemName} to the store at ${place}, but only ${formatQuantity(have, item.unit)} is there now. Delete the later entries that used it first.`
          );
        }
      }
    }
    // A later stock count at this site counted what this entry brought, so it goes first. "Later" is by the time each
    // was recorded, as the database keeps it (to the second); within the same second, by the order they were saved in.
    if (added.length && entry.entryType !== 'return') {
      const site = entry.toSiteId;
      const place = siteName(await siteNamesById(tenantId, [site]), site);

      const [later] = await sequelize.query(
        `SELECT x.item_id AS itemId, e2.entry_number AS entryNumber
           FROM (${LEGS_SQL}) x
           JOIN centring_entries e2 ON e2.id = x.entry_id
           JOIN (SELECT ${isDispatch ? 'received_at' : 'created_at'} AS at FROM centring_entries WHERE id = :id) self
          WHERE x.site_id = :site AND x.item_id IN (:itemIds) AND x.entry_id <> :id
            AND (x.moved_at > self.at OR (x.moved_at = self.at AND x.entry_id > :id))
            AND e2.entry_type = 'adjustment' AND e2.reason = 'Stock count'
          ORDER BY x.moved_at ASC, x.entry_id ASC
          LIMIT 1`,
        { replacements: { tenantId, site, itemIds: added.map((l) => l.itemId), id: entry.id }, type: QueryTypes.SELECT, transaction }
      );
      if (later) {
        throw AppError.conflict(
          `${entry.entryNumber} can't be deleted: ${later.entryNumber}, a later stock count of ${itemsById.get(Number(later.itemId)).itemName} at ${place}, counted what ${entry.entryNumber} brought. Delete ${later.entryNumber} first.`
        );
      }
    }

    await entry.update({ status: 'archived', archivedAt: new Date(), archivedBy: actingUserId }, { transaction });
    // Without this entry, every batch it moved must still be there wherever and whenever a later entry took it.
    const short = await batches.firstShortfall(tenantId, await batches.batchIdsOfEntry(tenantId, entry.id, transaction), transaction);
    if (short) {
      const [names, taker] = await Promise.all([
        siteNamesById(tenantId, [short.siteId]),
        short.takenBy ? CentringEntry.findOne({ where: { tenantId, id: short.takenBy }, attributes: ['entryNumber'], transaction }) : null,
      ]);
      const item = itemsById.get(short.itemId);
      throw AppError.conflict(
        `${entry.entryNumber} can't be deleted: ${taker ? `${taker.entryNumber} later used` : 'a later entry used'} the ${item?.itemName ?? 'material'} it brought to ${siteName(names, short.siteId)}. Delete ${taker ? taker.entryNumber : 'that entry'} first.`
      );
    }
    await recordArchive({ tenantId, entityType: 'CentringEntry', entityId: entry.id, performedBy: actingUserId }, { transaction });
  });

  return { id: Number(id) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Reports: for each site the value it held at the start of the period, what was bought, received, dispatched, scrapped
// and lost in it, and the value it held at the end; scrap by site with its scrap value; material that went missing on
// the way; and purchases by supplier. The site figures come from the same saved amounts as the stock, so for every
// site: opening + purchased + received − dispatched − scrapped − used − lost = closing. Missing material and material still
// in transit belong to no site, so they are not in any site's figures.

async function getReports({ tenantId, auth, query }) {
  const siteIds = siteFilter(auth, query.siteId);
  const dateFrom = optionalDateFilter(query.dateFrom, 'From date');
  const dateTo = optionalDateFilter(query.dateTo, 'To date');
  if (dateFrom && dateTo && dateFrom > dateTo) throw AppError.badRequest('From date must be on or before To date');
  const period = (column) => [dateFrom ? ` AND ${column} >= :dateFrom` : '', dateTo ? ` AND ${column} <= :dateTo` : ''].join('');
  const sites = (column) => (siteIds ? ` AND ${column} IN (:siteIds)` : '');
  const replacements = { tenantId, dateFrom, dateTo, siteIds };
  const run = (sql) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });

  const [moves, scraps, purchases, closing, opening, missing] = await Promise.all([
    run(`SELECT x.site_id AS siteId,
                CASE WHEN e.entry_type = 'purchase' THEN 'purchased'
                     WHEN e.entry_type = 'dispatch' AND x.leg = 0 THEN 'received'
                     WHEN e.entry_type = 'dispatch' THEN 'dispatched'
                     WHEN e.entry_type = 'scrap' THEN 'scrapped'
                     WHEN e.entry_type = 'consume' THEN 'consumed'
                     WHEN e.entry_type = 'adjustment' AND e.reason = 'Found' THEN 'received'
                     WHEN x.quantity < 0 THEN 'loss' ELSE 'found' END AS kind,
                SUM(ABS(x.value)) AS amount
           FROM (${LEGS_SQL}) x JOIN centring_entries e ON e.id = x.entry_id
          WHERE 1 = 1${period('x.move_date')}${sites('x.site_id')}
          GROUP BY x.site_id, kind`),
    run(`SELECT e.to_site_id AS siteId, COUNT(*) AS entries, SUM(e.total_amount) AS cost, SUM(COALESCE(e.scrap_value, 0)) AS scrapValue
           FROM centring_entries e
          WHERE e.tenant_id = :tenantId AND e.status = 'active' AND e.entry_type = 'scrap'${period('e.entry_date')}${sites('e.to_site_id')}
          GROUP BY e.to_site_id`),
    run(`SELECT e.supplier_id AS supplierId, COUNT(*) AS bills, SUM(e.total_amount) AS amount
           FROM centring_entries e
          WHERE e.tenant_id = :tenantId AND e.status = 'active' AND e.entry_type = 'purchase'${period('e.entry_date')}${sites('e.to_site_id')}
          GROUP BY e.supplier_id`),
    stockRows(tenantId, { siteIds, dateTo }),
    dateFrom ? stockRows(tenantId, { siteIds, before: dateFrom }) : [],
    missingRows(tenantId, auth, { siteIds, open: false, dateFrom, dateTo }),
  ]);
  const issueReturn = await issueReturnRows(tenantId, { siteIds, dateFrom, dateTo });

  const rows = new Map();
  const row = (id) => {
    const key = Number(id);
    if (!rows.has(key)) {
      rows.set(key, { siteId: key, openingValue: 0, purchased: 0, received: 0, dispatched: 0, scrapped: 0, consumed: 0, loss: 0, found: 0, closingValue: 0 });
    }
    return rows.get(key);
  };
  for (const m of moves) row(m.siteId)[m.kind] += num(m.amount);
  for (const s of opening) if (s.quantity !== 0 || s.value !== 0) row(s.siteId).openingValue += s.value;
  for (const s of closing) if (s.quantity !== 0 || s.value !== 0) row(s.siteId).closingValue += s.value;

  const names = await siteNamesById(tenantId, [...rows.keys(), ...scraps.map((s) => s.siteId)]);
  const siteRows = [...rows.values()]
    .map((r) => {
      const done = { ...r, netLoss: r.loss - r.found };
      delete done.loss;
      delete done.found;
      for (const key of Object.keys(done)) if (key !== 'siteId') done[key] = roundMoney(done[key]);
      return { ...done, siteName: siteName(names, r.siteId) };
    })
    .sort((a, b) => a.siteName.localeCompare(b.siteName));

  const scrapRows = scraps
    .map((s) => {
      const cost = roundMoney(num(s.cost));
      const scrapValue = roundMoney(num(s.scrapValue));
      return { siteId: Number(s.siteId), siteName: siteName(names, s.siteId), entries: Number(s.entries), cost, scrapValue, loss: roundMoney(cost - scrapValue) };
    })
    .sort((a, b) => a.siteName.localeCompare(b.siteName));

  const supplierNames = new Map(
    (await CentringSupplier.findAll({ where: { tenantId, id: purchases.map((p) => p.supplierId) }, attributes: ['id', 'supplierName'] })).map((s) => [s.id, s.supplierName])
  );

  const totals = { openingValue: 0, purchased: 0, received: 0, dispatched: 0, scrapped: 0, consumed: 0, netLoss: 0, closingValue: 0 };
  for (const r of siteRows) for (const key of Object.keys(totals)) totals[key] = roundMoney(totals[key] + r[key]);
  const scrapTotals = { cost: 0, scrapValue: 0, loss: 0 };
  for (const r of scrapRows) for (const key of Object.keys(scrapTotals)) scrapTotals[key] = roundMoney(scrapTotals[key] + r[key]);
  // Missing in the period: everything that did not arrive on dispatches received in it, at its value when sent.
  const missingTotals = {
    lines: missing.rows.length,
    shortValue: roundMoney(missing.rows.reduce((sum, r) => sum + (r.shortValue ?? 0), 0)),
    stillMissingValue: roundMoney(missing.rows.reduce((sum, r) => sum + r.missingValue, 0)),
  };

  return {
    sites: siteRows,
    scrap: scrapRows,
    missing: missing.rows,
    issueReturn,
    suppliers: purchases
      .map((p) => ({ supplierId: p.supplierId, supplierName: supplierNames.get(p.supplierId) ?? '—', bills: Number(p.bills), amount: roundMoney(num(p.amount)) }))
      .sort((a, b) => b.amount - a.amount),
    totals,
    scrapTotals,
    missingTotals,
  };
}

// Issue and return, site by site and item by item, in quantities: what was bought, issued to the workers and returned
// (in good order, damaged, lost) in the period, and — now — what is with the workers, in the store and at the site.
// Items with no issue, return or material with the workers are left out.
async function issueReturnRows(tenantId, { siteIds, dateFrom, dateTo }) {
  if (siteIds && siteIds.length === 0) return [];
  const period = [dateFrom ? ' AND e.entry_date >= :dateFrom' : '', dateTo ? ' AND e.entry_date <= :dateTo' : ''].join('');
  const [moved, work, held] = await Promise.all([
    sequelize.query(
      `SELECT e.to_site_id AS siteId, l.item_id AS itemId,
              SUM(CASE WHEN e.entry_type = 'purchase' THEN l.quantity ELSE 0 END) AS purchased,
              SUM(CASE WHEN e.entry_type = 'issue' THEN l.quantity ELSE 0 END) AS issued,
              SUM(CASE WHEN e.entry_type = 'return' THEN l.quantity - COALESCE(l.damaged_quantity, 0) - COALESCE(l.lost_quantity, 0) - COALESCE(l.used_quantity, 0) ELSE 0 END) AS returned,
              SUM(CASE WHEN e.entry_type = 'return' THEN COALESCE(l.used_quantity, 0) ELSE 0 END) AS used,
              SUM(CASE WHEN e.entry_type = 'return' THEN COALESCE(l.damaged_quantity, 0) ELSE 0 END) AS damaged,
              SUM(CASE WHEN e.entry_type = 'return' THEN COALESCE(l.lost_quantity, 0) ELSE 0 END) AS lost
         FROM centring_entries e JOIN centring_entry_lines l ON l.entry_id = e.id
        WHERE e.tenant_id = :tenantId AND e.status = 'active' AND e.entry_type IN ('purchase', 'issue', 'return')${period}
              ${siteIds ? 'AND e.to_site_id IN (:siteIds)' : ''}
        GROUP BY e.to_site_id, l.item_id`,
      { replacements: { tenantId, siteIds, dateFrom, dateTo }, type: QueryTypes.SELECT }
    ),
    workRows(tenantId, { siteIds }),
    stockRows(tenantId, { siteIds }),
  ]);

  const rows = new Map();
  const row = (siteId, itemId) => {
    const key = `${siteId}:${itemId}`;
    if (!rows.has(key)) rows.set(key, { siteId: Number(siteId), itemId: Number(itemId), purchased: 0, issued: 0, returned: 0, used: 0, damaged: 0, lost: 0, withWorkers: 0, atSite: 0 });
    return rows.get(key);
  };
  for (const m of moved) Object.assign(row(m.siteId, m.itemId), { purchased: num(m.purchased), issued: num(m.issued), returned: num(m.returned), used: num(m.used), damaged: num(m.damaged), lost: num(m.lost) });
  for (const w of work) row(w.siteId, w.itemId).withWorkers = w.quantity;
  const heldAt = new Map(held.map((h) => [`${h.siteId}:${h.itemId}`, h.quantity]));
  const kept = [...rows.values()].filter((r) => r.issued > 0 || r.returned + r.used + r.damaged + r.lost > 0 || r.withWorkers > 0);
  if (kept.length === 0) return [];

  const [names, items] = await Promise.all([
    siteNamesById(tenantId, kept.map((r) => r.siteId)),
    CentringItem.findAll({ where: { tenantId, id: [...new Set(kept.map((r) => r.itemId))] }, attributes: ['id', 'itemName', 'unit'] }),
  ]);
  const itemById = new Map(items.map((i) => [i.id, i]));
  return kept
    .map((r) => {
      const atSite = heldAt.get(`${r.siteId}:${r.itemId}`) ?? 0;
      const done = { ...r, atSite, inStore: roundQuantity(atSite - r.withWorkers) };
      for (const key of ['purchased', 'issued', 'returned', 'used', 'damaged', 'lost', 'withWorkers']) done[key] = roundQuantity(done[key]);
      return { ...done, id: `${r.siteId}-${r.itemId}`, siteName: siteName(names, r.siteId), itemName: itemById.get(r.itemId)?.itemName ?? null, unit: itemById.get(r.itemId)?.unit ?? null };
    })
    .sort((a, b) => a.siteName.localeCompare(b.siteName) || String(a.itemName).localeCompare(String(b.itemName)));
}

// ---------------------------------------------------------------------------------------------------------------------
// Transaction history: every item an entry moved, one row per item per site, newest first — like Inventory's ledger.
// A dispatch is two rows: out of the site it left on the dispatch date, and into the site it reached on the day it was
// received (with only what arrived). A dispatch still in transit has only its first row.

const TRANSACTION_SQL = `
  SELECT x.entry_id AS entryId, x.leg, x.site_id AS siteId, x.other_site_id AS otherSiteId, x.line_id AS lineId,
         x.item_id AS itemId, x.quantity, x.value AS amount, x.move_date AS entryDate, x.moved_at AS createdAt,
         e.entry_number AS entryNumber, e.entry_type AS entryType, e.dispatch_status AS dispatchStatus,
         e.supplier_id AS supplierId, e.bill_number AS billNumber, e.reason AS reason, e.related_entry_id AS relatedEntryId,
         e.vehicle_id AS vehicleId, e.vehicle_number AS vehicleNumber, e.driver_name AS driverName,
         CASE WHEN e.entry_type = 'dispatch' AND x.leg = 0 THEN e.received_by ELSE e.created_by END AS createdBy,
         l.quantity AS sentQuantity, l.scrap_value AS scrapValue, e.purpose AS purpose, e.issued_to AS issuedTo,
         l.damaged_quantity AS damagedQuantity, l.lost_quantity AS lostQuantity, l.used_quantity AS usedQuantity
    FROM (${LEGS_SQL} UNION ALL ${WORK_SQL}) x
    JOIN centring_entries e ON e.id = x.entry_id
    JOIN centring_entry_lines l ON l.id = x.line_id
   WHERE x.quantity <> 0`;

async function getTransactions({ tenantId, auth, query }) {
  const { page, limit, offset } = parseListQuery(query, { sortableFields: ['entryDate'], defaultSort: 'entryDate:desc' });
  const withCost = seesCost(auth);
  const siteIds = siteFilter(auth, query.siteId);
  const itemId = query.itemId ? readId(query.itemId, 'Item') : null;
  const entryType = parseEnumFilter(query.entryType, CentringEntry.TYPES, 'Type');
  const dateFrom = optionalDateFilter(query.dateFrom, 'From date');
  const dateTo = optionalDateFilter(query.dateTo, 'To date');
  if (dateFrom && dateTo && dateFrom > dateTo) throw AppError.badRequest('From date must be on or before To date');
  if (siteIds && siteIds.length === 0) return buildListResponse([], { page, limit, total: 0 });

  const where = [
    siteIds ? ' AND t.siteId IN (:siteIds)' : '',
    itemId ? ' AND t.itemId = :itemId' : '',
    entryType ? ' AND t.entryType = :entryType' : '',
    dateFrom ? ' AND t.entryDate >= :dateFrom' : '',
    dateTo ? ' AND t.entryDate <= :dateTo' : '',
  ].join('');
  const replacements = { tenantId, siteIds, itemId, entryType, dateFrom, dateTo, limit, offset };
  const [[{ total }], rows] = await Promise.all([
    sequelize.query(`SELECT COUNT(*) AS total FROM (${TRANSACTION_SQL}) t WHERE 1 = 1${where}`, { replacements, type: QueryTypes.SELECT }),
    sequelize.query(
      `SELECT t.* FROM (${TRANSACTION_SQL}) t WHERE 1 = 1${where}
        ORDER BY t.entryDate DESC, t.createdAt DESC, t.entryId DESC, t.leg ASC, t.lineId ASC
        LIMIT :limit OFFSET :offset`,
      { replacements, type: QueryTypes.SELECT }
    ),
  ]);
  if (rows.length === 0) return buildListResponse([], { page, limit, total: Number(total) });

  const [names, items, users, suppliers, vehicles, related] = await Promise.all([
    siteNamesById(tenantId, rows.flatMap((r) => [r.siteId, r.otherSiteId].filter(Boolean))),
    CentringItem.findAll({ where: { tenantId, id: [...new Set(rows.map((r) => r.itemId))] }, attributes: ['id', 'itemName', 'unit'] }),
    User.findAll({ where: { tenantId, id: [...new Set(rows.map((r) => r.createdBy).filter(Boolean))] }, attributes: ['id', 'name'] }),
    CentringSupplier.findAll({ where: { tenantId, id: [...new Set(rows.map((r) => r.supplierId).filter(Boolean))] }, attributes: ['id', 'supplierName'] }),
    Vehicle.findAll({ where: { tenantId, id: [...new Set(rows.map((r) => r.vehicleId).filter(Boolean))] }, attributes: ['id', 'registrationNumber'] }),
    CentringEntry.findAll({ where: { tenantId, id: [...new Set(rows.map((r) => r.relatedEntryId).filter(Boolean))] }, attributes: ['id', 'entryNumber'] }),
  ]);
  const itemById = new Map(items.map((i) => [i.id, i]));
  const userNames = new Map(users.map((u) => [u.id, u.name]));
  const supplierNames = new Map(suppliers.map((s) => [s.id, s.supplierName]));
  const vehicleNumbers = new Map(vehicles.map((v) => [v.id, v.registrationNumber]));
  const relatedNumbers = new Map(related.map((r) => [r.id, r.entryNumber]));
  const costs = withCost ? await batches.lineBatchCosts(tenantId, rows.map((r) => r.lineId)) : null;

  const data = rows.map((r) => {
    const quantity = roundQuantity(Number(r.quantity));
    const amount = roundMoney(Number(r.amount));
    const item = itemById.get(Number(r.itemId));
    const arrived = r.entryType === 'dispatch' && Number(r.leg) === 0;
    // Issue and return move material between the store and the workers: a quantity, but no value.
    const work = r.entryType === 'issue' || r.entryType === 'return';
    return {
      id: `${r.entryId}-${r.lineId}-${r.leg}`,
      entryId: Number(r.entryId),
      entryNumber: r.entryNumber,
      entryType: r.entryType,
      // For a dispatch: "out" at the site it left, "in" at the site it reached.
      leg: r.entryType === 'dispatch' ? (arrived ? 'in' : 'out') : null,
      dispatchStatus: r.dispatchStatus,
      entryDate: r.entryDate,
      createdAt: r.createdAt,
      siteId: Number(r.siteId),
      siteName: siteName(names, r.siteId),
      // For a dispatch, the other end: where it went (row at the site it left) or came from (row at the site it reached).
      otherSiteName: r.otherSiteId ? siteName(names, r.otherSiteId) : null,
      itemId: Number(r.itemId),
      itemName: item?.itemName ?? null,
      unit: item?.unit ?? null,
      quantity,
      // On the row where a dispatch arrived: how much of what was sent did not.
      shortQuantity: arrived ? roundQuantity(Number(r.sentQuantity) - quantity) : 0,
      supplierName: r.supplierId ? (supplierNames.get(Number(r.supplierId)) ?? null) : null,
      billNumber: r.billNumber,
      reason: r.reason,
      relatedEntryNumber: r.relatedEntryId ? (relatedNumbers.get(Number(r.relatedEntryId)) ?? null) : null,
      vehicleLabel: r.vehicleId ? (vehicleNumbers.get(Number(r.vehicleId)) ?? null) : r.vehicleNumber,
      driverName: r.driverName,
      purpose: r.purpose,
      issuedTo: r.issuedTo,
      damagedQuantity: r.entryType === 'return' ? roundQuantity(num(r.damagedQuantity)) : 0,
      lostQuantity: r.entryType === 'return' ? roundQuantity(num(r.lostQuantity)) : 0,
      usedQuantity: r.entryType === 'return' ? roundQuantity(num(r.usedQuantity)) : 0,
      createdByName: userNames.get(Number(r.createdBy)) ?? null,
      // What the material is worth: the purchase price incl. tax, or the average rate it moved at.
      ...(withCost
        ? {
            rate: work ? null : quantity ? roundUnitCost(Math.abs(amount) / Math.abs(quantity)) : 0,
            amount: work ? null : amount,
            ...(r.entryType === 'scrap' ? { scrapValue: roundMoney(num(r.scrapValue)) } : {}),
            // Which purchase batches this row moved, each at its own cost incl. GST.
            batches: batches.linePieces(costs.get(Number(r.lineId)), r.entryType, { arrived }),
          }
        : {}),
    };
  });
  return buildListResponse(data, { page, limit, total: Number(total) });
}

module.exports = {
  getSites,
  getStock,
  getTransactions,
  getMissing,
  createEntry,
  returnIssue,
  receiveDispatch,
  cancelDispatch,
  markFound,
  listEntries,
  getEntry,
  deleteEntry,
  getReports,
  ADJUSTMENT_REASONS: CentringEntry.ADJUSTMENT_REASONS,
};
