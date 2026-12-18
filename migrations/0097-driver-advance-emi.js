const { DataTypes } = require('sequelize');

// Driver advances can be recovered in monthly EMIs, and each salary payment now records which advance(s) its
// "advance deducted" went to (the repayment history). Existing advances stay one-time advances.

const ref = (model, allowNull = false) => ({
  type: DataTypes.INTEGER.UNSIGNED,
  allowNull,
  references: { model, key: 'id' },
  onUpdate: 'CASCADE',
  onDelete: 'RESTRICT',
});

async function up({ context: queryInterface }) {
  if (await queryInterface.tableExists('driver_advance_recoveries')) {
    throw new Error('Table "driver_advance_recoveries" already exists. Rename or drop it before running this migration.');
  }

  // one_time: recovered from the next salary (as before). emi: emi_amount a month from emi_start_month until recovered.
  await queryInterface.addColumn('driver_advances', 'repayment', { type: DataTypes.ENUM('one_time', 'emi'), allowNull: false, defaultValue: 'one_time' });
  await queryInterface.addColumn('driver_advances', 'emi_months', { type: DataTypes.TINYINT.UNSIGNED, allowNull: true });
  await queryInterface.addColumn('driver_advances', 'emi_amount', { type: DataTypes.DECIMAL(12, 2), allowNull: true });
  await queryInterface.addColumn('driver_advances', 'emi_start_month', { type: DataTypes.CHAR(7), allowNull: true });

  await queryInterface.createTable('driver_advance_recoveries', {
    id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true, autoIncrement: true },
    tenant_id: {
      type: DataTypes.STRING(64),
      allowNull: false,
      references: { model: 'tenants', key: 'tenant_id' },
      onUpdate: 'CASCADE',
      onDelete: 'RESTRICT',
    },
    driver_id: ref('drivers'),
    advance_id: ref('driver_advances'),
    payment_id: ref('driver_salary_payments'),
    amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
    created_at: { type: DataTypes.DATE, allowNull: false },
    updated_at: { type: DataTypes.DATE, allowNull: false },
  });
  await queryInterface.addIndex('driver_advance_recoveries', ['tenant_id', 'advance_id'], { name: 'ix_driver_advance_recoveries_advance' });
  await queryInterface.addIndex('driver_advance_recoveries', ['tenant_id', 'payment_id'], { name: 'ix_driver_advance_recoveries_payment' });
  await queryInterface.addIndex('driver_advance_recoveries', ['tenant_id', 'driver_id'], { name: 'ix_driver_advance_recoveries_driver' });

  // History for deductions already made: each payment's "advance deducted" goes to the driver's oldest advances first.
  const { sequelize } = queryInterface;
  const payments = await sequelize.query(
    `SELECT id, tenant_id AS tenantId, driver_id AS driverId, advance_deduction AS deduction
       FROM driver_salary_payments WHERE status = 'active' AND advance_deduction > 0 ORDER BY salary_month, id`,
    { type: sequelize.QueryTypes.SELECT }
  );
  if (payments.length === 0) return;
  const advances = await sequelize.query(
    `SELECT id, driver_id AS driverId, amount FROM driver_advances WHERE status = 'active' ORDER BY advance_date, id`,
    { type: sequelize.QueryTypes.SELECT }
  );
  const left = new Map(advances.map((a) => [a.id, Math.round(Number(a.amount) * 100)]));
  const now = new Date();
  const rows = [];
  for (const p of payments) {
    let paise = Math.round(Number(p.deduction) * 100);
    for (const a of advances) {
      if (paise === 0) break;
      if (a.driverId !== p.driverId || left.get(a.id) === 0) continue;
      const take = Math.min(paise, left.get(a.id));
      left.set(a.id, left.get(a.id) - take);
      paise -= take;
      rows.push({ tenant_id: p.tenantId, driver_id: p.driverId, advance_id: a.id, payment_id: p.id, amount: take / 100, created_at: now, updated_at: now });
    }
  }
  if (rows.length) await queryInterface.bulkInsert('driver_advance_recoveries', rows);
}

async function down({ context: queryInterface }) {
  await queryInterface.dropTable('driver_advance_recoveries');
  for (const column of ['emi_start_month', 'emi_amount', 'emi_months', 'repayment']) {
    await queryInterface.removeColumn('driver_advances', column);
  }
}

module.exports = { up, down };
