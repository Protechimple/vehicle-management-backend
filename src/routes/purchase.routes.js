const express = require('express');
const purchaseController = require('../controllers/purchase.controller');
const { authenticated, requirePermission, requireFeature } = require('../middleware/authorize');
const { validateIdParam } = require('../middleware/idParam');

const router = express.Router();

router.use(authenticated, requireFeature('inventory'));
router.param('id', validateIdParam('Purchase not found'));

router.get('/', requirePermission('PURCHASE', 'READ'), purchaseController.list);

router.post('/', requirePermission('PURCHASE', 'CREATE'), purchaseController.create);

router.get('/:id', requirePermission('PURCHASE', 'READ'), purchaseController.get);

router.put('/:id', requirePermission('PURCHASE', 'UPDATE'), purchaseController.update);

router.post('/:id/receive', requirePermission('PURCHASE', 'RECEIVE'), purchaseController.receive);

// The rest of a partly received purchase will not come: it is closed, with the reason.
router.post('/:id/close', requirePermission('PURCHASE', 'RECEIVE'), purchaseController.close);

module.exports = router;
