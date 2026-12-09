const { DataTypes } = require('sequelize');

// Purchase-batch-wise costing in Centring (2026-12-08), separate from Inventory's batches. Until now each site valued
// an item at one weighted average, so the rate of each purchase was lost once two purchases mixed. Now:
//   centring_batches       — one per purchase line (or per stock found on a count): its base price, GST % and cost per
//                            unit incl. GST, which never change
//   centring_batch_moves   — every quantity of a batch that comes into or leaves a site's store or its workers' hands,
//                            at that batch's cost. A dispatch takes batches from the sending site (leg 1) and brings the
//                            same batches to the receiving site (leg 0).
// An entry line's amount is the sum of its moves, so the stock value and the reports read exactly the batch costs.
// The entries already saved are given their batches by scripts/centring-batches-backfill.js, run once after this.

async function up({ context: queryInterface }) {
  await queryInterface.createTable('centring_batches', {
    id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true, autoIncrement: true },
    tenant_id: { type: DataTypes.STRING(64), allowNull: false, references: { model: 'tenants', key: 'tenant_id' } },
    item_id: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'centring_items', key: 'id' } },
    // The entry line that brought this batch in: a purchase line, or the line of a stock count that found stock.
    origin_entry_id: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'centring_entries', key: 'id' } },
    origin_line_id: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'centring_entry_lines', key: 'id' } },
    kind: { type: DataTypes.ENUM('purchase', 'found'), allowNull: false },
    unit_price: { type: DataTypes.DECIMAL(14, 4), allowNull: false },
    tax_percent: { type: DataTypes.DECIMAL(5, 2), allowNull: false, defaultValue: 0 },
    unit_cost: { type: DataTypes.DECIMAL(14, 4), allowNull: false },
    // The purchase (or count) date: oldest batches go out first.
    batch_date: { type: DataTypes.DATEONLY, allowNull: false },
    created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
  });
  await queryInterface.addIndex('centring_batches', ['tenant_id', 'item_id', 'batch_date'], { name: 'ix_centring_batches_item' });
  await queryInterface.addIndex('centring_batches', ['origin_line_id'], { name: 'ix_centring_batches_origin_line' });

  await queryInterface.createTable('centring_batch_moves', {
    id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true, autoIncrement: true },
    tenant_id: { type: DataTypes.STRING(64), allowNull: false, references: { model: 'tenants', key: 'tenant_id' } },
    batch_id: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'centring_batches', key: 'id' } },
    entry_id: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'centring_entries', key: 'id' } },
    line_id: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'centring_entry_lines', key: 'id' } },
    site_id: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'sites', key: 'id' } },
    item_id: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'centring_items', key: 'id' } },
    // 0: at the entry's site (to_site_id); 1: leaving a dispatch's sending site (from_site_id).
    leg: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 0 },
    // In the site's store, or with its workers (issued, not yet returned).
    place: { type: DataTypes.ENUM('store', 'workers'), allowNull: false, defaultValue: 'store' },
    quantity: { type: DataTypes.DECIMAL(14, 3), allowNull: false },
    amount: { type: DataTypes.DECIMAL(14, 2), allowNull: false },
    move_date: { type: DataTypes.DATEONLY, allowNull: false },
    created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
  });
  await queryInterface.addIndex('centring_batch_moves', ['tenant_id', 'site_id', 'item_id', 'place'], { name: 'ix_centring_batch_moves_site_item' });
  await queryInterface.addIndex('centring_batch_moves', ['batch_id'], { name: 'ix_centring_batch_moves_batch' });
  await queryInterface.addIndex('centring_batch_moves', ['line_id'], { name: 'ix_centring_batch_moves_line' });
  await queryInterface.addIndex('centring_batch_moves', ['entry_id'], { name: 'ix_centring_batch_moves_entry' });
}

async function down({ context: queryInterface }) {
  await queryInterface.dropTable('centring_batch_moves');
  await queryInterface.dropTable('centring_batches');
}

module.exports = { up, down };
