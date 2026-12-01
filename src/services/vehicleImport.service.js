const { Vehicle, Machinery } = require('../models');
const { VEHICLE_IMPORT_FIELDS, MAX_IMPORT_ROWS } = require('../config/vehicleImportFields');
const { createAssetImporter, identity } = require('./assetImport.service');
const { validateVehicleCandidate, insertVehicle } = require('./vehicle.service');

// Like assetIdentifier.service, registration numbers are unique across vehicles, and chassis numbers across
// every vehicle's chassis and every machine's serial number, in all organisations.
async function findTaken(inputs) {
  const registrations = [...new Set(inputs.map((input) => input.registrationNumber).filter(Boolean))];
  const chassis = [...new Set(inputs.map((input) => input.chassisNumber).filter(Boolean))];

  const [byRegistration, vehiclesByChassis, machinesBySerial] = await Promise.all([
    registrations.length
      ? Vehicle.findAll({ where: { registrationNumber: registrations }, attributes: ['registrationNumber'] })
      : [],
    chassis.length ? Vehicle.findAll({ where: { chassisNumber: chassis }, attributes: ['chassisNumber'] }) : [],
    chassis.length ? Machinery.findAll({ where: { serialNumber: chassis }, attributes: ['serialNumber'] }) : [],
  ]);

  return [
    {
      field: 'registrationNumber',
      values: new Set(byRegistration.map((v) => identity(v.registrationNumber))),
      message: 'This registration number is already in use by another asset',
    },
    {
      field: 'chassisNumber',
      values: new Set([
        ...vehiclesByChassis.map((v) => identity(v.chassisNumber)),
        ...machinesBySerial.map((m) => identity(m.serialNumber)),
      ]),
      message: 'This chassis number is already in use by another asset',
    },
  ];
}

const importer = createAssetImporter({
  fields: VEHICLE_IMPORT_FIELDS,
  maxRows: MAX_IMPORT_ROWS,
  sheetName: 'Vehicles',
  noun: { one: 'vehicle', many: 'vehicles' },
  requiredLabels: { LIGHT: 'Light Vehicle', HEAVY: 'Heavy Vehicle' },
  notes: ['Documents (RC, PUC, …) and photos are uploaded on each vehicle’s page after the import.'],
  validateCandidate: validateVehicleCandidate,
  uniqueFields: [
    { field: 'registrationNumber', label: 'Registration number' },
    { field: 'chassisNumber', label: 'Chassis number' },
  ],
  findTaken,
  insert: insertVehicle,
  summarize: (vehicle) => ({ id: vehicle.id, assetId: vehicle.assetId, registrationNumber: vehicle.registrationNumber }),
});

async function commitImport(options) {
  const result = await importer.commitImport(options);
  if (!result.ok) return result;
  return { ok: true, created: result.created, vehicles: result.records };
}

module.exports = { buildTemplate: importer.buildTemplate, previewImport: importer.previewImport, commitImport };
