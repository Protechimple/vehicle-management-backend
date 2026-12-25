// Modules the Super Admin can switch on or off for each organization. Everything is on unless switched off, so an
// organization that was never touched (and every module added later) keeps working as before.
//
// Switching a module off takes away every permission on its resources, for every role including the Admin. Routes,
// screens, menu links and Dashboard cards all follow permissions, so the module disappears everywhere at once. Sites,
// users, branding, reports and the Dashboard itself are not modules: they are always there.

const FEATURES = Object.freeze([
  {
    key: 'vehicles',
    label: 'Vehicles',
    description: 'Vehicle register, details, documents, photos and import.',
    resources: ['VEHICLE'],
    assetType: 'VEHICLE',
  },
  {
    key: 'machinery',
    label: 'Machinery',
    description: 'Machinery register, details, documents, photos and import.',
    resources: ['MACHINERY'],
    assetType: 'MACHINERY',
  },
  {
    key: 'maintenance',
    label: 'Maintenance',
    description: 'Preventive and breakdown maintenance, and maintenance history.',
    resources: ['MAINTENANCE', 'SERVICE'],
    needsAssets: true,
  },
  {
    key: 'compliance',
    label: 'Compliance',
    description: 'Compliance documents (insurance, fitness, permits…) and expiry alerts.',
    resources: ['COMPLIANCE'],
    needsAssets: true,
  },
  {
    key: 'fuel',
    label: 'Fuel',
    description: 'Fuel stock, collections, issues, external fuel, stations and fuel reports.',
    resources: ['FUEL', 'FUEL_COLLECTION', 'FUEL_STOCK', 'FUEL_STATION'],
    needsAssets: true,
  },
  {
    key: 'adblue',
    label: 'AdBlue',
    description: 'AdBlue purchases, fillings and reports.',
    resources: ['ADBLUE'],
    needsAssets: true,
  },
  {
    key: 'inventory',
    label: 'Inventory',
    description: 'Item catalog, purchases, stock, issues to assets, adjustments, transfers and reports.',
    resources: ['ITEM', 'ITEM_CATEGORY', 'UOM', 'SUPPLIER', 'PURCHASE', 'STOCK', 'ASSET_ISSUE', 'STOCK_ADJUSTMENT', 'STOCK_TRANSFER'],
  },
  {
    key: 'tyres',
    label: 'Tyres',
    description: 'Tyre stores, purchases, fitting, transfers, history and reports.',
    resources: ['TYRE'],
    needsAssets: true,
  },
  {
    key: 'batteries',
    label: 'Batteries',
    description: 'Batteries, fitting, repairs, history and reports.',
    resources: ['BATTERY'],
    needsAssets: true,
  },
  {
    key: 'centring',
    label: 'Centring Inventory',
    description: 'Centring catalog, purchases, dispatches, stock and reports.',
    resources: ['CENTRING'],
  },
]);

const FEATURE_KEYS = Object.freeze(FEATURES.map((feature) => feature.key));
const FEATURE_BY_KEY = new Map(FEATURES.map((feature) => [feature.key, feature]));

const FEATURE_BY_RESOURCE = new Map(FEATURES.flatMap((feature) => feature.resources.map((resource) => [resource, feature.key])));

// VEHICLE -> 'vehicles', MACHINERY -> 'machinery'
const FEATURE_BY_ASSET_TYPE = Object.freeze(
  Object.fromEntries(FEATURES.filter((feature) => feature.assetType).map((feature) => [feature.assetType, feature.key]))
);

const ASSET_FEATURES = Object.freeze(Object.values(FEATURE_BY_ASSET_TYPE));

// Asset documents and photos belong to vehicles and machines, so they go when both of those are off.
const ASSET_ONLY_RESOURCES = Object.freeze(['DOCUMENT']);

function isFeatureKey(key) {
  return FEATURE_BY_KEY.has(key);
}

// disabled: a Set of feature keys that are off. An empty set (or none) means everything is on.
function isFeatureEnabled(disabled, key) {
  return !(disabled instanceof Set) || !disabled.has(key);
}

function isAssetTypeEnabled(disabled, assetType) {
  const key = FEATURE_BY_ASSET_TYPE[assetType];
  return key ? isFeatureEnabled(disabled, key) : true;
}

// The asset types still in use: ['VEHICLE', 'MACHINERY'], or fewer.
function enabledAssetTypes(disabled) {
  return Object.keys(FEATURE_BY_ASSET_TYPE).filter((assetType) => isAssetTypeEnabled(disabled, assetType));
}

// Whether a resource's module is on. A resource that belongs to no module is always on.
function isResourceEnabled(disabled, resource) {
  if (!(disabled instanceof Set) || disabled.size === 0) return true;
  if (ASSET_ONLY_RESOURCES.includes(resource)) return ASSET_FEATURES.some((key) => !disabled.has(key));
  const key = FEATURE_BY_RESOURCE.get(resource);
  return key ? !disabled.has(key) : true;
}

// Removes every "RESOURCE:ACTION" whose module is off. Works on the Set that resolvePermissions returns.
function withoutDisabledFeatures(granted, disabled) {
  if (!(disabled instanceof Set) || disabled.size === 0) return granted;
  for (const key of [...granted]) {
    const resource = key.slice(0, key.indexOf(':'));
    if (!isResourceEnabled(disabled, resource)) granted.delete(key);
  }
  return granted;
}

// { vehicles: true, machinery: false, ... } for every module, as the browser keeps it.
function featureMap(disabled) {
  return Object.fromEntries(FEATURE_KEYS.map((key) => [key, isFeatureEnabled(disabled, key)]));
}

module.exports = {
  FEATURES,
  FEATURE_KEYS,
  FEATURE_BY_KEY,
  FEATURE_BY_ASSET_TYPE,
  ASSET_FEATURES,
  isFeatureKey,
  isFeatureEnabled,
  isAssetTypeEnabled,
  enabledAssetTypes,
  isResourceEnabled,
  withoutDisabledFeatures,
  featureMap,
};
