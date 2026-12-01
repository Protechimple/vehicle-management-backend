const { DataTypes } = require('sequelize');

// Centring moves the way the organization works (2026-12-01): material is bought into a site, used there, then carried
// by vehicle to the next site and used again, until it is scrapped.
//   dispatch   — replaces "transfer". It leaves the sending site at once and is "in transit" until the receiving site
//                counts what arrived. Only what arrived is added there; the rest is recorded as missing. Missing
//                material found later is added back by an adjustment linked to the dispatch (reason "Found").
//   scrap      — replaces the "Damaged" and "Scrapped" adjustments, and records what the scrap is worth.
//   issue      — removed: centring is reused, not used up.
// The organization's centring data was deleted before this change, so there is normally nothing to convert. Anything
// that is there is converted: transfers become received dispatches, damaged/scrapped adjustments become scrap with no
// scrap value. Issues cannot be converted, so the migration stops if any are left.

const OLD_TYPES = "ENUM('purchase', 'issue', 'transfer', 'adjustment')";
const BOTH_TYPES = "ENUM('purchase', 'issue', 'transfer', 'dispatch', 'scrap', 'adjustment')";
const NEW_TYPES = "ENUM('purchase', 'dispatch', 'scrap', 'adjustment')";

async function foreignKey(queryInterface, column, table, name, onDelete = 'RESTRICT') {
  await queryInterface.addConstraint('centring_entries', {
    type: 'foreign key',
    fields: [column],
    name,
    references: { table, field: 'id' },
    onUpdate: 'CASCADE',
    onDelete,
  });
}

async function up({ context: queryInterface }) {
  const sql = (text) => queryInterface.sequelize.query(text);

  const [[{ issues }]] = await sql("SELECT COUNT(*) AS issues FROM centring_entries WHERE entry_type = 'issue'");
  if (Number(issues) > 0) {
    throw new Error(`${issues} centring issue entries exist. Issues are removed from Centring; delete them before running this migration.`);
  }

  const entry = (column, spec) => queryInterface.addColumn('centring_entries', column, spec);
  await entry('dispatch_status', { type: DataTypes.ENUM('in_transit', 'received', 'cancelled'), allowNull: true, after: 'entry_type' });
  await entry('vehicle_id', { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, after: 'to_site_id' });
  await entry('vehicle_number', { type: DataTypes.STRING(32), allowNull: true, after: 'vehicle_id' });
  await entry('driver_name', { type: DataTypes.STRING(150), allowNull: true, after: 'vehicle_number' });
  await entry('received_date', { type: DataTypes.DATEONLY, allowNull: true, after: 'driver_name' });
  await entry('received_at', { type: DataTypes.DATE, allowNull: true, after: 'received_date' });
  await entry('received_by', { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, after: 'received_at' });
  await entry('receive_remarks', { type: DataTypes.STRING(1000), allowNull: true, after: 'received_by' });
  await entry('cancelled_at', { type: DataTypes.DATE, allowNull: true, after: 'receive_remarks' });
  await entry('cancelled_by', { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, after: 'cancelled_at' });
  await entry('related_entry_id', { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, after: 'cancelled_by' });
  await entry('scrap_value', { type: DataTypes.DECIMAL(14, 2), allowNull: true, after: 'total_amount' });
  await foreignKey(queryInterface, 'vehicle_id', 'vehicles', 'fk_centring_entries_vehicle');
  await foreignKey(queryInterface, 'received_by', 'users', 'fk_centring_entries_received_by');
  await foreignKey(queryInterface, 'cancelled_by', 'users', 'fk_centring_entries_cancelled_by');
  await foreignKey(queryInterface, 'related_entry_id', 'centring_entries', 'fk_centring_entries_related');
  await queryInterface.addIndex('centring_entries', ['tenant_id', 'entry_type', 'dispatch_status'], { name: 'idx_centring_entries_dispatch_status' });

  const line = (column, spec) => queryInterface.addColumn('centring_entry_lines', column, spec);
  await line('received_quantity', { type: DataTypes.DECIMAL(14, 3), allowNull: true, after: 'quantity' });
  await line('received_amount', { type: DataTypes.DECIMAL(14, 2), allowNull: true, after: 'amount' });
  await line('shortage_note', { type: DataTypes.STRING(255), allowNull: true, after: 'received_amount' });
  await line('scrap_value', { type: DataTypes.DECIMAL(14, 2), allowNull: true, after: 'shortage_note' });

  // Transfers become dispatches that arrived in full on the day they were made.
  await sql(`ALTER TABLE centring_entries MODIFY entry_type ${BOTH_TYPES} NOT NULL`);
  await sql(
    `UPDATE centring_entry_lines l JOIN centring_entries e ON e.id = l.entry_id
        SET l.received_quantity = l.quantity, l.received_amount = l.amount
      WHERE e.entry_type = 'transfer'`
  );
  await sql(
    `UPDATE centring_entries
        SET entry_type = 'dispatch', dispatch_status = 'received', received_date = entry_date, received_at = created_at, received_by = created_by
      WHERE entry_type = 'transfer'`
  );
  // Damaged or scrapped material becomes scrap, worth nothing as scrap since no value was recorded.
  await sql(
    `UPDATE centring_entry_lines l JOIN centring_entries e ON e.id = l.entry_id
        SET l.scrap_value = 0
      WHERE e.entry_type = 'adjustment' AND e.reason IN ('Damaged', 'Scrapped')`
  );
  await sql("UPDATE centring_entries SET entry_type = 'scrap', reason = NULL, scrap_value = 0 WHERE entry_type = 'adjustment' AND reason IN ('Damaged', 'Scrapped')");
  await sql(`ALTER TABLE centring_entries MODIFY entry_type ${NEW_TYPES} NOT NULL`);

  await queryInterface.removeColumn('centring_entries', 'purpose');
  await queryInterface.removeColumn('centring_entries', 'issued_to');

  // Access choices for the removed actions no longer mean anything.
  for (const table of ['role_permissions', 'user_permissions']) {
    await sql(`DELETE FROM ${table} WHERE resource = 'CENTRING' AND action IN ('ISSUE', 'TRANSFER')`);
  }
}

// Dispatches go back to transfers (as if all of each had arrived), scrap to "Scrapped" adjustments, and found-missing
// adjustments are removed with the dispatch details. In-transit and cancelled dispatches cannot be transfers and are
// removed.
async function down({ context: queryInterface }) {
  const sql = (text) => queryInterface.sequelize.query(text);
  await sql(`ALTER TABLE centring_entries MODIFY entry_type ${BOTH_TYPES} NOT NULL`);
  await sql("DELETE l FROM centring_entry_lines l JOIN centring_entries e ON e.id = l.entry_id WHERE e.related_entry_id IS NOT NULL OR (e.entry_type = 'dispatch' AND e.dispatch_status <> 'received')");
  await sql("DELETE FROM centring_entries WHERE related_entry_id IS NOT NULL");
  await sql("DELETE FROM centring_entries WHERE entry_type = 'dispatch' AND dispatch_status <> 'received'");
  await sql("UPDATE centring_entries SET entry_type = 'transfer' WHERE entry_type = 'dispatch'");
  await sql("UPDATE centring_entries SET entry_type = 'adjustment', reason = 'Scrapped' WHERE entry_type = 'scrap'");
  await sql(`ALTER TABLE centring_entries MODIFY entry_type ${OLD_TYPES} NOT NULL`);

  await queryInterface.addColumn('centring_entries', 'purpose', { type: DataTypes.STRING(255), allowNull: true, after: 'reason' });
  await queryInterface.addColumn('centring_entries', 'issued_to', { type: DataTypes.STRING(150), allowNull: true, after: 'purpose' });

  for (const column of ['received_quantity', 'received_amount', 'shortage_note', 'scrap_value']) await queryInterface.removeColumn('centring_entry_lines', column);
  await queryInterface.removeIndex('centring_entries', 'idx_centring_entries_dispatch_status');
  for (const name of ['fk_centring_entries_vehicle', 'fk_centring_entries_received_by', 'fk_centring_entries_cancelled_by', 'fk_centring_entries_related']) {
    await queryInterface.removeConstraint('centring_entries', name);
  }
  for (const column of [
    'dispatch_status',
    'vehicle_id',
    'vehicle_number',
    'driver_name',
    'received_date',
    'received_at',
    'received_by',
    'receive_remarks',
    'cancelled_at',
    'cancelled_by',
    'related_entry_id',
    'scrap_value',
  ]) {
    await queryInterface.removeColumn('centring_entries', column);
  }
}

module.exports = { up, down };
