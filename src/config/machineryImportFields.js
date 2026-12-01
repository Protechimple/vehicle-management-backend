const Machinery = require('../models/Machinery');
const { COMPLIANCE_IMPORT_FIELDS } = require('./importComplianceFields');

// The one description of the machinery import sheet. The template, the parser and the preview are all built from it.
// Field format: see vehicleImportFields.js.

const MACHINERY_IMPORT_FIELDS = Object.freeze([
  { key: 'rcpl', header: 'RCPL', path: 'rcpl', kind: 'text', required: true, max: 32, help: 'Unique for each machine in your organisation. Saved in capital letters.' },
  { key: 'name', header: 'Machinery name', path: 'name', kind: 'text', required: false, max: 150, help: 'Optional. e.g. JCB 3DX – Yard 2.' },
  { key: 'type', header: 'Type', path: 'type', kind: 'text', required: true, max: 100, help: 'e.g. Excavator, Crane, Loader.' },
  { key: 'fuelType', header: 'Fuel type', path: 'fuelType', kind: 'enum', required: true, options: Machinery.FUEL_TYPES, help: Machinery.FUEL_TYPES.join(', ') },
  { key: 'modelNumber', header: 'Model number', path: 'modelNumber', kind: 'text', required: false, max: 100, help: 'Optional.' },
  { key: 'serialNumber', header: 'Chassis number', path: 'serialNumber', kind: 'text', required: false, max: 100, help: 'Optional. Must not already be used by any vehicle or machine.' },
  { key: 'year', header: 'Year', path: 'year', kind: 'number', required: false, help: 'Optional. Year of manufacture, e.g. 2021.' },
  { key: 'site', header: 'Site', path: 'currentSiteId', kind: 'site', required: false, help: 'Site name, as listed in the dropdown. Leave blank to keep it unassigned (Admin only).' },
  { key: 'currentHours', header: 'Current hours', path: 'currentHours', kind: 'number', required: true, help: 'Hour meter reading now.' },
  { key: 'serviceIntervalHours', header: 'Service interval (hours)', path: 'serviceIntervalHours', kind: 'number', required: true, help: 'Hours between services.' },

  ...COMPLIANCE_IMPORT_FIELDS,
]);

const MAX_MACHINERY_IMPORT_ROWS = 500;

module.exports = { MACHINERY_IMPORT_FIELDS, MAX_MACHINERY_IMPORT_ROWS };
