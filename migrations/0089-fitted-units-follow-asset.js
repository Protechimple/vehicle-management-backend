// Tyres and batteries fitted on a vehicle or machine are at the asset's site (2026-11-28). Before this, a fitted unit kept
// the site it was fitted at when its asset later moved, so site reports counted it at the old site. From now on the site
// assignment moves them with the asset; this corrects the units that were already left behind.

const FIX = (table) => `
  UPDATE ${table} x
  LEFT JOIN vehicles v ON x.asset_type = 'VEHICLE' AND v.tenant_id = x.tenant_id AND v.asset_id = x.asset_id
  LEFT JOIN machinery mc ON x.asset_type = 'MACHINERY' AND mc.tenant_id = x.tenant_id AND mc.asset_id = x.asset_id
  SET x.site_id = COALESCE(v.current_site_id, mc.current_site_id)
  WHERE x.asset_id IS NOT NULL
    AND COALESCE(v.current_site_id, mc.current_site_id) IS NOT NULL
    AND x.site_id <> COALESCE(v.current_site_id, mc.current_site_id)`;

async function up({ context: queryInterface }) {
  await queryInterface.sequelize.query(FIX('tyres'));
  await queryInterface.sequelize.query(FIX('batteries'));
}

// The old (wrong) sites are not kept, and nothing depends on them.
async function down() {}

module.exports = { up, down };
