const express = require('express');
const siteFuelStockController = require('../controllers/siteFuelStock.controller');
const { authenticated, requirePermission, requireFeature } = require('../middleware/authorize');

const router = express.Router();

router.use(authenticated, requireFeature('fuel'));

router.get('/', requirePermission('FUEL_STOCK', 'READ'), siteFuelStockController.list);

router.get('/ledger', requirePermission('FUEL_STOCK', 'READ'), siteFuelStockController.ledger);

// Dip test: set a site's fuel stock to the litres measured.
router.post('/adjustments', requirePermission('FUEL_STOCK', 'ADJUST'), siteFuelStockController.adjust);

module.exports = router;
