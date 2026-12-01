const { DataTypes } = require('sequelize');

// Costing accuracy (2026-11-28):
// - Inventory unit costs and average rates keep 4 decimals, like the stock batches they come from, so a rate is never
//   rounded to paise before it is multiplied.
// - Fuel stock can be adjusted to what a dip test measured (fuel_stock_adjustments). The difference is posted to the
//   site's fuel ledger as an ADJUSTMENT at the site's own rate.

const RATE_COLUMNS = [
  ['stock_balances', 'average_unit_cost'],
  ['inventory_transactions', 'unit_cost'],
  ['asset_issue_items', 'unit_cost'],
  ['stock_adjustment_items', 'unit_cost'],
  ['stock_transfer_items', 'unit_cost'],
];

const ENTRY_TYPES = ['RECEIPT', 'ISSUE', 'ISSUE_REVERSAL', 'EXTERNAL_ISSUE', 'EXTERNAL_ISSUE_REVERSAL'];
const REFERENCE_TYPES = ['FUEL_COLLECTION', 'FUEL_TRANSACTION', 'EXTERNAL_FUEL_ENTRY'];

const ref = (model, allowNull = false) => ({
  type: DataTypes.INTEGER.UNSIGNED,
  allowNull,
  references: { model, key: 'id' },
  onUpdate: 'CASCADE',
  onDelete: 'RESTRICT',
});

async function up({ context: queryInterface }) {
  for (const [table, column] of RATE_COLUMNS) {
    await queryInterface.changeColumn(table, column, { type: DataTypes.DECIMAL(14, 4), allowNull: false, defaultValue: 0 });
  }

  await queryInterface.createTable('fuel_stock_adjustments', {
    id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true, autoIncrement: true },
    tenant_id: { type: DataTypes.STRING(64), allowNull: false, references: { model: 'tenants', key: 'tenant_id' }, onUpdate: 'CASCADE', onDelete: 'RESTRICT' },
    adjustment_number: { type: DataTypes.STRING(32), allowNull: false },
    site_id: ref('sites'),
    fuel_type: { type: DataTypes.ENUM('Diesel', 'Petrol'), allowNull: false },
    adjustment_date: { type: DataTypes.DATEONLY, allowNull: false },
    system_quantity: { type: DataTypes.DECIMAL(12, 3), allowNull: false },
    measured_quantity: { type: DataTypes.DECIMAL(12, 3), allowNull: false },
    difference: { type: DataTypes.DECIMAL(12, 3), allowNull: false },
    unit_cost: { type: DataTypes.DECIMAL(14, 4), allowNull: false },
    total_cost: { type: DataTypes.DECIMAL(14, 2), allowNull: false },
    reason: { type: DataTypes.STRING(500), allowNull: false },
    ledger_entry_id: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true },
    created_by: ref('users'),
    created_at: { type: DataTypes.DATE, allowNull: false },
    updated_at: { type: DataTypes.DATE, allowNull: false },
  });
  await queryInterface.addConstraint('fuel_stock_adjustments', { type: 'unique', fields: ['tenant_id', 'adjustment_number'], name: 'uq_fuel_stock_adjustments_number' });
  await queryInterface.addIndex('fuel_stock_adjustments', ['tenant_id', 'site_id', 'adjustment_date'], { name: 'idx_fuel_stock_adjustments_site_date' });

  await queryInterface.changeColumn('fuel_stock_ledger', 'entry_type', { type: DataTypes.ENUM(...ENTRY_TYPES, 'ADJUSTMENT'), allowNull: false });
  await queryInterface.changeColumn('fuel_stock_ledger', 'reference_type', { type: DataTypes.ENUM(...REFERENCE_TYPES, 'FUEL_STOCK_ADJUSTMENT'), allowNull: false });
}

async function down({ context: queryInterface }) {
  const [[{ used }]] = await queryInterface.sequelize.query("SELECT COUNT(*) AS used FROM fuel_stock_ledger WHERE entry_type = 'ADJUSTMENT'");
  if (Number(used) > 0) throw new Error('Fuel stock adjustments have been recorded; this cannot be undone.');

  await queryInterface.changeColumn('fuel_stock_ledger', 'reference_type', { type: DataTypes.ENUM(...REFERENCE_TYPES), allowNull: false });
  await queryInterface.changeColumn('fuel_stock_ledger', 'entry_type', { type: DataTypes.ENUM(...ENTRY_TYPES), allowNull: false });
  await queryInterface.dropTable('fuel_stock_adjustments');
  for (const [table, column] of RATE_COLUMNS) {
    await queryInterface.changeColumn(table, column, { type: DataTypes.DECIMAL(14, 2), allowNull: false, defaultValue: 0 });
  }
}

module.exports = { up, down };
