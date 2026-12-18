const { DataTypes, Model } = require('sequelize');
const { sequelize } = require('../config/database');

const PAYMENT_MODES = ['cash', 'bank', 'upi', 'cheque'];
const STATUSES = ['active', 'archived'];
// one_time: recovered from the next salary. emi: emiAmount a month from emiStartMonth until recovered.
const REPAYMENTS = ['one_time', 'emi'];

class DriverAdvance extends Model {
  toPublicJSON() {
    return {
      id: this.id,
      driverId: this.driverId,
      siteId: this.siteId,
      advanceDate: this.advanceDate,
      amount: Number(this.amount),
      paymentMode: this.paymentMode,
      repayment: this.repayment,
      emiMonths: this.emiMonths ?? null,
      emiAmount: this.emiAmount == null ? null : Number(this.emiAmount),
      emiStartMonth: this.emiStartMonth ?? null,
      notes: this.notes,
      status: this.status,
      archivedAt: this.archivedAt,
      createdBy: this.createdBy,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }
}

DriverAdvance.init(
  {
    id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true, autoIncrement: true },
    tenantId: { type: DataTypes.STRING(64), allowNull: false, references: { model: 'tenants', key: 'tenant_id' } },
    driverId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'drivers', key: 'id' } },
    siteId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'sites', key: 'id' } },
    advanceDate: { type: DataTypes.DATEONLY, allowNull: false },
    amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
    paymentMode: { type: DataTypes.ENUM(...PAYMENT_MODES), allowNull: false, defaultValue: 'cash' },
    repayment: { type: DataTypes.ENUM(...REPAYMENTS), allowNull: false, defaultValue: 'one_time' },
    emiMonths: { type: DataTypes.TINYINT.UNSIGNED, allowNull: true },
    emiAmount: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
    emiStartMonth: { type: DataTypes.CHAR(7), allowNull: true },
    notes: { type: DataTypes.STRING(500), allowNull: true },
    status: { type: DataTypes.ENUM(...STATUSES), allowNull: false, defaultValue: 'active' },
    archivedAt: { type: DataTypes.DATE, allowNull: true },
    archivedBy: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, references: { model: 'users', key: 'id' } },
    createdBy: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'users', key: 'id' } },
    updatedBy: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'users', key: 'id' } },
  },
  { sequelize, modelName: 'DriverAdvance', tableName: 'driver_advances' }
);

DriverAdvance.PAYMENT_MODES = PAYMENT_MODES;
DriverAdvance.STATUSES = STATUSES;
DriverAdvance.REPAYMENTS = REPAYMENTS;

module.exports = DriverAdvance;
