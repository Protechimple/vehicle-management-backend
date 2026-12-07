// Site names are unique within an organisation (2026-12-07), archived sites included, so a restore can never bring
// back a second site of the same name. The column's collation (utf8mb4_unicode_ci) ignores case and trailing spaces,
// so "D-mart" and "d-mart" count as the same name. The service checks first to give a clear message; this index is
// what stops two saves at the same moment.

const INDEX = 'uq_sites_tenant_name';

async function up({ context: queryInterface }) {
  const [clashes] = await queryInterface.sequelize.query(
    `SELECT tenant_id, MIN(name) AS name, COUNT(*) AS total
       FROM sites
      GROUP BY tenant_id, name
     HAVING COUNT(*) > 1`
  );
  if (clashes.length > 0) {
    const list = clashes.map((c) => `"${c.name}" (${c.total} sites, organisation ${c.tenant_id})`).join('; ');
    throw new Error(`Some site names are used more than once: ${list}. Rename them so each is unique, then run the migration again.`);
  }

  await queryInterface.addConstraint('sites', { type: 'unique', fields: ['tenant_id', 'name'], name: INDEX });
}

async function down({ context: queryInterface }) {
  await queryInterface.removeConstraint('sites', INDEX);
}

module.exports = { up, down };
