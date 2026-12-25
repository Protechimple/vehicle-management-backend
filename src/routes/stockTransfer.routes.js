const express = require('express');
const stockTransferController = require('../controllers/stockTransfer.controller');
const { authenticated, requirePermission, requireFeature } = require('../middleware/authorize');
const { validateIdParam } = require('../middleware/idParam');

const router = express.Router();

router.use(authenticated, requireFeature('inventory'));
router.param('id', validateIdParam('Stock transfer not found'));

router.get('/', requirePermission('STOCK_TRANSFER', 'READ'), stockTransferController.list);

router.post('/', requirePermission('STOCK_TRANSFER', 'CREATE'), stockTransferController.create);

router.get('/:id', requirePermission('STOCK_TRANSFER', 'READ'), stockTransferController.get);

router.post(
  '/:id/receive',
  requirePermission('STOCK_TRANSFER', 'RECEIVE'),
  stockTransferController.receive
);

// A transfer still in transit can be cancelled: its stock goes back to the sending site at the same cost.
router.post('/:id/cancel', requirePermission('STOCK_TRANSFER', 'CREATE'), stockTransferController.cancel);

module.exports = router;
