const { DataTypes } = require('sequelize');

// Inventory costing fixes (2026-11-28):
// - A purchase can be received in parts. It is "partially_received" until all of it has come, and can be "closed" when
//   the rest will not come, with the reason.
// - A stock transfer takes its stock from the sending site when it is dispatched, and adds it at the receiving site on
//   the date it is received. While in transit it can be "cancelled", which returns the stock to the sending site.

const userRef = { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, references: { model: 'users', key: 'id' }, onUpdate: 'CASCADE', onDelete: 'RESTRICT' };

async function up({ context: queryInterface }) {
  await queryInterface.changeColumn('purchases', 'status', {
    type: DataTypes.ENUM('draft', 'partially_received', 'received', 'closed'),
    allowNull: false,
    defaultValue: 'draft',
  });
  await queryInterface.addColumn('purchases', 'close_reason', { type: DataTypes.STRING(500), allowNull: true });
  await queryInterface.addColumn('purchases', 'closed_at', { type: DataTypes.DATE, allowNull: true });
  await queryInterface.addColumn('purchases', 'closed_by', userRef);

  await queryInterface.changeColumn('stock_transfers', 'status', {
    type: DataTypes.ENUM('in_transit', 'completed', 'cancelled'),
    allowNull: false,
    defaultValue: 'in_transit',
  });
  await queryInterface.addColumn('stock_transfers', 'received_date', { type: DataTypes.DATEONLY, allowNull: true });
  await queryInterface.addColumn('stock_transfers', 'cancelled_at', { type: DataTypes.DATE, allowNull: true });
  await queryInterface.addColumn('stock_transfers', 'cancelled_by', userRef);
}

async function down({ context: queryInterface }) {
  const [[{ open }]] = await queryInterface.sequelize.query(
    "SELECT (SELECT COUNT(*) FROM purchases WHERE status IN ('partially_received', 'closed')) + (SELECT COUNT(*) FROM stock_transfers WHERE status = 'cancelled') AS open"
  );
  if (Number(open) > 0) throw new Error('Some purchases are partially received or closed, or some transfers are cancelled; this cannot be undone.');

  await queryInterface.removeColumn('stock_transfers', 'cancelled_by');
  await queryInterface.removeColumn('stock_transfers', 'cancelled_at');
  await queryInterface.removeColumn('stock_transfers', 'received_date');
  await queryInterface.changeColumn('stock_transfers', 'status', { type: DataTypes.ENUM('in_transit', 'completed'), allowNull: false, defaultValue: 'in_transit' });

  await queryInterface.removeColumn('purchases', 'closed_by');
  await queryInterface.removeColumn('purchases', 'closed_at');
  await queryInterface.removeColumn('purchases', 'close_reason');
  await queryInterface.changeColumn('purchases', 'status', { type: DataTypes.ENUM('draft', 'received'), allowNull: false, defaultValue: 'draft' });
}

module.exports = { up, down };
