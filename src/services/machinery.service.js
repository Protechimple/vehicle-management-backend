const { Op } = require('sequelize');

const { sequelize, Machinery, AuditLog } = require('../models');
const AppError = require('../utils/AppError');
const { requireText, optionalText, requireNumber } = require('../utils/validation');
const { assertMeterNotDecreasing } = require('../utils/meter');
const { parseListQuery, parseEnumFilter, containsPattern } = require('../utils/queryOptions');
const { buildListResponse } = require('../utils/listResponse');
const { createTenantScopedRepository } = require('./tenantScopedRepository');
const { nextSequentialCode } = require('./codeGenerator');
const { archiveEntity, restoreEntity } = require('./archive.service');
const { recordCreate, recordUpdate } = require('./audit.service');
const { assetCostSummary } = require('./assetCost.service');
const {
  scopeToSite,
  assertSiteAllowed,
  assertSiteChangeAllowed,
  ownSiteFor,
  siteFilterIds,
  siteCondition,
} = require('./siteAccess');
const { assertSiteAssignable } = require('./site.service');
const { recordSiteAssignment } = require('./siteAssignment.service');
const { assertNoDriverOnAsset, moveDriverWithAsset } = require('./driverAssetSync');
const {
  assertChassisNumberAvailable,
  assertRcplAvailable,
  isRcplAvailable,
  isRcplCollision,
  RCPL_TAKEN_MESSAGE,
} = require('./assetIdentifier.service');
const {
  saveComplianceDocuments,
  readComplianceInput,
  isDocEntered,
  DOC_TYPE_PAYLOAD_KEYS,
} = require('./complianceDocument.service');
const { createDocumentsForNewAsset } = require('./assetDocument.service');
const storage = require('./storage.service');
const { coverPhotoIdsFor } = require('./assetPhoto.service');
const { isFeatureEnabled } = require('../config/features');

// Compliance details sent with a vehicle or machine are ignored while Compliance is switched off for the organization.
function complianceOf(payload, auth) {
  return isFeatureEnabled(auth?.disabledFeatures, 'compliance') ? payload.compliance : undefined;
}

const repo = createTenantScopedRepository(Machinery);

const SORTABLE_FIELDS = ['createdAt', 'currentHours', 'assetId', 'name', 'rcpl'];
const DEFAULT_SORT = 'createdAt:desc';

const ASSET_ID_GENERATION_ATTEMPTS = 5;

function toPublic(machine) {
  return machine.toPublicJSON();
}

const ASSET_ID_PREFIX = 'MCH-';

async function generateAssetId(tenantId, { transaction } = {}) {
  return nextSequentialCode(Machinery, 'assetId', ASSET_ID_PREFIX, { tenantId, transaction });
}

function isAssetIdCollision(error) {
  return (
    error.name === 'SequelizeUniqueConstraintError' &&
    Object.keys(error.fields ?? {}).some((indexName) => indexName.includes('asset_id'))
  );
}

function parseComplianceField(raw) {
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      throw AppError.badRequest('Compliance data is not valid JSON');
    }
  }
  return {};
}

function readMachineryInput(payload, { partial = false } = {}) {
  const input = {};

  if (!partial || payload.name !== undefined) {
    input.name = optionalText(payload.name, 'Machinery name', { max: 150 });
  }
  if (!partial || payload.rcpl !== undefined) {
    input.rcpl = Machinery.normalizeRcpl(requireText(payload.rcpl, 'RCPL', { max: 32 }));
  }
  if (!partial || payload.type !== undefined) {
    input.type = requireText(payload.type, 'Type', { max: 100 });
  }
  if (!partial || payload.fuelType !== undefined) {
    const fuelType = requireText(payload.fuelType, 'Fuel type', { max: 50 });
    if (!Machinery.FUEL_TYPES.includes(fuelType)) {
      throw AppError.badRequest(`Fuel type must be one of: ${Machinery.FUEL_TYPES.join(', ')}`);
    }
    input.fuelType = fuelType;
  }
  if (!partial || payload.modelNumber !== undefined) {
    input.modelNumber = optionalText(payload.modelNumber, 'Model number', { max: 100 });
  }
  if (!partial || payload.serialNumber !== undefined) {
    input.serialNumber = optionalText(payload.serialNumber, 'Serial number', { max: 100 });
  }
  if (!partial || payload.year !== undefined) {
    input.year =
      payload.year === undefined || payload.year === null || payload.year === ''
        ? null
        : requireNumber(payload.year, 'Year', { min: 1900, max: 2100 });
  }
  if (!partial || payload.currentHours !== undefined) {
    input.currentHours = requireNumber(payload.currentHours, 'Current hours', { min: 0 });
  }
  if (!partial || payload.serviceIntervalHours !== undefined) {
    input.serviceIntervalHours = requireNumber(
      payload.serviceIntervalHours,
      'Service interval (hours)',
      { min: 1 }
    );
  }

  return input;
}

function readCurrentSiteIdInput(payload, { partial = false } = {}) {
  if (payload.currentSiteId === undefined) {
    return partial ? {} : { currentSiteId: null };
  }
  if (payload.currentSiteId === null || payload.currentSiteId === '') {
    return { currentSiteId: null };
  }
  return { currentSiteId: requireNumber(payload.currentSiteId, 'Site', { min: 1 }) };
}

async function listMachinery({ tenantId, auth, query }) {
  const { page, limit, offset, order } = parseListQuery(query, {
    sortableFields: SORTABLE_FIELDS,
    defaultSort: DEFAULT_SORT,
  });

  const status = parseEnumFilter(query.status, Machinery.STATUSES, 'Status') ?? 'active';
  const where = scopeToSite({ status }, auth);
  if (query.fuelType) where.fuelType = query.fuelType;
  if (query.siteId) where.currentSiteId = siteCondition(siteFilterIds(auth, query.siteId));

  const search = typeof query.search === 'string' ? query.search.trim() : '';
  if (search) {
    where[Op.or] = [
      { rcpl: { [Op.like]: containsPattern(search) } },
      { assetId: { [Op.like]: containsPattern(search) } },
      { name: { [Op.like]: containsPattern(search) } },
      { modelNumber: { [Op.like]: containsPattern(search) } },
      { serialNumber: { [Op.like]: containsPattern(search) } },
    ];
  }

  const { rows, count } = await repo.findAndCountAll(tenantId, { where, order, limit, offset });
  const coverPhotoIds = await coverPhotoIdsFor(tenantId, 'MACHINERY', rows.map((machine) => machine.assetId));

  return buildListResponse(
    rows.map((machine) => ({ ...toPublic(machine), coverPhotoId: coverPhotoIds.get(machine.assetId) ?? null })),
    { page, limit, total: count }
  );
}

async function getMachine({ tenantId, auth, id }) {
  const machine = await repo.findByPk(tenantId, id);
  if (!machine) throw AppError.notFound('Machinery not found');
  assertSiteAllowed(auth, machine.currentSiteId, 'Machinery not found');
  const coverPhotoIds = await coverPhotoIdsFor(tenantId, 'MACHINERY', [machine.assetId]);
  return { ...toPublic(machine), coverPhotoId: coverPhotoIds.get(machine.assetId) ?? null };
}

// Checks one machine's create payload and collects every problem instead of stopping at the first, so a bulk
// import can show them all per row. Uniqueness and site checks that need the database are left to the caller.
function validateMachineryCandidate(payload, auth) {
  const errors = [];
  const attempt = (field, read) => {
    try {
      return read();
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      errors.push({ field, message: error.message });
      return undefined;
    }
  };

  const baseInput = {};
  const requiredFields = ['rcpl', 'type', 'fuelType', 'currentHours', 'serviceIntervalHours'];
  for (const field of [...requiredFields, 'name', 'modelNumber', 'serialNumber', 'year']) {
    // The partial reader skips an absent field, so a required one is passed as blank to be reported.
    const value = payload[field] ?? (requiredFields.includes(field) ? '' : undefined);
    const read = attempt(field, () => readMachineryInput({ [field]: value }, { partial: true }));
    if (read) Object.assign(baseInput, read);
  }

  const siteInput = attempt('currentSiteId', () => {
    const input = readCurrentSiteIdInput(payload);
    const ownSiteId = ownSiteFor(auth, input.currentSiteId);
    if (ownSiteId !== null) input.currentSiteId = ownSiteId;
    return input;
  });

  const compliance = {};
  for (const [docType, key] of Object.entries(DOC_TYPE_PAYLOAD_KEYS)) {
    const raw = complianceOf(payload, auth)?.[key];
    if (!isDocEntered(docType, raw)) continue;
    if (attempt(`compliance.${key}`, () => readComplianceInput(docType, raw))) compliance[key] = raw;
  }

  return { input: { ...baseInput, ...siteInput }, compliance, errors };
}

// Saves a validated machine with its audit entry, site assignment, compliance and documents. Runs inside the caller's transaction.
async function insertMachine({ tenantId, actingUserId, input, compliance, files, savedKeys = [], transaction }) {
  let created;

  for (let attempt = 1; attempt <= ASSET_ID_GENERATION_ATTEMPTS; attempt += 1) {
    const assetId = await generateAssetId(tenantId, { transaction });
    try {
      created = await repo.create(
        tenantId,
        {
          ...input,
          assetId,
          nextServiceHours: input.currentHours + input.serviceIntervalHours,
          createdBy: actingUserId,
          updatedBy: actingUserId,
        },
        { transaction }
      );
      break;
    } catch (error) {
      const isLastAttempt = attempt === ASSET_ID_GENERATION_ATTEMPTS;
      if (!isAssetIdCollision(error) || isLastAttempt) throw error;
    }
  }

  await recordCreate(
    { tenantId, entityType: 'Machinery', entityId: created.id, performedBy: actingUserId, after: created },
    { transaction }
  );

  await recordSiteAssignment({
    tenantId,
    assetType: 'MACHINERY',
    assetId: created.assetId,
    previousSiteId: null,
    nextSiteId: created.currentSiteId,
    actingUserId,
    transaction,
  });

  await saveComplianceDocuments({
    tenantId,
    assetType: 'MACHINERY',
    assetId: created.assetId,
    actingUserId,
    compliance,
    transaction,
  });

  await createDocumentsForNewAsset({
    tenantId,
    assetType: 'MACHINERY',
    assetId: created.assetId,
    actingUserId,
    files,
    savedKeys,
    transaction,
  });

  return created;
}

async function createMachine({ tenantId, auth, actingUserId, payload, files }) {
  const input = readMachineryInput(payload);
  const siteInput = readCurrentSiteIdInput(payload);
  const ownSiteId = ownSiteFor(auth, siteInput.currentSiteId);
  if (ownSiteId !== null) siteInput.currentSiteId = ownSiteId;
  await assertRcplAvailable({ tenantId, value: input.rcpl });
  await assertChassisNumberAvailable({ value: input.serialNumber });
  if (siteInput.currentSiteId != null) {
    await assertSiteAssignable(tenantId, siteInput.currentSiteId);
  }
  const compliance = parseComplianceField(complianceOf(payload, auth));

  const savedKeys = [];

  try {
    const machine = await sequelize.transaction((transaction) =>
      insertMachine({
        tenantId,
        actingUserId,
        input: { ...input, ...siteInput },
        compliance,
        files,
        savedKeys,
        transaction,
      })
    );

    return toPublic(machine);
  } catch (error) {
    await Promise.all(savedKeys.map((key) => storage.deleteFile(key).catch(() => {})));
    if (isRcplCollision(error)) throw AppError.conflict(RCPL_TAKEN_MESSAGE);
    throw error;
  }
}

async function checkRcplAvailability({ tenantId, query }) {
  const value = typeof query.rcpl === 'string' ? query.rcpl.trim() : '';
  if (!value) throw AppError.badRequest('RCPL is required');
  const excludeMachineId = query.excludeId ? requireNumber(query.excludeId, 'Machine', { min: 1 }) : undefined;
  return { rcpl: Machinery.normalizeRcpl(value), available: await isRcplAvailable({ tenantId, value, excludeMachineId }) };
}

async function updateMachine({ tenantId, auth, actingUserId, id, payload }) {
  const machine = await repo.findByPk(tenantId, id);
  if (!machine) throw AppError.notFound('Machinery not found');
  assertSiteAllowed(auth, machine.currentSiteId, 'Machinery not found');

  const input = readMachineryInput(payload, { partial: true });
  if (input.rcpl && input.rcpl !== machine.rcpl) {
    await assertRcplAvailable({ tenantId, value: input.rcpl, excludeMachineId: machine.id });
  }
  if (input.serialNumber && input.serialNumber !== machine.serialNumber) {
    await assertChassisNumberAvailable({ value: input.serialNumber, excludeMachineId: id });
  }
  const siteInput = readCurrentSiteIdInput(payload, { partial: true });
  assertSiteChangeAllowed(auth, machine.currentSiteId, siteInput);
  // Only a new site must be assignable: an asset may stay at a site that was archived after it arrived.
  if (siteInput.currentSiteId != null && siteInput.currentSiteId !== machine.currentSiteId) {
    await assertSiteAssignable(tenantId, siteInput.currentSiteId);
  }
  const compliance = parseComplianceField(complianceOf(payload, auth));

  const updated = await sequelize.transaction(async (transaction) => {
    // Re-read under a row lock so simultaneous saves see each other's site and meter changes.
    const current = await repo.findByPk(tenantId, machine.id, { transaction, lock: transaction.LOCK.UPDATE });
    const before = current.toJSON();
    const previousSiteId = current.currentSiteId;
    const nextSiteId = 'currentSiteId' in siteInput ? siteInput.currentSiteId : previousSiteId;

    const nextCurrentHours =
      input.currentHours !== undefined
        ? assertMeterNotDecreasing(current.currentHours, input.currentHours, 'Hours')
        : Number(current.currentHours);
    const nextIntervalHours =
      input.serviceIntervalHours !== undefined
        ? input.serviceIntervalHours
        : Number(current.serviceIntervalHours);
    const nextServiceHours =
      nextIntervalHours !== Number(current.serviceIntervalHours)
        ? nextCurrentHours + nextIntervalHours
        : Number(current.nextServiceHours);

    await current.update(
      {
        ...input,
        ...siteInput,
        currentHours: nextCurrentHours,
        serviceIntervalHours: nextIntervalHours,
        nextServiceHours,
        updatedBy: actingUserId,
      },
      { transaction }
    );

    await recordUpdate(
      { tenantId, entityType: 'Machinery', entityId: current.id, performedBy: actingUserId, before, after: current },
      { transaction }
    );

    await recordSiteAssignment({
      tenantId,
      assetType: 'MACHINERY',
      assetId: current.assetId,
      previousSiteId,
      nextSiteId,
      actingUserId,
      transaction,
    });

    // A driver on this machine moves to its new site with it.
    if (previousSiteId !== nextSiteId) {
      await moveDriverWithAsset({ tenantId, assetType: 'MACHINERY', assetId: current.assetId, siteId: nextSiteId, actingUserId, transaction });
    }

    await saveComplianceDocuments({
      tenantId,
      assetType: 'MACHINERY',
      assetId: current.assetId,
      actingUserId,
      compliance,
      transaction,
    });

    return current;
  }).catch((error) => {
    throw isRcplCollision(error) ? AppError.conflict(RCPL_TAKEN_MESSAGE) : error;
  });

  return toPublic(updated);
}

async function deleteMachine({ tenantId, auth, actingUserId, id, confirmation }) {
  const archived = await archiveEntity({
    model: Machinery,
    entityType: 'Machinery',
    dependencyCheck: async (record, { transaction }) => {
      assertSiteAllowed(auth, record.currentSiteId, 'Machinery not found');
      await assertNoDriverOnAsset({ tenantId, assetType: 'MACHINERY', assetId: record.assetId, transaction });
    },
    tenantId,
    id,
    confirmation,
    performedBy: actingUserId,
  });

  return toPublic(archived);
}

async function restoreMachine({ tenantId, auth, actingUserId, id }) {
  const restored = await restoreEntity({
    model: Machinery,
    entityType: 'Machinery',
    dependencyCheck: (record) => assertSiteAllowed(auth, record.currentSiteId, 'Machinery not found'),
    tenantId,
    id,
    performedBy: actingUserId,
  });

  return toPublic(restored);
}

async function getMachineHistory({ tenantId, auth, id }) {
  const machine = await repo.findByPk(tenantId, id);
  if (!machine) throw AppError.notFound('Machinery not found');
  assertSiteAllowed(auth, machine.currentSiteId, 'Machinery not found');

  const entries = await AuditLog.findAll({
    where: { tenantId, entityType: 'Machinery', entityId: String(id) },
    order: [['createdAt', 'DESC']],
  });

  return entries.map((entry) => ({
    id: entry.id,
    action: entry.action,
    before: entry.before,
    after: entry.after,
    performedBy: entry.performedBy,
    createdAt: entry.createdAt,
  }));
}

async function getMachineCosts({ tenantId, auth, id }) {
  const machine = await repo.findByPk(tenantId, id);
  if (!machine) throw AppError.notFound('Machinery not found');
  assertSiteAllowed(auth, machine.currentSiteId, 'Machinery not found');
  return assetCostSummary({ tenantId, assetType: 'MACHINERY', assetId: machine.assetId });
}

module.exports = {
  listMachinery,
  getMachine,
  createMachine,
  updateMachine,
  deleteMachine,
  restoreMachine,
  getMachineHistory,
  getMachineCosts,
  checkRcplAvailability,
  validateMachineryCandidate,
  insertMachine,
};
