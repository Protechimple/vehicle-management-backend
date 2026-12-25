const AppError = require('../utils/AppError');
const { ROLES, can } = require('../config/permissions');
const { FEATURE_BY_KEY, isFeatureEnabled, isAssetTypeEnabled } = require('../config/features');
const authenticate = require('./authenticate');

function requireRole(...allowedRoles) {
  return (req, _res, next) => {
    if (!req.auth) return next(AppError.unauthorized());
    if (!allowedRoles.includes(req.auth.role)) return next(AppError.forbidden());
    return next();
  };
}

function requirePermission(resource, action) {
  return (req, _res, next) => {
    if (!req.auth) return next(AppError.unauthorized());
    if (!can(req.auth, resource, action)) return next(AppError.forbidden());
    return next();
  };
}

// Passes if the user may do at least one of these: [[resource, action], ...].
function requireAnyPermission(pairs) {
  return (req, _res, next) => {
    if (!req.auth) return next(AppError.unauthorized());
    if (!pairs.some(([resource, action]) => can(req.auth, resource, action))) return next(AppError.forbidden());
    return next();
  };
}

const FEATURE_OFF = 'FEATURE_DISABLED';

function featureOff(key) {
  const label = FEATURE_BY_KEY.get(key)?.label ?? 'This module';
  return AppError.forbidden(`${label} is not enabled for your organization`, FEATURE_OFF);
}

// Refuses every request to a module the Super Admin has switched off for the organization. Its permissions are already
// gone, so this mostly matters for routes that other modules also open (such as the vehicle and machinery lists), and
// it gives a clear reason. Use after authenticate.
function requireFeature(key) {
  if (!FEATURE_BY_KEY.has(key)) throw new Error(`requireFeature: unknown module "${key}"`);
  return (req, _res, next) => {
    if (!req.auth) return next(AppError.unauthorized());
    if (!isFeatureEnabled(req.auth.disabledFeatures, key)) return next(featureOff(key));
    return next();
  };
}

// For routes shaped /:assetType/:assetId: refuses a vehicle or machine whose module is off.
function assetTypeParam(req, _res, next, value) {
  const assetType = String(value ?? '').toUpperCase();
  if (req.auth && !isAssetTypeEnabled(req.auth.disabledFeatures, assetType)) {
    return next(featureOff(assetType === 'VEHICLE' ? 'vehicles' : 'machinery'));
  }
  return next();
}

// Screens that record work against a vehicle or machine need to list the assets to pick from, even when the
// Vehicles and Machinery screens themselves are switched off for that person. The list is still limited to their sites.
const ASSET_LOOKUP = [
  ['FUEL', 'READ'],
  ['FUEL_COLLECTION', 'READ'],
  ['MAINTENANCE', 'READ'],
  ['ADBLUE', 'READ'],
  ['TYRE', 'READ'],
  ['BATTERY', 'READ'],
  ['ASSET_ISSUE', 'READ'],
  ['COMPLIANCE', 'READ'],
  ['DRIVER', 'ASSIGN'],
];

const authenticated = [authenticate];

const adminOnly = [authenticate, requireRole(ROLES.ADMIN)];

module.exports = {
  requireRole,
  requirePermission,
  requireAnyPermission,
  requireFeature,
  assetTypeParam,
  ASSET_LOOKUP,
  authenticated,
  adminOnly,
};
