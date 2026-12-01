const { Op } = require('sequelize');

const { StockBatch, StockBalance, InventoryTransaction } = require('../models');

const roundMoney = (value) => Math.round((value + Number.EPSILON) * 100) / 100;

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

  if (left > 0) {
    const balance = await StockBalance.findOne({ where: { tenantId, siteId, itemId } });
    totalCost += left * (balance ? Number(balance.averageUnitCost) : 0);
  }

  const total = roundMoney(totalCost);
  return { totalCost: total, unitCost: quantity > 0 ? roundMoney(total / quantity) : 0 };
}

// The rate stock found at a site is valued at: the average of what the site holds; if it holds none, the cost of the
// last stock that came to it. Null when the item never came to this site — another site's price is never used.
async function siteRate({ tenantId, siteId, itemId, transaction }) {
  const held = await StockBatch.findAll({
    where: { tenantId, siteId, itemId, remainingQuantity: { [Op.gt]: 0 } },
    attributes: ['remainingQuantity', 'unitCost'],
    transaction,
  });
  const quantity = held.reduce((sum, b) => sum + Number(b.remainingQuantity), 0);
  if (quantity > 0) return Math.round((held.reduce((sum, b) => sum + Number(b.remainingQuantity) * Number(b.unitCost), 0) / quantity) * 10000) / 10000;

  const last = await StockBatch.findOne({ where: { tenantId, siteId, itemId }, order: [['receivedAt', 'DESC'], ['id', 'DESC']], transaction });
  return last ? Number(last.unitCost) : null;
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
      .map((b) => ({
        id: b.id,
        unitCost: Number(b.unitCost),
        remainingQuantity: Number(b.remainingQuantity),
        receivedQuantity: Number(b.receivedQuantity),
        receivedAt: b.receivedAt,
        sourceType: b.sourceType,
      }));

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

module.exports = { previewOldestFirstCost, siteRate, costSummaryForBalances, keyOf };
