const { DataTypes, Model } = require('sequelize');
const { sequelize } = require('../config/database');

const ASSET_TYPES = ['VEHICLE', 'MACHINERY'];

class DriverAssignment extends Model {
  get isCurrent() {
    return this.endDate === null;
  }

  toPublicJSON() {
    return {
      id: this.id,
      driverId: this.driverId,
      assetType: this.assetType,
      assetId: this.assetId,
      siteId: this.siteId,
      startDate: this.startDate,
      endDate: this.endDate,
      current: this.isCurrent,
      notes: this.notes,
      createdBy: this.createdBy,
      endedBy: this.endedBy,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }
}

DriverAssignment.init(
  {
    id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true, autoIncrement: true },
    tenantId: { type: DataTypes.STRING(64), allowNull: false, references: { model: 'tenants', key: 'tenant_id' } },
    driverId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'drivers', key: 'id' } },
    assetType: { type: DataTypes.ENUM(...ASSET_TYPES), allowNull: false },
    assetId: { type: DataTypes.STRING(64), allowNull: false },
    siteId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'sites', key: 'id' } },
    startDate: { type: DataTypes.DATEONLY, allowNull: false },
    endDate: { type: DataTypes.DATEONLY, allowNull: true },
    notes: { type: DataTypes.STRING(500), allowNull: true },
    createdBy: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'users', key: 'id' } },
    endedBy: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, references: { model: 'users', key: 'id' } },
  },
  { sequelize, modelName: 'DriverAssignment', tableName: 'driver_assignments' }
);

DriverAssignment.ASSET_TYPES = ASSET_TYPES;

module.exports = DriverAssignment;
