const { DataTypes, Model } = require('sequelize');
const { sequelize } = require('../config/database');

const SALARY_TYPES = ['monthly', 'daily'];
const EMPLOYMENT_STATUSES = ['working', 'left'];

const money = (value) => (value == null ? null : Number(value));

class Driver extends Model {
  // Salary figures are left out unless the reader may see salaries.
  toPublicJSON({ withSalary = false } = {}) {
    return {
      id: this.id,
      driverCode: this.driverCode,
      name: this.name,
      mobile: this.mobile,
      address: this.address,
      licenceNumber: this.licenceNumber,
      licenceType: this.licenceType,
      licenceExpiry: this.licenceExpiry,
      joiningDate: this.joiningDate,
      siteId: this.siteId,
      salaryType: this.salaryType,
      ...(withSalary ? { salaryRate: money(this.salaryRate) } : {}),
      employmentStatus: this.employmentStatus,
      leftDate: this.leftDate,
      notes: this.notes,
      createdBy: this.createdBy,
      updatedBy: this.updatedBy,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    };
  }
}

const userRef = (allowNull = false) => ({
  type: DataTypes.INTEGER.UNSIGNED,
  allowNull,
  references: { model: 'users', key: 'id' },
});

Driver.init(
  {
    id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true, autoIncrement: true },
    tenantId: { type: DataTypes.STRING(64), allowNull: false, references: { model: 'tenants', key: 'tenant_id' } },
    driverCode: { type: DataTypes.STRING(32), allowNull: false },
    name: { type: DataTypes.STRING(150), allowNull: false },
    mobile: { type: DataTypes.STRING(32), allowNull: false },
    address: { type: DataTypes.STRING(500), allowNull: true },
    licenceNumber: { type: DataTypes.STRING(50), allowNull: true },
    licenceType: { type: DataTypes.STRING(100), allowNull: true },
    licenceExpiry: { type: DataTypes.DATEONLY, allowNull: true },
    joiningDate: { type: DataTypes.DATEONLY, allowNull: false },
    siteId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'sites', key: 'id' } },
    salaryType: { type: DataTypes.ENUM(...SALARY_TYPES), allowNull: false, defaultValue: 'monthly' },
    salaryRate: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
    employmentStatus: { type: DataTypes.ENUM(...EMPLOYMENT_STATUSES), allowNull: false, defaultValue: 'working' },
    leftDate: { type: DataTypes.DATEONLY, allowNull: true },
    notes: { type: DataTypes.STRING(1000), allowNull: true },
    createdBy: userRef(),
    updatedBy: userRef(),
  },
  { sequelize, modelName: 'Driver', tableName: 'drivers' }
);

Driver.SALARY_TYPES = SALARY_TYPES;
Driver.EMPLOYMENT_STATUSES = EMPLOYMENT_STATUSES;

module.exports = Driver;
