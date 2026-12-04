const { DataTypes } = require('sequelize');

// Material used up at work (2026-12-03). Not everything issued to the workers comes back: cement, binding wire and the
// like are consumed. On a return, the site now also says how much of each item was used up (used_quantity); that part
// leaves the site's store by a "consume" entry linked to the return, valued at the site's average rate like scrap or a
// loss. Nothing already saved changes.

const BEFORE = "ENUM('purchase', 'dispatch', 'scrap', 'adjustment', 'issue', 'return')";
const AFTER = "ENUM('purchase', 'dispatch', 'scrap', 'adjustment', 'issue', 'return', 'consume')";

async function up({ context: queryInterface }) {
  await queryInterface.sequelize.query(`ALTER TABLE centring_entries MODIFY entry_type ${AFTER} NOT NULL`);
  await queryInterface.addColumn('centring_entry_lines', 'used_quantity', { type: DataTypes.DECIMAL(14, 3), allowNull: true, after: 'lost_quantity' });
}

// "Used" entries cannot exist without their type, so they are removed; the returns that made them keep their quantity.
async function down({ context: queryInterface }) {
  const sql = (text) => queryInterface.sequelize.query(text);
  await sql("DELETE l FROM centring_entry_lines l JOIN centring_entries e ON e.id = l.entry_id WHERE e.entry_type = 'consume'");
  await sql("DELETE FROM centring_entries WHERE entry_type = 'consume'");
  await sql(`ALTER TABLE centring_entries MODIFY entry_type ${BEFORE} NOT NULL`);
  await queryInterface.removeColumn('centring_entry_lines', 'used_quantity');
}

module.exports = { up, down };
