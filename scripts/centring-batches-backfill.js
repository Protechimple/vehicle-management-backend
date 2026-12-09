// One-time: gives the centring entries saved before purchase batches existed (migration 0095) their batches and batch
// moves, by replaying them in the order they were recorded — the same rules as new entries (centringBatches.js).
// Saved quantities and amounts are not changed; any line whose batch cost differs from its saved amount is listed.
//
//   node scripts/centring-batches-backfill.js            dry run: shows what would be done, changes nothing
//   node scripts/centring-batches-backfill.js --apply    writes the batches and moves

const { QueryTypes } = require('sequelize');
const { sequelize } = require('../src/models');
const batches = require('../src/services/centringBatches');
const { roundQuantity, roundMoney } = require('../src/services/fuelCommon');

const apply = process.argv.includes('--apply');

async function main() {
  const transaction = await sequelize.transaction();
  const q = (sql, replacements = {}) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT, transaction });
  const report = [];
  try {
    const [{ n }] = await q('SELECT COUNT(*) AS n FROM centring_batch_moves');
    if (Number(n) > 0) throw new Error('centring_batch_moves already has rows: the backfill has run before.');

    const entries = await q(`SELECT * FROM centring_entries WHERE status = 'active' OR (entry_type = 'dispatch' AND dispatch_status = 'cancelled') ORDER BY created_at, id`);
    const lines = await q('SELECT * FROM centring_entry_lines ORDER BY id');
    const linesOf = new Map();
    for (const l of lines) linesOf.set(l.entry_id, [...(linesOf.get(l.entry_id) ?? []), l]);
    const byId = new Map(entries.map((e) => [e.id, e]));

    // Events: every entry when it was recorded; a received dispatch also when it was received.
    const events = entries.map((e) => ({ at: new Date(e.created_at).getTime(), id: e.id, kind: 'create', e }));
    for (const e of entries) if (e.entry_type === 'dispatch' && e.dispatch_status === 'received') events.push({ at: new Date(e.received_at).getTime(), id: e.id, kind: 'receive', e });
    events.sort((a, b) => a.at - b.at || a.id - b.id || (a.kind === 'create' ? -1 : 1));

    const forced = new Map(); // returnId -> { used, damaged, lost } -> itemId -> pieces
    const check = (e, l, pieces, saved, what = 'amount') => {
      const total = roundMoney(pieces.reduce((s, p) => s + p.amount, 0));
      if (Math.abs(total - Number(saved)) > 0.004) report.push(`${e.entry_number} line ${l.id} (${what}): saved ₹${Number(saved).toFixed(2)}, batches ₹${total.toFixed(2)}`);
    };

    for (const ev of events) {
      const e = ev.e;
      const tenantId = e.tenant_id;
      const moves = [];
      const base = (l, extra) => ({ entryId: e.id, lineId: l.id, itemId: l.item_id, moveDate: e.entry_date, ...extra });
      for (const l of linesOf.get(e.id) ?? []) {
        const quantity = Number(l.quantity);
        if (ev.kind === 'receive') {
          const sent = await batches.dispatchLineBatches(tenantId, { dispatchId: e.id, lineId: l.id, itemId: l.item_id }, transaction);
          const arrived = batches.takeOldestFirst(sent.map((b) => ({ batchId: b.batchId, quantity: b.sent, amount: b.sentAmount, unitCost: b.unitCost })), Number(l.received_quantity)).pieces;
          check(e, l, arrived, l.received_amount ?? 0, 'received');
          for (const p of arrived) moves.push(base(l, { batchId: p.batchId, siteId: e.to_site_id, quantity: p.quantity, amount: p.amount, moveDate: e.received_date }));
          continue;
        }
        const related = e.related_entry_id ? byId.get(e.related_entry_id) : null;
        const pick = (siteId) => batches.pickOldestFirst(tenantId, { siteId, itemId: l.item_id, quantity, date: e.entry_date }, transaction);
        if (e.entry_type === 'purchase' || (e.entry_type === 'adjustment' && e.reason === 'Stock count' && l.direction === 'in')) {
          const kind = e.entry_type === 'purchase' ? 'purchase' : 'found';
          const batch = await batches.createBatch(
            tenantId,
            { itemId: l.item_id, originEntryId: e.id, originLineId: l.id, kind, unitPrice: Number(l.unit_price), taxPercent: Number(l.tax_percent), batchDate: e.entry_date },
            transaction
          );
          moves.push(base(l, { batchId: batch.id, siteId: e.to_site_id, quantity, amount: Number(l.amount) }));
        } else if (e.entry_type === 'adjustment' && e.reason === 'Found') {
          const missing = (await batches.dispatchLineBatches(tenantId, { dispatchId: related.id, lineId: (linesOf.get(related.id) ?? []).find((x) => x.item_id === l.item_id).id, itemId: l.item_id }, transaction)).filter((b) => b.missing > 0);
          const pieces = batches.takeOldestFirst(missing.map((b) => ({ batchId: b.batchId, quantity: b.missing, amount: b.missingAmount, unitCost: b.unitCost })), quantity).pieces;
          check(e, l, pieces, l.amount);
          for (const p of pieces) moves.push(base(l, { batchId: p.batchId, siteId: e.to_site_id, quantity: p.quantity, amount: p.amount }));
        } else if (e.entry_type === 'return') {
          const withWorkers = await batches.withWorkersOfIssue(tenantId, { issueId: e.related_entry_id, itemId: l.item_id }, transaction);
          const { pieces } = batches.takeOldestFirst(withWorkers, quantity);
          let remaining = pieces.map((p) => ({ ...p }));
          const split = forced.get(e.id) ?? { used: new Map(), damaged: new Map(), lost: new Map() };
          for (const [kind, column] of [['used', 'used_quantity'], ['damaged', 'damaged_quantity'], ['lost', 'lost_quantity']]) {
            const take = Number(l[column] ?? 0);
            if (take <= 0) continue;
            const taken = batches.takeOldestFirst(remaining, take);
            split[kind].set(l.item_id, taken.pieces);
            remaining = remaining.map((r) => {
              const t = taken.pieces.find((p) => p.batchId === r.batchId);
              return t ? { ...r, quantity: roundQuantity(r.quantity - t.quantity), amount: roundMoney(r.amount - t.amount) } : r;
            });
          }
          forced.set(e.id, split);
          for (const p of pieces) {
            moves.push(base(l, { batchId: p.batchId, siteId: e.to_site_id, place: 'workers', quantity: -p.quantity, amount: -p.amount }));
            moves.push(base(l, { batchId: p.batchId, siteId: e.to_site_id, quantity: p.quantity, amount: p.amount }));
          }
        } else {
          // dispatch, issue, scrap, consume, loss, stock count short
          const kind = e.entry_type === 'scrap' ? 'damaged' : e.entry_type === 'consume' ? 'used' : 'lost';
          const fromReturn = related?.entry_type === 'return' ? forced.get(related.id)?.[kind]?.get(l.item_id) : null;
          const siteId = e.entry_type === 'dispatch' ? e.from_site_id : e.to_site_id;
          const pieces = fromReturn ?? (await pick(siteId));
          if (e.entry_type !== 'issue') check(e, l, pieces, l.amount);
          for (const p of pieces) {
            if (e.entry_type === 'dispatch') moves.push(base(l, { batchId: p.batchId, siteId, leg: 1, quantity: -p.quantity, amount: -p.amount }));
            else if (e.entry_type === 'issue') {
              moves.push(base(l, { batchId: p.batchId, siteId, quantity: -p.quantity, amount: -p.amount }));
              moves.push(base(l, { batchId: p.batchId, siteId, place: 'workers', quantity: p.quantity, amount: p.amount }));
            } else moves.push(base(l, { batchId: p.batchId, siteId, quantity: -p.quantity, amount: -p.amount }));
          }
        }
      }
      await batches.writeMoves(tenantId, moves, transaction);
    }

    // The batches must hold exactly what the entries say each site holds, in quantity and value.
    const compare = await q(`
      SELECT s.site_id AS siteId, s.item_id AS itemId, ROUND(s.quantity, 3) AS entriesQty, ROUND(s.value, 2) AS entriesValue,
             ROUND(COALESCE(b.quantity, 0), 3) AS batchQty, ROUND(COALESCE(b.value, 0), 2) AS batchValue
        FROM (SELECT x.site_id, x.item_id, SUM(x.quantity) AS quantity, SUM(x.value) AS value
                FROM (${require('../src/services/centringStock').LEGS_SQL.replaceAll(':tenantId', 'e.tenant_id')}) x GROUP BY x.site_id, x.item_id) s
        LEFT JOIN (SELECT m.site_id, m.item_id, SUM(m.quantity) AS quantity, SUM(m.amount) AS value
                     FROM centring_batch_moves m JOIN centring_entries e ON e.id = m.entry_id
                    WHERE e.status = 'active' AND (e.entry_type <> 'dispatch' OR e.dispatch_status IN ('in_transit', 'received'))
                    GROUP BY m.site_id, m.item_id) b ON b.site_id = s.site_id AND b.item_id = s.item_id`);
    const [{ batchCount }] = await q('SELECT COUNT(*) AS batchCount FROM centring_batches');
    const [{ moveCount }] = await q('SELECT COUNT(*) AS moveCount FROM centring_batch_moves');
    console.log(`${entries.length} entries replayed: ${batchCount} batches, ${moveCount} batch moves.`);
    console.table(compare);
    const mismatched = compare.filter((c) => Number(c.entriesQty) !== Number(c.batchQty) || Number(c.entriesValue) !== Number(c.batchValue));
    if (report.length) console.log('Lines whose batch cost differs from the saved amount:\n  ' + report.join('\n  '));
    else console.log('Every line\'s batch cost equals its saved amount.');
    if (mismatched.length) throw new Error(`${mismatched.length} site/item holdings differ between entries and batches — nothing written.`);

    if (apply) {
      await transaction.commit();
      console.log('Written.');
    } else {
      await transaction.rollback();
      console.log('Dry run — nothing written. Run with --apply to write.');
    }
  } catch (error) {
    await transaction.rollback();
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await sequelize.close();
  }
}

main();
