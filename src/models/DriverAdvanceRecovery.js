const { DataTypes, Model } = require('sequelize');
const { sequelize } = require('../config/database');

// How much of one salary payment's "advance deducted" went to one advance: the advance's repayment history.
// A recovery counts only while its salary payment is active (deleting the payment puts the money back on the advance).
class DriverAdvanceRecovery extends Model {}

DriverAdvanceRecovery.init(
  {
    id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true, autoIncrement: true },
    tenantId: { type: DataTypes.STRING(64), allowNull: false, references: { model: 'tenants', key: 'tenant_id' } },
    driverId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'drivers', key: 'id' } },
    advanceId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'driver_advances', key: 'id' } },
    paymentId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'driver_salary_payments', key: 'id' } },
    amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
  },
  { sequelize, modelName: 'DriverAdvanceRecovery', tableName: 'driver_advance_recoveries' }
);

module.exports = DriverAdvanceRecovery;
