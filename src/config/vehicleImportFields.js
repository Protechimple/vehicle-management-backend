const Vehicle = require('../models/Vehicle');
const { COMPLIANCE_IMPORT_FIELDS } = require('./importComplianceFields');

// The one description of the vehicle import sheet. The template, the parser and the preview are all built from it,
// so a field added here appears in the downloaded template and is read from uploaded sheets with no other change.
//
//   key       stable name, also accepted as a column header
//   header    the column header in the template
//   path      where the value goes in the vehicle payload (dots for nesting)
//   kind      text | number | enum | date | site
//   required  true: the column must exist and every row needs a value
//             'LIGHT' / 'HEAVY': needed only for that vehicle type (checked per row)
//   options   the allowed values of an enum
//   help      shown as the header note and on the Instructions sheet

const VEHICLE_IMPORT_FIELDS = Object.freeze([
  { key: 'registrationNumber', header: 'Registration number', path: 'registrationNumber', kind: 'text', required: true, max: 32, help: 'e.g. MH-12 AB 1234. Must not already exist.' },
  { key: 'type', header: 'Type', path: 'type', kind: 'enum', required: true, options: Vehicle.TYPES, help: `${Vehicle.TYPES.join(' or ')}. ${Vehicle.HOURS_BASED_TYPE} is tracked in hours, the other in KM.` },
  { key: 'fuelType', header: 'Fuel type', path: 'fuelType', kind: 'enum', required: true, options: Vehicle.FUEL_TYPES, help: Vehicle.FUEL_TYPES.join(', ') },
  { key: 'modelNumber', header: 'Model number', path: 'modelNumber', kind: 'text', required: false, max: 100, help: 'Optional.' },
  { key: 'chassisNumber', header: 'Chassis number', path: 'chassisNumber', kind: 'text', required: false, max: 100, help: 'Optional. Must not already exist.' },
  { key: 'year', header: 'Year', path: 'year', kind: 'number', required: false, help: 'Optional. Year of manufacture, e.g. 2021.' },
  { key: 'site', header: 'Site', path: 'currentSiteId', kind: 'site', required: false, help: 'Site name, as listed in the dropdown. Leave blank to keep it unassigned (Admin only).' },

  { key: 'currentKM', header: 'Current KM', path: 'currentKM', kind: 'number', required: 'LIGHT', help: 'Light Vehicle only. Odometer reading now.' },
  { key: 'serviceIntervalKM', header: 'Service interval (KM)', path: 'serviceIntervalKM', kind: 'number', required: 'LIGHT', help: 'Light Vehicle only. KM between services.' },
  { key: 'currentHours', header: 'Current hours', path: 'currentHours', kind: 'number', required: 'HEAVY', help: 'Heavy Vehicle only. Hour meter reading now.' },
  { key: 'serviceIntervalHours', header: 'Service interval (hours)', path: 'serviceIntervalHours', kind: 'number', required: 'HEAVY', help: 'Heavy Vehicle only. Hours between services.' },

  ...COMPLIANCE_IMPORT_FIELDS,
]);

const MAX_IMPORT_ROWS = 500;

module.exports = { VEHICLE_IMPORT_FIELDS, MAX_IMPORT_ROWS };
