const express = require('express');
const siteController = require('../controllers/site.controller');
const { authenticated, requirePermission } = require('../middleware/authorize');
const { validateIdParam } = require('../middleware/idParam');

const router = express.Router();

router.use(authenticated);
router.param('id', validateIdParam('Site not found'));

router.get('/', requirePermission('SITE', 'READ'), siteController.list);

router.post('/', requirePermission('SITE', 'CREATE'), siteController.create);

router.get('/:id', requirePermission('SITE', 'READ'), siteController.get);

router.get('/:id/assets', requirePermission('SITE', 'READ'), siteController.assets);

router.get('/:id/dependencies', requirePermission('SITE', 'DELETE'), siteController.dependencies);

router.put('/:id',requirePermission('SITE', 'UPDATE'), siteController.update);

router.delete('/:id', requirePermission('SITE', 'DELETE'), siteController.remove);

router.post('/:id/restore', requirePermission('SITE', 'RESTORE'), siteController.restore);

module.exports = router;
