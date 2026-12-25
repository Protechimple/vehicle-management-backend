const express = require('express');
const machineryController = require('../controllers/machinery.controller');
const { authenticated, requirePermission, requireAnyPermission, ASSET_LOOKUP, requireFeature } = require('../middleware/authorize');
const { validateIdParam } = require('../middleware/idParam');
const { uploadAssetCreationDocuments, uploadImportSheet } = require('../middleware/upload');

const router = express.Router();

router.use(authenticated, requireFeature('machinery'));
router.param('id', validateIdParam('Machinery not found'));

router.get('/', requireAnyPermission([['MACHINERY', 'READ'], ...ASSET_LOOKUP]), machineryController.list);

router.get('/rcpl-availability', requirePermission('MACHINERY', 'READ'), machineryController.rcplAvailability);

// Bulk import. Declared before /:id so "import" is not read as a machine id.
router.get('/import/template', requirePermission('MACHINERY', 'CREATE'), machineryController.importTemplate);
router.post('/import/preview', requirePermission('MACHINERY', 'CREATE'), uploadImportSheet, machineryController.importPreview);
router.post('/import', requirePermission('MACHINERY', 'CREATE'), uploadImportSheet, machineryController.importCommit);

router.post(
  '/',
  requirePermission('MACHINERY', 'CREATE'),
  uploadAssetCreationDocuments,
  machineryController.create
);

router.get('/:id', requirePermission('MACHINERY', 'READ'), machineryController.get);

router.put('/:id', requirePermission('MACHINERY', 'UPDATE'), machineryController.update);

router.delete('/:id', requirePermission('MACHINERY', 'DELETE'), machineryController.remove);

router.post('/:id/restore', requirePermission('MACHINERY', 'RESTORE'), machineryController.restore);

router.get('/:id/history', requirePermission('MACHINERY', 'READ'), machineryController.history);

router.get('/:id/costs', requirePermission('MACHINERY', 'READ'), machineryController.costs);

module.exports = router;
