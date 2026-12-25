const {
  FEATURES,
  FEATURE_KEYS,
  FEATURE_BY_KEY,
  ASSET_FEATURES,
  isFeatureKey,
  featureMap,
} = require('../config/features');
const { sequelize, Tenant, TenantFeature } = require('../models');
const AppError = require('../utils/AppError');
const { recordAudit } = require('./audit.service');

// ---------------------------------------------------------------------------------------------------------------------
// Reading an organization's modules

// The modules switched off for an organization, as a Set of keys. Empty when everything is on.
async function loadDisabledFeatures(tenantId, { transaction } = {}) {
  if (!tenantId) return new Set();
  const rows = await TenantFeature.findAll({ where: { tenantId, enabled: false }, attributes: ['featureKey'], transaction });
  // A key no longer in the catalog means nothing.
  return new Set(rows.map((row) => row.featureKey).filter(isFeatureKey));
}

function catalog() {
  return FEATURES.map(({ key, label, description, needsAssets, assetType }) => ({
    key,
    label,
    description,
    needsAssets: Boolean(needsAssets),
    isAsset: Boolean(assetType),
  }));
}

async function describeTenantFeatures(tenantId, { transaction } = {}) {
  const disabled = await loadDisabledFeatures(tenantId, { transaction });
  return { modules: catalog(), features: featureMap(disabled) };
}

// Every organization's modules at once, for the Super Admin's overview. One query for all of them.
async function disabledFeaturesByTenant(tenantIds) {
  const result = new Map(tenantIds.map((id) => [id, new Set()]));
  if (tenantIds.length === 0) return result;
  const rows = await TenantFeature.findAll({ where: { tenantId: tenantIds, enabled: false }, attributes: ['tenantId', 'featureKey'] });
  for (const row of rows) {
    if (isFeatureKey(row.featureKey)) result.get(row.tenantId)?.add(row.featureKey);
  }
  return result;
}

// ---------------------------------------------------------------------------------------------------------------------
// The Super Admin's changes

// Reads { features: { machinery: false, fuel: true, ... } }. Only the modules named are changed.
function readChanges(payload) {
  const raw = payload?.features;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw AppError.badRequest('Send the modules to change, for example { "features": { "machinery": false } }');
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) throw AppError.badRequest('Send at least one module to change');

  const changes = new Map();
  for (const [key, enabled] of entries) {
    if (!isFeatureKey(key)) throw AppError.badRequest(`Unknown module "${key}"`);
    if (typeof enabled !== 'boolean') throw AppError.badRequest(`${FEATURE_BY_KEY.get(key).label} must be switched on (true) or off (false)`);
    changes.set(key, enabled);
  }
  return changes;
}

// Fuel, maintenance, tyres and the rest record work against a vehicle or machine. With both of those off there is
// nothing to record it against, so at least one must stay on while any of them is on.
function assertConsistent(next) {
  const anyAssetOn = ASSET_FEATURES.some((key) => next[key]);
  if (anyAssetOn) return;
  const needing = FEATURES.filter((feature) => feature.needsAssets && next[feature.key]).map((feature) => feature.label);
  if (needing.length > 0) {
    throw AppError.badRequest(
      `Keep Vehicles or Machinery on: ${needing.join(', ')} ${needing.length === 1 ? 'records' : 'record'} work against them. Switch ${needing.length === 1 ? 'it' : 'those'} off first.`
    );
  }
}

async function updateTenantFeatures({ platformAdmin, tenantId, payload }) {
  const changes = readChanges(payload);

  await sequelize.transaction(async (transaction) => {
    const tenant = await Tenant.findByPk(tenantId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!tenant) throw AppError.notFound('Organization not found');

    const before = featureMap(await loadDisabledFeatures(tenantId, { transaction }));
    const next = { ...before, ...Object.fromEntries(changes) };
    assertConsistent(next);

    const changed = FEATURE_KEYS.filter((key) => before[key] !== next[key]);
    if (changed.length === 0) return;

    for (const key of changed) {
      const scope = { tenantId, featureKey: key };
      if (next[key]) {
        // On is the default, so no row is kept for it.
        await TenantFeature.destroy({ where: scope, transaction });
      } else {
        const existing = await TenantFeature.findOne({ where: scope, transaction, lock: transaction.LOCK.UPDATE });
        if (existing) await existing.update({ enabled: false, updatedByPlatformAdminId: platformAdmin.id }, { transaction });
        else await TenantFeature.create({ ...scope, enabled: false, updatedByPlatformAdminId: platformAdmin.id }, { transaction });
      }
    }

    await recordAudit(
      {
        tenantId,
        entityType: 'Tenant',
        entityId: tenantId,
        action: 'ORGANIZATION_MODULES_UPDATED',
        before: Object.fromEntries(changed.map((key) => [key, before[key]])),
        after: {
          ...Object.fromEntries(changed.map((key) => [key, next[key]])),
          performedByPlatformAdmin: { id: platformAdmin.id, email: platformAdmin.email },
        },
      },
      { transaction }
    );
  });

  return describeTenantFeatures(tenantId);
}

module.exports = {
  loadDisabledFeatures,
  catalog,
  describeTenantFeatures,
  disabledFeaturesByTenant,
  updateTenantFeatures,
};
