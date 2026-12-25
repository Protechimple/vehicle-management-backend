const express = require('express');
const stockAdjustmentController = require('../controllers/stockAdjustment.controller');
const { authenticated, requirePermission, requireFeature } = require('../middleware/authorize');
const { validateIdParam } = require('../middleware/idParam');

const router = express.Router();

router.use(authenticated, requireFeature('inventory'));
router.param('id', validateIdParam('Stock adjustment not found'));

router.get('/', requirePermission('STOCK_ADJUSTMENT', 'READ'), stockAdjustmentController.list);

router.post('/', requirePermission('STOCK_ADJUSTMENT', 'CREATE'), stockAdjustmentController.create);

router.get('/:id', requirePermission('STOCK_ADJUSTMENT', 'READ'), stockAdjustmentController.get);

module.exports = router;
