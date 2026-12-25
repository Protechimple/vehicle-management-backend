const { DataTypes, Model } = require('sequelize');
const { sequelize } = require('../config/database');

// The Super Admin's choice for one module of one organization. A module with no row is on.
class TenantFeature extends Model {}

TenantFeature.init(
  {
    id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true, autoIncrement: true },
    tenantId: { type: DataTypes.STRING(64), allowNull: false },
    featureKey: { type: DataTypes.STRING(40), allowNull: false },
    enabled: { type: DataTypes.BOOLEAN, allowNull: false },
    updatedByPlatformAdminId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true },
  },
  { sequelize, modelName: 'TenantFeature', tableName: 'tenant_features' }
);

module.exports = TenantFeature;
