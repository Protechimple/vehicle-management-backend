const { DataTypes } = require('sequelize');

// Centring issue and return (2026-12-02): at a site, material is issued from the site's store to the workers for a
// piece of work, and what comes back is returned to the same store.
//   issue  — out of the site's store to the workers, for a purpose (e.g. "Slab – 3rd floor"), optionally to a person
//   return — back from the workers against one issue (related_entry_id). Its line quantity is everything that came off
//            the workers' hands; of that, damaged_quantity was scrapped and lost_quantity written off as lost by
//            entries linked to the return.
// Material with the workers still belongs to the site: issue and return move it between the store and the workers and
// never change what the site holds or its value. Nothing already saved changes.

const BEFORE = "ENUM('purchase', 'dispatch', 'scrap', 'adjustment')";
const AFTER = "ENUM('purchase', 'dispatch', 'scrap', 'adjustment', 'issue', 'return')";

async function up({ context: queryInterface }) {
  await queryInterface.sequelize.query(`ALTER TABLE centring_entries MODIFY entry_type ${AFTER} NOT NULL`);
  await queryInterface.addColumn('centring_entries', 'purpose', { type: DataTypes.STRING(255), allowNull: true, after: 'reason' });
  await queryInterface.addColumn('centring_entries', 'issued_to', { type: DataTypes.STRING(150), allowNull: true, after: 'purpose' });
  await queryInterface.addColumn('centring_entry_lines', 'damaged_quantity', { type: DataTypes.DECIMAL(14, 3), allowNull: true, after: 'scrap_value' });
  await queryInterface.addColumn('centring_entry_lines', 'lost_quantity', { type: DataTypes.DECIMAL(14, 3), allowNull: true, after: 'damaged_quantity' });
}

// Issues and returns cannot exist without their type, so they are removed (with the scrap and losses made by returns).
async function down({ context: queryInterface }) {
  const sql = (text) => queryInterface.sequelize.query(text);
  await sql(
    `DELETE l FROM centring_entry_lines l JOIN centring_entries e ON e.id = l.entry_id
      LEFT JOIN centring_entries r ON r.id = e.related_entry_id
     WHERE e.entry_type IN ('issue', 'return') OR r.entry_type = 'return'`
  );
  await sql("DELETE e FROM centring_entries e JOIN centring_entries r ON r.id = e.related_entry_id WHERE r.entry_type = 'return'");
  await sql("DELETE FROM centring_entries WHERE entry_type = 'return'");
  await sql("DELETE FROM centring_entries WHERE entry_type = 'issue'");
  await sql(`ALTER TABLE centring_entries MODIFY entry_type ${BEFORE} NOT NULL`);
  await queryInterface.removeColumn('centring_entry_lines', 'lost_quantity');
  await queryInterface.removeColumn('centring_entry_lines', 'damaged_quantity');
  await queryInterface.removeColumn('centring_entries', 'issued_to');
  await queryInterface.removeColumn('centring_entries', 'purpose');
}

module.exports = { up, down };
