const express = require('express');
const itemCategoryController = require('../controllers/itemCategory.controller');
const { authenticated, requirePermission, requireFeature } = require('../middleware/authorize');
const { validateIdParam } = require('../middleware/idParam');

const router = express.Router();

router.use(authenticated, requireFeature('inventory'));
router.param('id', validateIdParam('Item category not found'));

router.get('/', requirePermission('ITEM_CATEGORY', 'READ'), itemCategoryController.list);

router.post('/', requirePermission('ITEM_CATEGORY', 'CREATE'), itemCategoryController.create);

router.get('/:id', requirePermission('ITEM_CATEGORY', 'READ'), itemCategoryController.get);

router.put('/:id', requirePermission('ITEM_CATEGORY', 'UPDATE'), itemCategoryController.update);

router.delete('/:id', requirePermission('ITEM_CATEGORY', 'DELETE'), itemCategoryController.remove);

router.post('/:id/restore', requirePermission('ITEM_CATEGORY', 'RESTORE'), itemCategoryController.restore);

module.exports = router;
