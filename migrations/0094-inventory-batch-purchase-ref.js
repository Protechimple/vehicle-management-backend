const { DataTypes } = require('sequelize');

// Purchase-batch-wise costing in Inventory (2026-12-08). Every stock batch now remembers the purchase line it was
// bought on (purchase_item_id), so the purchase number, supplier, base price and GST of any stock that goes out can be
// shown. A batch made at another site by a transfer keeps the purchase line of the batch it came from, and points at
// the very first batch (origin_batch_id). Batches already saved are linked from their postings:
//   purchase receipt — the purchase line the posting references
//   transfer in      — the batches the matching transfer-out took, in the same order they were taken
// Nothing else changes: quantities, rates and values stay as they are.

async function up({ context: queryInterface }) {
  await queryInterface.addColumn('stock_batches', 'purchase_item_id', {
    type: DataTypes.INTEGER.UNSIGNED,
    allowNull: true,
    after: 'inventory_transaction_id',
    references: { model: 'purchase_items', key: 'id' },
  });
  await queryInterface.addColumn('stock_batches', 'origin_batch_id', {
    type: DataTypes.INTEGER.UNSIGNED,
    allowNull: true,
    after: 'purchase_item_id',
    references: { model: 'stock_batches', key: 'id' },
  });

  const select = (sql, replacements = {}) => queryInterface.sequelize.query(sql, { replacements, type: 'SELECT' });
  const run = (sql, replacements) => queryInterface.sequelize.query(sql, { replacements });

  await run(`UPDATE stock_batches b
               JOIN inventory_transactions t ON t.id = b.inventory_transaction_id AND t.reference_type = 'PURCHASE_ITEM'
                SET b.purchase_item_id = t.reference_id
              WHERE b.source_type = 'PURCHASE_RECEIPT'`);

  // Transfer-in batches, oldest first, so a batch moved twice finds its source already linked.
  const batches = await select(`SELECT id, inventory_transaction_id AS txnId, purchase_item_id AS purchaseItemId FROM stock_batches ORDER BY id`);
  const link = new Map(batches.map((b) => [b.id, { purchaseItemId: b.purchaseItemId, originBatchId: null }]));
  const transferIns = await select(`SELECT b.id, b.unit_cost AS unitCost, sti.transfer_out_transaction_id AS outTxnId
                                      FROM stock_batches b
                                      JOIN inventory_transactions t ON t.id = b.inventory_transaction_id
                                      JOIN stock_transfer_items sti ON t.reference_type = 'STOCK_TRANSFER_ITEM' AND sti.id = t.reference_id
                                     WHERE b.source_type = 'TRANSFER_IN'
                                     ORDER BY b.id`);
  const byOutTxn = new Map();
  for (const b of transferIns) {
    if (!byOutTxn.has(b.outTxnId)) byOutTxn.set(b.outTxnId, []);
    byOutTxn.get(b.outTxnId).push(b);
  }
  for (const [outTxnId, made] of byOutTxn) {
    const taken = await select(
      `SELECT stock_batch_id AS batchId, unit_cost AS unitCost FROM stock_batch_movements
        WHERE inventory_transaction_id = :outTxnId AND movement_type = 'CONSUME' ORDER BY id`,
      { outTxnId }
    );
    made.forEach((b, index) => {
      const source = taken[index];
      if (!source || Number(source.unitCost) !== Number(b.unitCost)) return;
      const from = link.get(source.batchId) ?? { purchaseItemId: null, originBatchId: null };
      const value = { purchaseItemId: from.purchaseItemId, originBatchId: from.originBatchId ?? source.batchId };
      link.set(b.id, value);
    });
  }
  for (const b of transferIns) {
    const value = link.get(b.id);
    if (!value?.originBatchId) continue;
    await run('UPDATE stock_batches SET purchase_item_id = :purchaseItemId, origin_batch_id = :originBatchId WHERE id = :id', { ...value, id: b.id });
  }
}

async function down({ context: queryInterface }) {
  await queryInterface.removeColumn('stock_batches', 'origin_batch_id');
  await queryInterface.removeColumn('stock_batches', 'purchase_item_id');
}

module.exports = { up, down };
