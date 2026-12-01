const { DataTypes, Model } = require('sequelize');
const { sequelize } = require('../config/database');

// A dip test at a site: the litres measured, against what the system held. The difference is posted to the site's fuel
// ledger as an ADJUSTMENT at the site's own rate.
class FuelStockAdjustment extends Model {
  toPublicJSON() {
    return {
      id: this.id,
      adjustmentNumber: this.adjustmentNumber,
      siteId: this.siteId,
      fuelType: this.fuelType,
      adjustmentDate: this.adjustmentDate,
      systemQuantity: Number(this.systemQuantity),
      measuredQuantity: Number(this.measuredQuantity),
      difference: Number(this.difference),
      unitCost: Number(this.unitCost),
      totalCost: Number(this.totalCost),
      reason: this.reason,
      ledgerEntryId: this.ledgerEntryId,
      createdBy: this.createdBy,
      createdAt: this.createdAt,
    };
  }
}

FuelStockAdjustment.init(
  {
    id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true, autoIncrement: true },
    tenantId: { type: DataTypes.STRING(64), allowNull: false, references: { model: 'tenants', key: 'tenant_id' } },
    adjustmentNumber: { type: DataTypes.STRING(32), allowNull: false },
    siteId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'sites', key: 'id' } },
    fuelType: { type: DataTypes.ENUM('Diesel', 'Petrol'), allowNull: false },
    adjustmentDate: { type: DataTypes.DATEONLY, allowNull: false },
    systemQuantity: { type: DataTypes.DECIMAL(12, 3), allowNull: false },
    measuredQuantity: { type: DataTypes.DECIMAL(12, 3), allowNull: false },
    difference: { type: DataTypes.DECIMAL(12, 3), allowNull: false },
    unitCost: { type: DataTypes.DECIMAL(14, 4), allowNull: false },
    totalCost: { type: DataTypes.DECIMAL(14, 2), allowNull: false },
    reason: { type: DataTypes.STRING(500), allowNull: false },
    ledgerEntryId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true },
    createdBy: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'users', key: 'id' } },
  },
  { sequelize, modelName: 'FuelStockAdjustment', tableName: 'fuel_stock_adjustments' }
);

module.exports = FuelStockAdjustment;
