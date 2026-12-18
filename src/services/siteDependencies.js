const { QueryTypes } = require('sequelize');

const { sequelize } = require('../config/database');

// The module (as named in the sidebar) that each site-linked table belongs to, in sidebar order.
const MODULE_ORDER = [
  'Asset Management',
  'Maintenance',
  'Compliance',
  'Fuel',
  'AdBlue',
  'Tyres',
  'Batteries',
  'Centring Inventory',
  'Driver Management',
  'Inventory',
  'Administration',
];

const MODULE_OF_TABLE = {
  vehicles: 'Asset Management',
  machinery: 'Asset Management',
  site_assignments: 'Asset Management',
  maintenance: 'Maintenance',
  fuel_transactions: 'Fuel',
  fuel_collections: 'Fuel',
  fuel_stock_ledger: 'Fuel',
  fuel_stock_adjustments: 'Fuel',
  site_fuel_stocks: 'Fuel',
  external_fuel_entries: 'Fuel',
  adblue_purchases: 'AdBlue',
  adblue_fillings: 'AdBlue',
  tyres: 'Tyres',
  tyre_purchases: 'Tyres',
  tyre_transfers: 'Tyres',
  tyre_events: 'Tyres',
  batteries: 'Batteries',
  battery_events: 'Batteries',
  centring_entries: 'Centring Inventory',
  centring_batch_moves: 'Centring Inventory',
  drivers: 'Driver Management',
  driver_assignments: 'Driver Management',
  driver_attendance: 'Driver Management',
  driver_advances: 'Driver Management',
  driver_salary_payments: 'Driver Management',
  purchases: 'Inventory',
  inventory_transactions: 'Inventory',
  asset_issues: 'Inventory',
  stock_balances: 'Inventory',
  stock_batches: 'Inventory',
  stock_adjustments: 'Inventory',
  stock_transfers: 'Inventory',
  users: 'Administration',
  user_sites: 'Administration',
};

// A table added later and not mapped above still blocks the delete; it is reported under this name.
const UNMAPPED_MODULE = 'Other records';

let referencesPromise = null;

// Every column that points at sites.id, read from the database's own foreign keys, so a table added later is
// checked without anyone remembering to list it here. Read once per process.
function siteReferences() {
  if (!referencesPromise) {
    referencesPromise = sequelize
      .query(
        `SELECT TABLE_NAME AS tableName, COLUMN_NAME AS columnName
           FROM information_schema.KEY_COLUMN_USAGE
          WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME = 'sites' AND REFERENCED_COLUMN_NAME = 'id'
          ORDER BY TABLE_NAME, COLUMN_NAME`,
        { type: QueryTypes.SELECT }
      )
      .then((rows) => {
        const byTable = new Map();
        for (const { tableName, columnName } of rows) {
          byTable.set(tableName, [...(byTable.get(tableName) ?? []), columnName]);
        }
        return [...byTable].map(([table, columns]) => ({ table, columns }));
      })
      .catch((error) => {
        referencesPromise = null;
        throw error;
      });
  }
  return referencesPromise;
}

const quote = (name) => `\`${name.replaceAll('`', '``')}\``;

function moduleRank(name) {
  const index = MODULE_ORDER.indexOf(name);
  return index === -1 ? MODULE_ORDER.length : index;
}

// The modules that still hold records for this site, by name, in sidebar order. Empty means it can be deleted.
async function findSiteDependencies(siteId, { transaction } = {}) {
  const references = await siteReferences();
  if (references.length === 0) return [];

  const sql = references
    .map(
      ({ table, columns }) =>
        `SELECT ${sequelize.escape(table)} AS tableName, EXISTS(SELECT 1 FROM ${quote(table)} WHERE ${columns
          .map((column) => `${quote(column)} = :siteId`)
          .join(' OR ')}) AS used`
    )
    .join(' UNION ALL ');
  const rows = await sequelize.query(sql, { replacements: { siteId }, type: QueryTypes.SELECT, transaction });

  const modules = new Set(
    rows.filter((row) => Number(row.used) === 1).map((row) => MODULE_OF_TABLE[row.tableName] ?? UNMAPPED_MODULE)
  );
  return [...modules].sort((a, b) => moduleRank(a) - moduleRank(b));
}

function describeDependencies(modules) {
  return modules.join(', ');
}

module.exports = { findSiteDependencies, describeDependencies };
