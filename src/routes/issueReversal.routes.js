const express = require('express');
const issueReversalController = require('../controllers/issueReversal.controller');
const { authenticated, requirePermission, requireFeature } = require('../middleware/authorize');
const { validateIdParam } = require('../middleware/idParam');

const router = express.Router();

router.use(authenticated, requireFeature('inventory'));
router.param('id', validateIdParam('Issue reversal not found'));

router.post('/', requirePermission('ASSET_ISSUE', 'REVERSE'), issueReversalController.create);

router.get('/:id', requirePermission('ASSET_ISSUE', 'READ'), issueReversalController.get);

module.exports = router;
