const { DataTypes, Model } = require('sequelize');
const { sequelize } = require('../config/database');

// present = a full day, half_day = half, absent = unpaid. leave (approved leave), week_off and holiday are paid days
// off for a monthly driver and unpaid for a daily-wage driver.
const STATUSES = ['present', 'half_day', 'absent', 'leave', 'week_off', 'holiday'];
// The marks a monthly driver is paid for without working.
const PAID_OFF_STATUSES = ['leave', 'week_off', 'holiday'];

class DriverAttendance extends Model {
  toPublicJSON() {
    return {
      id: this.id,
      driverId: this.driverId,
      siteId: this.siteId,
      attendanceDate: this.attendanceDate,
      status: this.status,
      note: this.note,
      markedBy: this.markedBy,
      updatedAt: this.updatedAt,
    };
  }
}

DriverAttendance.init(
  {
    id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
    tenantId: { type: DataTypes.STRING(64), allowNull: false, references: { model: 'tenants', key: 'tenant_id' } },
    driverId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'drivers', key: 'id' } },
    siteId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'sites', key: 'id' } },
    attendanceDate: { type: DataTypes.DATEONLY, allowNull: false },
    status: { type: DataTypes.ENUM(...STATUSES), allowNull: false },
    note: { type: DataTypes.STRING(255), allowNull: true },
    markedBy: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'users', key: 'id' } },
  },
  { sequelize, modelName: 'DriverAttendance', tableName: 'driver_attendance' }
);

DriverAttendance.STATUSES = STATUSES;
DriverAttendance.PAID_OFF_STATUSES = PAID_OFF_STATUSES;

module.exports = DriverAttendance;
