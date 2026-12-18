const { DataTypes } = require('sequelize');

// Two more attendance marks: week_off and holiday. Like leave, they are paid for a monthly driver and unpaid for a
// daily-wage driver, but they are counted on their own. Each salary payment keeps how many of each it paid for.

const OLD_STATUSES = ['present', 'half_day', 'absent', 'leave'];
const NEW_STATUSES = [...OLD_STATUSES, 'week_off', 'holiday'];

const days = { type: DataTypes.DECIMAL(5, 1), allowNull: false, defaultValue: 0 };

async function up({ context: queryInterface }) {
  const columns = await queryInterface.describeTable('driver_salary_payments');
  for (const name of ['week_off_days', 'holiday_days']) {
    if (columns[name]) throw new Error(`Column "driver_salary_payments.${name}" already exists. Remove it before running this migration.`);
  }

  await queryInterface.changeColumn('driver_attendance', 'status', { type: DataTypes.ENUM(...NEW_STATUSES), allowNull: false });
  await queryInterface.addColumn('driver_salary_payments', 'week_off_days', { ...days, after: 'leave_days' });
  await queryInterface.addColumn('driver_salary_payments', 'holiday_days', { ...days, after: 'week_off_days' });
}

async function down({ context: queryInterface }) {
  const [[used]] = await queryInterface.sequelize.query("SELECT COUNT(*) AS n FROM driver_attendance WHERE status IN ('week_off', 'holiday')");
  if (Number(used.n) > 0) {
    throw new Error(`${used.n} attendance days are marked Week off or Holiday. Change them before undoing this migration.`);
  }
  await queryInterface.removeColumn('driver_salary_payments', 'holiday_days');
  await queryInterface.removeColumn('driver_salary_payments', 'week_off_days');
  await queryInterface.changeColumn('driver_attendance', 'status', { type: DataTypes.ENUM(...OLD_STATUSES), allowNull: false });
}

module.exports = { up, down };
