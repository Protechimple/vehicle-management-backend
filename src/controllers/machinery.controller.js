const machineryService = require('../services/machinery.service');
const machineryImportService = require('../services/machineryImport.service');
const { AssetDocument } = require('../models');

function readAssetDocumentFiles(files) {
  const result = {};
  for (const docType of AssetDocument.DOC_TYPES) {
    result[docType] = files?.[docType]?.[0];
  }
  return result;
}

async function list(req, res) {
  const response = await machineryService.listMachinery({ tenantId: req.auth.tenantId, auth: req.auth, query: req.query });
  res.status(200).json({ ...response, message: 'Machinery retrieved' });
}

async function get(req, res) {
  const data = await machineryService.getMachine({ tenantId: req.auth.tenantId, auth: req.auth, id: req.params.id });
  res.status(200).json({ data, message: 'Machine retrieved' });
}

async function create(req, res) {
  const data = await machineryService.createMachine({
    tenantId: req.auth.tenantId, auth: req.auth,
    actingUserId: req.auth.userId,
    payload: req.body ?? {},
    files: readAssetDocumentFiles(req.files),
  });
  res.status(201).json({ data, message: 'Machine created' });
}

async function update(req, res) {
  const data = await machineryService.updateMachine({
    tenantId: req.auth.tenantId, auth: req.auth,
    actingUserId: req.auth.userId,
    id: req.params.id,
    payload: req.body ?? {},
  });
  res.status(200).json({ data, message: 'Machine updated' });
}

async function remove(req, res) {
  const data = await machineryService.deleteMachine({
    tenantId: req.auth.tenantId, auth: req.auth,
    actingUserId: req.auth.userId,
    id: req.params.id,
    confirmation: req.body?.confirmation,
  });
  res.status(200).json({ data, message: 'Machine archived successfully' });
}

async function restore(req, res) {
  const data = await machineryService.restoreMachine({
    tenantId: req.auth.tenantId, auth: req.auth,
    actingUserId: req.auth.userId,
    id: req.params.id,
  });
  res.status(200).json({ data, message: 'Machine restored successfully' });
}

async function history(req, res) {
  const data = await machineryService.getMachineHistory({ tenantId: req.auth.tenantId, auth: req.auth, id: req.params.id });
  res.status(200).json({ data, message: 'Machine history retrieved' });
}

async function rcplAvailability(req, res) {
  const data = await machineryService.checkRcplAvailability({ tenantId: req.auth.tenantId, query: req.query });
  res.status(200).json({ data, message: data.available ? 'RCPL is available' : 'RCPL is already in use' });
}

async function costs(req, res) {
  const data = await machineryService.getMachineCosts({ tenantId: req.auth.tenantId, auth: req.auth, id: req.params.id });
  res.status(200).json({ data, message: 'Machine costs retrieved' });
}

async function importTemplate(req, res) {
  const buffer = await machineryImportService.buildTemplate({ tenantId: req.auth.tenantId, auth: req.auth });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="machinery-import-template.xlsx"');
  res.status(200).send(Buffer.from(buffer));
}

async function importPreview(req, res) {
  const data = await machineryImportService.previewImport({ tenantId: req.auth.tenantId, auth: req.auth, file: req.file });
  res.status(200).json({ data, message: 'Sheet checked' });
}

async function importCommit(req, res) {
  const result = await machineryImportService.commitImport({
    tenantId: req.auth.tenantId,
    auth: req.auth,
    actingUserId: req.auth.userId,
    file: req.file,
  });
  if (!result.ok) {
    return res.status(400).json({
      error: `${result.preview.summary.invalid} row(s) have errors. Nothing was imported.`,
      data: result.preview,
    });
  }
  return res.status(201).json({
    data: { created: result.created, machinery: result.machinery },
    message: `${result.created} machine(s) imported`,
  });
}

module.exports = {
  list,
  get,
  create,
  update,
  remove,
  restore,
  history,
  rcplAvailability,
  costs,
  importTemplate,
  importPreview,
  importCommit,
};
