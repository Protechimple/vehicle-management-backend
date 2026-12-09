const { Op, QueryTypes } = require('sequelize');

const { sequelize, StockBatch } = require('../models');

const roundMoney = (value) => Math.round((value + Number.EPSILON) * 100) / 100;
const roundQuantity = (value) => Math.round((value + Number.EPSILON) * 1000) / 1000;

// What `quantity` of an item would cost if it went out of this site now: oldest batches first, each at its own
// purchase cost. Stock not in a batch has no purchase cost, so it is never priced (no average is used).
async function previewOldestFirstCost({ tenantId, siteId, itemId, quantity }) {
  const batches = await StockBatch.findAll({
    where: { tenantId, siteId, itemId, remainingQuantity: { [Op.gt]: 0 } },
    order: [['receivedAt', 'ASC'], ['id', 'ASC']],
  });

  let left = quantity;
  let totalCost = 0;
  for (const batch of batches) {
    if (left <= 0) break;
    const take = Math.min(Number(batch.remainingQuantity), left);
    totalCost += take * Number(batch.unitCost);
    left -= take;
  }

  const total = roundMoney(totalCost);
  return { totalCost: total, unitCost: quantity > 0 ? roundMoney(total / quantity) : 0 };
}

// The rate stock found at a site is valued at: the rate of the last purchase batch that came to this site (bought here
// or transferred here). Null when no purchased stock of the item ever came to this site — then the rate typed on the
// count is used. Never an average, and never another site's price.
async function siteRate({ tenantId, siteId, itemId, transaction }) {
  const [last] = await sequelize.query(
    `SELECT b.unit_cost AS unitCost
       FROM stock_batches b LEFT JOIN inventory_transactions t ON t.id = b.inventory_transaction_id
      WHERE b.tenant_id = :tenantId AND b.site_id = :siteId AND b.item_id = :itemId AND b.purchase_item_id IS NOT NULL
      ORDER BY COALESCE(t.transaction_at, b.received_at) DESC, b.id DESC
      LIMIT 1`,
    { replacements: { tenantId, siteId, itemId }, type: QueryTypes.SELECT, transaction }
  );
  return last ? Number(last.unitCost) : null;
}

// Where each batch came from: its purchase (number, date, supplier, base price and GST %), or, for stock that was not
// bought, what brought it in. Map of batch id -> description.
const SOURCE_OF_BATCH = { PURCHASE_RECEIPT: 'PURCHASE', ADJUSTMENT: 'FOUND', ISSUE_REVERSAL: 'RETURN', TRANSFER_IN: 'TRANSFER', OPENING_BALANCE: 'OPENING' };

async function describeBatches(tenantId, batchIds, transaction) {
  const ids = [...new Set(batchIds.map(Number))];
  if (ids.length === 0) return new Map();
  const rows = await sequelize.query(
    `SELECT b.id, b.source_type AS sourceType, b.received_at AS receivedAt, b.purchase_item_id AS purchaseItemId,
            pi.unit_price AS basePrice, pi.tax_percentage AS taxPercent,
            p.id AS purchaseId, p.purchase_number AS purchaseNumber, p.purchase_date AS purchaseDate, s.supplier_name AS supplierName,
            t.transaction_number AS transactionNumber, t.transaction_at AS transactionAt, sa.id AS adjustmentId, sa.adjustment_number AS adjustmentNumber
       FROM stock_batches b
       LEFT JOIN purchase_items pi ON pi.id = b.purchase_item_id
       LEFT JOIN purchases p ON p.id = pi.purchase_id
       LEFT JOIN suppliers s ON s.id = p.supplier_id
       LEFT JOIN inventory_transactions t ON t.id = b.inventory_transaction_id
       LEFT JOIN stock_adjustment_items sai ON t.reference_type = 'STOCK_ADJUSTMENT_ITEM' AND sai.id = t.reference_id
       LEFT JOIN stock_adjustments sa ON sa.id = sai.adjustment_id
      WHERE b.tenant_id = :tenantId AND b.id IN (:ids)`,
    { replacements: { tenantId, ids }, type: QueryTypes.SELECT, transaction }
  );
  return new Map(
    rows.map((r) => {
      const bought = r.purchaseItemId != null;
      return [
        Number(r.id),
        bought
          ? {
              source: 'PURCHASE',
              reference: r.purchaseNumber,
              referenceDate: r.purchaseDate,
              purchaseId: Number(r.purchaseId),
              supplierName: r.supplierName ?? null,
              basePrice: Number(r.basePrice),
              taxPercent: Number(r.taxPercent),
            }
          : {
              source: SOURCE_OF_BATCH[r.sourceType] ?? r.sourceType,
              reference: r.sourceType === 'ADJUSTMENT' ? (r.adjustmentNumber ?? r.transactionNumber) : (r.transactionNumber ?? null),
              referenceDate: r.transactionAt ?? r.receivedAt,
              adjustmentId: r.adjustmentId ? Number(r.adjustmentId) : null,
              purchaseId: null,
              supplierName: null,
              basePrice: null,
              taxPercent: null,
            },
      ];
    })
  );
}

// One cost line: `quantity` of a batch at that batch's own cost, with its base price and GST when it was bought.
function costLine(batchId, description, quantity, unitCost) {
  const d = description ?? { source: 'UNKNOWN', reference: null, referenceDate: null, purchaseId: null, supplierName: null, basePrice: null, taxPercent: null };
  const hasGst = d.basePrice != null;
  const taxAmount = hasGst ? roundMoney(quantity * d.basePrice * (d.taxPercent / 100)) : null;
  return {
    batchId,
    ...d,
    quantity,
    taxAmount,
    unitCost,
    amount: roundMoney(quantity * unitCost),
  };
}

// The batch-wise cost of each posting: which batches it took stock from (or put stock into), how much of each, and at
// what purchase cost. Map of inventory transaction id -> lines, oldest batch first.
async function batchCostLines(tenantId, transactionIds, transaction) {
  const ids = [...new Set(transactionIds.filter((id) => id != null).map(Number))];
  if (ids.length === 0) return new Map();
  const [movements, postings] = await Promise.all([
    sequelize.query(
      `SELECT inventory_transaction_id AS txnId, stock_batch_id AS batchId, quantity, unit_cost AS unitCost
         FROM stock_batch_movements WHERE tenant_id = :tenantId AND inventory_transaction_id IN (:ids) ORDER BY id`,
      { replacements: { tenantId, ids }, type: QueryTypes.SELECT, transaction }
    ),
    sequelize.query(`SELECT id, quantity, total_cost AS totalCost FROM inventory_transactions WHERE tenant_id = :tenantId AND id IN (:ids)`, {
      replacements: { tenantId, ids },
      type: QueryTypes.SELECT,
      transaction,
    }),
  ]);
  const described = await describeBatches(tenantId, movements.map((m) => m.batchId), transaction);

  const result = new Map(ids.map((id) => [id, []]));
  for (const m of movements) {
    const batchId = Number(m.batchId);
    result.get(Number(m.txnId)).push(costLine(batchId, described.get(batchId), Number(m.quantity), Number(m.unitCost)));
  }
  // Postings made before every unit had to come from a batch may have a part that came from no batch: shown as is.
  for (const p of postings) {
    const lines = result.get(Number(p.id));
    const quantityLeft = roundQuantity(Number(p.quantity) - lines.reduce((sum, l) => sum + l.quantity, 0));
    if (quantityLeft > 0.0005) {
      const costLeft = Math.max(Number(p.totalCost) - lines.reduce((sum, l) => sum + l.amount, 0), 0);
      lines.push(costLine(null, { source: 'UNBATCHED', reference: null, referenceDate: null, purchaseId: null, supplierName: null, basePrice: null, taxPercent: null }, quantityLeft, Math.round((costLeft / quantityLeft) * 10000) / 10000));
    }
  }
  return result;
}

// Sets `batches` on each row from the posting id in `field`.
async function attachBatchCost(tenantId, rows, field = 'inventoryTransactionId') {
  const lines = await batchCostLines(tenantId, rows.map((r) => r[field]));
  for (const row of rows) row.batches = row[field] != null ? (lines.get(Number(row[field])) ?? []) : [];
  return rows;
}

function keyOf({ siteId, itemId }) {
  return `${siteId}:${itemId}`;
}

async function costSummaryForBalances(tenantId, balances) {
  const summaries = new Map();
  if (balances.length === 0) return summaries;

  const batches = await StockBatch.findAll({
    where: {
      tenantId,
      [Op.or]: balances.map((b) => ({ siteId: b.siteId, itemId: b.itemId })),
    },
    order: [['receivedAt', 'ASC'], ['id', 'ASC']],
  });
  const described = await describeBatches(tenantId, batches.filter((b) => Number(b.remainingQuantity) > 0).map((b) => b.id));

  const grouped = new Map();
  for (const batch of batches) {
    const key = keyOf(batch);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(batch);
  }

  for (const balance of balances) {
    const history = grouped.get(keyOf(balance)) ?? [];
    const inStock = history
      .filter((b) => Number(b.remainingQuantity) > 0)
      .map((b) => {
        const d = described.get(b.id) ?? {};
        return {
          id: b.id,
          unitCost: Number(b.unitCost),
          remainingQuantity: Number(b.remainingQuantity),
          receivedQuantity: Number(b.receivedQuantity),
          receivedAt: b.receivedAt,
          sourceType: b.sourceType,
          source: d.source ?? null,
          reference: d.reference ?? null,
          referenceDate: d.referenceDate ?? null,
          purchaseId: d.purchaseId ?? null,
          supplierName: d.supplierName ?? null,
          basePrice: d.basePrice ?? null,
          taxPercent: d.taxPercent ?? null,
        };
      });

    const latest = history[history.length - 1];
    const latestUnitCostValue = latest ? Number(latest.unitCost) : null;
    let previousUnitCost = null;
    for (let i = history.length - 2; i >= 0; i -= 1) {
      if (Number(history[i].unitCost) !== latestUnitCostValue) {
        previousUnitCost = Number(history[i].unitCost);
        break;
      }
    }

    summaries.set(keyOf(balance), {
      batches: inStock,
      stockValue: roundMoney(inStock.reduce((sum, b) => sum + b.remainingQuantity * b.unitCost, 0)),
      latestUnitCost: latestUnitCostValue,
      previousUnitCost,
    });
  }

  return summaries;
}

module.exports = { previewOldestFirstCost, siteRate, describeBatches, batchCostLines, attachBatchCost, costSummaryForBalances, keyOf };
