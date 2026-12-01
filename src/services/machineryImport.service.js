const { Vehicle, Machinery } = require('../models');
const AppError = require('../utils/AppError');
const { MACHINERY_IMPORT_FIELDS, MAX_MACHINERY_IMPORT_ROWS } = require('../config/machineryImportFields');
const { createAssetImporter, identity } = require('./assetImport.service');
const { validateMachineryCandidate, insertMachine } = require('./machinery.service');
const { isRcplCollision, RCPL_TAKEN_MESSAGE } = require('./assetIdentifier.service');

// Same wording as the machinery form (assertChassisNumberAvailable), which labels serialNumber "Chassis number".
const SERIAL_TAKEN_MESSAGE = 'This chassis number is already in use by another asset';

// Same rules as the machinery form: an RCPL is unique within the organisation; a chassis (serial) number is unique across
// every machine's serial and every vehicle's chassis number, in all organisations (see assetIdentifier.service).
async function findTaken(inputs, { tenantId }) {
  const rcpls = [...new Set(inputs.map((input) => input.rcpl).filter(Boolean))];
  const serials = [...new Set(inputs.map((input) => input.serialNumber).filter(Boolean))];

  const [byRcpl, machinesBySerial, vehiclesByChassis] = await Promise.all([
    rcpls.length ? Machinery.findAll({ where: { tenantId, rcpl: rcpls }, attributes: ['rcpl'] }) : [],
    serials.length ? Machinery.findAll({ where: { serialNumber: serials }, attributes: ['serialNumber'] }) : [],
    serials.length ? Vehicle.findAll({ where: { chassisNumber: serials }, attributes: ['chassisNumber'] }) : [],
  ]);

  return [
    { field: 'rcpl', values: new Set(byRcpl.map((m) => identity(m.rcpl))), message: RCPL_TAKEN_MESSAGE },
    {
      field: 'serialNumber',
      values: new Set([
        ...machinesBySerial.map((m) => identity(m.serialNumber)),
        ...vehiclesByChassis.map((v) => identity(v.chassisNumber)),
      ]),
      message: SERIAL_TAKEN_MESSAGE,
    },
  ];
}

const importer = createAssetImporter({
  fields: MACHINERY_IMPORT_FIELDS,
  maxRows: MAX_MACHINERY_IMPORT_ROWS,
  sheetName: 'Machinery',
  noun: { one: 'machine', many: 'machines' },
  notes: ['Documents and photos are uploaded on each machine’s page after the import.'],
  validateCandidate: validateMachineryCandidate,
  uniqueFields: [
    { field: 'rcpl', label: 'RCPL' },
    { field: 'serialNumber', label: 'Chassis number' },
  ],
  findTaken,
  insert: insertMachine,
  summarize: (machine) => ({ id: machine.id, assetId: machine.assetId, rcpl: machine.rcpl, name: machine.name }),
});

async function commitImport(options) {
  try {
    const result = await importer.commitImport(options);
    if (!result.ok) return result;
    return { ok: true, created: result.created, machinery: result.records };
  } catch (error) {
    // Someone saved the same RCPL between the check and the save: the whole import is rolled back.
    if (isRcplCollision(error)) throw AppError.conflict(`${RCPL_TAKEN_MESSAGE}. Nothing was imported; check the sheet again.`);
    throw error;
  }
}

module.exports = { buildTemplate: importer.buildTemplate, previewImport: importer.previewImport, commitImport };
