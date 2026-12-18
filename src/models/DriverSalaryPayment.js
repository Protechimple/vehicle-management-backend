const { DataTypes, Model } = require('sequelize');
const { sequelize } = require('../config/database');

const PAYMENT_MODES = ['cash', 'bank', 'upi', 'cheque'];
const STATUSES = ['active', 'archived'];

class DriverSalaryPayment extends Model {
  toPublicJSON() {
    return {
      id: this.id,
      driverId: this.driverId,
      siteId: this.siteId,
      salaryMonth: this.salaryMonth,
      salaryType: this.salaryType,
      salaryRate: Number(this.salaryRate),
      daysInMonth: Number(this.daysInMonth),
      presentDays: Number(this.presentDays),
      halfDays: Number(this.halfDays),
      leaveDays: Number(this.leaveDays),
      weekOffDays: Number(this.weekOffDays ?? 0),
      holidayDays: Number(this.holidayDays ?? 0),
      absentDays: Number(this.absentDays),
      paidDays: Number(this.paidDays),
      grossAmount: Number(this.grossAmount),
      otherAddition: Number(this.otherAddition),
      advanceDeduction: Number(this.advanceDeduction),
      otherDeduction: Number(this.otherDeduction),
      netAmount: Number(this.netAmount),
      paidDate: this.paidDate,
      paymentMode: this.paymentMode,
      notes: this.notes,
      status: this.status,
      archivedAt: this.archivedAt,
      createdBy: this.createdBy,
      createdAt: this.createdAt,
    };
  }
}

const decimal = (precision, scale) => ({ type: DataTypes.DECIMAL(precision, scale), allowNull: false, defaultValue: 0 });

DriverSalaryPayment.init(
  {
    id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true, autoIncrement: true },
    tenantId: { type: DataTypes.STRING(64), allowNull: false, references: { model: 'tenants', key: 'tenant_id' } },
    driverId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'drivers', key: 'id' } },
    siteId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'sites', key: 'id' } },
    salaryMonth: { type: DataTypes.CHAR(7), allowNull: false },
    salaryType: { type: DataTypes.ENUM('monthly', 'daily'), allowNull: false },
    salaryRate: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
    daysInMonth: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false },
    presentDays: decimal(5, 1),
    halfDays: decimal(5, 1),
    leaveDays: decimal(5, 1),
    weekOffDays: decimal(5, 1),
    holidayDays: decimal(5, 1),
    absentDays: decimal(5, 1),
    paidDays: decimal(5, 1),
    grossAmount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
    otherAddition: decimal(12, 2),
    advanceDeduction: decimal(12, 2),
    otherDeduction: decimal(12, 2),
    netAmount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
    paidDate: { type: DataTypes.DATEONLY, allowNull: false },
    paymentMode: { type: DataTypes.ENUM(...PAYMENT_MODES), allowNull: false, defaultValue: 'cash' },
    notes: { type: DataTypes.STRING(500), allowNull: true },
    status: { type: DataTypes.ENUM(...STATUSES), allowNull: false, defaultValue: 'active' },
    archivedAt: { type: DataTypes.DATE, allowNull: true },
    archivedBy: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, references: { model: 'users', key: 'id' } },
    createdBy: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'users', key: 'id' } },
  },
  { sequelize, modelName: 'DriverSalaryPayment', tableName: 'driver_salary_payments' }
);

DriverSalaryPayment.PAYMENT_MODES = PAYMENT_MODES;
DriverSalaryPayment.STATUSES = STATUSES;

module.exports = DriverSalaryPayment;
