const { DataTypes } = require('sequelize');

// Driver Management (2026-12-11): a module of its own. Drivers and operators are people the organisation employs, not
// app logins. Each works at one site at a time, drives one vehicle or machine at a time (assignment history kept),
// has daily attendance marked at a site, and is paid a monthly or daily salary worked out from that attendance, less
// any advance (uchal) still to be recovered. Every table that points at a site has a real FK to sites.id (RESTRICT),
// so the site delete check sees it.

const TABLES = ['drivers', 'driver_assignments', 'driver_attendance', 'driver_advances', 'driver_salary_payments'];

const ref = (model, allowNull = false) => ({
  type: DataTypes.INTEGER.UNSIGNED,
  allowNull,
  references: { model, key: 'id' },
  onUpdate: 'CASCADE',
  onDelete: 'RESTRICT',
});

const tenantColumn = () => ({
  type: DataTypes.STRING(64),
  allowNull: false,
  references: { model: 'tenants', key: 'tenant_id' },
  onUpdate: 'CASCADE',
  onDelete: 'RESTRICT',
});

const timestamps = () => ({
  created_at: { type: DataTypes.DATE, allowNull: false },
  updated_at: { type: DataTypes.DATE, allowNull: false },
});

const PAYMENT_MODES = ['cash', 'bank', 'upi', 'cheque'];
const SALARY_TYPES = ['monthly', 'daily'];

async function up({ context: queryInterface }) {
  for (const table of TABLES) {
    if (await queryInterface.tableExists(table)) {
      throw new Error(`Table "${table}" already exists. Rename or drop it before running this migration.`);
    }
  }

  await queryInterface.createTable('drivers', {
    id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true, autoIncrement: true },
    tenant_id: tenantColumn(),
    driver_code: { type: DataTypes.STRING(32), allowNull: false },
    name: { type: DataTypes.STRING(150), allowNull: false },
    mobile: { type: DataTypes.STRING(32), allowNull: false },
    address: { type: DataTypes.STRING(500), allowNull: true },
    licence_number: { type: DataTypes.STRING(50), allowNull: true },
    licence_type: { type: DataTypes.STRING(100), allowNull: true },
    licence_expiry: { type: DataTypes.DATEONLY, allowNull: true },
    joining_date: { type: DataTypes.DATEONLY, allowNull: false },
    // The site the driver works at now. Attendance, advances and payments keep the site they were recorded at.
    site_id: ref('sites'),
    salary_type: { type: DataTypes.ENUM(...SALARY_TYPES), allowNull: false, defaultValue: 'monthly' },
    // Per month for a monthly driver, per day for a daily-wage driver. Empty until someone allowed to see salaries sets it.
    salary_rate: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
    employment_status: { type: DataTypes.ENUM('working', 'left'), allowNull: false, defaultValue: 'working' },
    left_date: { type: DataTypes.DATEONLY, allowNull: true },
    notes: { type: DataTypes.STRING(1000), allowNull: true },
    created_by: ref('users'),
    updated_by: ref('users'),
    ...timestamps(),
  });
  await queryInterface.addConstraint('drivers', { type: 'unique', fields: ['tenant_id', 'driver_code'], name: 'uq_drivers_tenant_code' });
  // One driver record per licence. Drivers without a licence number (NULL) are not affected.
  await queryInterface.addConstraint('drivers', { type: 'unique', fields: ['tenant_id', 'licence_number'], name: 'uq_drivers_tenant_licence' });
  await queryInterface.addIndex('drivers', ['tenant_id', 'site_id', 'employment_status'], { name: 'ix_drivers_tenant_site_status' });

  await queryInterface.createTable('driver_assignments', {
    id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true, autoIncrement: true },
    tenant_id: tenantColumn(),
    driver_id: ref('drivers'),
    asset_type: { type: DataTypes.ENUM('VEHICLE', 'MACHINERY'), allowNull: false },
    asset_id: { type: DataTypes.STRING(64), allowNull: false },
    // The asset's site when the assignment began.
    site_id: ref('sites'),
    start_date: { type: DataTypes.DATEONLY, allowNull: false },
    // The last day on this asset. NULL while the driver is still on it.
    end_date: { type: DataTypes.DATEONLY, allowNull: true },
    notes: { type: DataTypes.STRING(500), allowNull: true },
    created_by: ref('users'),
    ended_by: ref('users', true),
    ...timestamps(),
  });
  await queryInterface.addIndex('driver_assignments', ['tenant_id', 'driver_id', 'end_date'], { name: 'ix_driver_assignments_driver' });
  await queryInterface.addIndex('driver_assignments', ['tenant_id', 'asset_type', 'asset_id', 'end_date'], { name: 'ix_driver_assignments_asset' });
  await queryInterface.addIndex('driver_assignments', ['tenant_id', 'site_id'], { name: 'ix_driver_assignments_site' });

  await queryInterface.createTable('driver_attendance', {
    id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
    tenant_id: tenantColumn(),
    driver_id: ref('drivers'),
    site_id: ref('sites'),
    attendance_date: { type: DataTypes.DATEONLY, allowNull: false },
    status: { type: DataTypes.ENUM('present', 'half_day', 'absent', 'leave'), allowNull: false },
    note: { type: DataTypes.STRING(255), allowNull: true },
    marked_by: ref('users'),
    ...timestamps(),
  });
  await queryInterface.addConstraint('driver_attendance', { type: 'unique', fields: ['driver_id', 'attendance_date'], name: 'uq_driver_attendance_driver_date' });
  await queryInterface.addIndex('driver_attendance', ['tenant_id', 'site_id', 'attendance_date'], { name: 'ix_driver_attendance_site_date' });
  await queryInterface.addIndex('driver_attendance', ['tenant_id', 'attendance_date'], { name: 'ix_driver_attendance_date' });

  await queryInterface.createTable('driver_advances', {
    id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true, autoIncrement: true },
    tenant_id: tenantColumn(),
    driver_id: ref('drivers'),
    site_id: ref('sites'),
    advance_date: { type: DataTypes.DATEONLY, allowNull: false },
    amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
    payment_mode: { type: DataTypes.ENUM(...PAYMENT_MODES), allowNull: false, defaultValue: 'cash' },
    notes: { type: DataTypes.STRING(500), allowNull: true },
    status: { type: DataTypes.ENUM('active', 'archived'), allowNull: false, defaultValue: 'active' },
    archived_at: { type: DataTypes.DATE, allowNull: true },
    archived_by: ref('users', true),
    created_by: ref('users'),
    updated_by: ref('users'),
    ...timestamps(),
  });
  await queryInterface.addIndex('driver_advances', ['tenant_id', 'driver_id', 'status'], { name: 'ix_driver_advances_driver' });
  await queryInterface.addIndex('driver_advances', ['tenant_id', 'site_id', 'advance_date'], { name: 'ix_driver_advances_site_date' });

  // One row per driver per month paid: the figures are kept as they were worked out on the day of payment.
  await queryInterface.createTable('driver_salary_payments', {
    id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true, autoIncrement: true },
    tenant_id: tenantColumn(),
    driver_id: ref('drivers'),
    site_id: ref('sites'),
    salary_month: { type: DataTypes.CHAR(7), allowNull: false },
    salary_type: { type: DataTypes.ENUM(...SALARY_TYPES), allowNull: false },
    salary_rate: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
    days_in_month: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false },
    present_days: { type: DataTypes.DECIMAL(5, 1), allowNull: false, defaultValue: 0 },
    half_days: { type: DataTypes.DECIMAL(5, 1), allowNull: false, defaultValue: 0 },
    leave_days: { type: DataTypes.DECIMAL(5, 1), allowNull: false, defaultValue: 0 },
    absent_days: { type: DataTypes.DECIMAL(5, 1), allowNull: false, defaultValue: 0 },
    paid_days: { type: DataTypes.DECIMAL(5, 1), allowNull: false, defaultValue: 0 },
    gross_amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
    other_addition: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    advance_deduction: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    other_deduction: { type: DataTypes.DECIMAL(12, 2), allowNull: false, defaultValue: 0 },
    net_amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
    paid_date: { type: DataTypes.DATEONLY, allowNull: false },
    payment_mode: { type: DataTypes.ENUM(...PAYMENT_MODES), allowNull: false, defaultValue: 'cash' },
    notes: { type: DataTypes.STRING(500), allowNull: true },
    status: { type: DataTypes.ENUM('active', 'archived'), allowNull: false, defaultValue: 'active' },
    archived_at: { type: DataTypes.DATE, allowNull: true },
    archived_by: ref('users', true),
    created_by: ref('users'),
    ...timestamps(),
  });
  await queryInterface.addIndex('driver_salary_payments', ['tenant_id', 'driver_id', 'salary_month', 'status'], { name: 'ix_driver_salary_driver_month' });
  await queryInterface.addIndex('driver_salary_payments', ['tenant_id', 'site_id', 'salary_month'], { name: 'ix_driver_salary_site_month' });
}

async function down({ context: queryInterface }) {
  for (const table of [...TABLES].reverse()) {
    await queryInterface.dropTable(table);
  }
}

module.exports = { up, down };
