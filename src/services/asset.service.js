const AppError = require('../utils/AppError');
const { assertSiteAllowed } = require('./siteAccess');
const { isAssetTypeEnabled } = require('../config/features');

const ASSET_TYPES = Object.freeze({
  VEHICLE: 'VEHICLE',
  MACHINERY: 'MACHINERY',
});

const registry = new Map();

function registerAssetModel(assetType, model) {
  if (!Object.values(ASSET_TYPES).includes(assetType)) {
    throw new Error(`asset.service: unknown asset type "${assetType}"`);
  }
  registry.set(assetType, model);
}

// With auth (a person picking an asset), a vehicle or machine whose module the Super Admin has switched off is refused,
// so no new work can be recorded against it. Without auth the lookup is the system's own (keeping meters in step).
async function resolveAsset(tenantId, assetType, assetId, { transaction, auth, lock } = {}) {
  const model = registry.get(assetType);
  if (!model) {
    throw AppError.badRequest(`Unknown asset type "${assetType}"`);
  }

  if (auth && !isAssetTypeEnabled(auth.disabledFeatures, assetType)) {
    throw AppError.badRequest(`${assetType === ASSET_TYPES.VEHICLE ? 'Vehicles are' : 'Machinery is'} not enabled for your organization`);
  }

  const asset = await model.findOne({ where: { assetId, tenantId }, transaction, lock });
  if (!asset) {
    throw AppError.notFound('Asset not found');
  }

  assertSiteAllowed(auth, asset.currentSiteId, 'Asset not found');

  return asset;
}

module.exports = { ASSET_TYPES, registerAssetModel, resolveAsset };
