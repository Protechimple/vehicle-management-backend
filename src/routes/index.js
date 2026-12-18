const express = require('express');
const authRoutes = require('./auth.routes');
const platformRoutes = require('./platform.routes');
const userRoutes = require('./user.routes');
const accessRoutes = require('./access.routes');
const vehicleRoutes = require('./vehicle.routes');
const machineryRoutes = require('./machinery.routes');
const siteRoutes = require('./site.routes');
const complianceRoutes = require('./complianceDocument.routes');
const assetDocumentRoutes = require('./assetDocument.routes');
const assetPhotoRoutes = require('./assetPhoto.routes');
const siteAssignmentRoutes = require('./siteAssignment.routes');
const itemCategoryRoutes = require('./itemCategory.routes');
const unitOfMeasureRoutes = require('./unitOfMeasure.routes');
const itemRoutes = require('./item.routes');
const supplierRoutes = require('./supplier.routes');
const purchaseRoutes = require('./purchase.routes');
const stockRoutes = require('./stock.routes');
const assetIssueRoutes = require('./assetIssue.routes');
const issueReversalRoutes = require('./issueReversal.routes');
const stockAdjustmentRoutes = require('./stockAdjustment.routes');
const stockTransferRoutes = require('./stockTransfer.routes');
const fuelTransactionRoutes = require('./fuelTransaction.routes');
const fuelStationRoutes = require('./fuelStation.routes');
const fuelCollectionRoutes = require('./fuelCollection.routes');
const siteFuelStockRoutes = require('./siteFuelStock.routes');
const fuelReportRoutes = require('./fuelReport.routes');
const externalFuelRoutes = require('./externalFuel.routes');
const adblueRoutes = require('./adblue.routes');
const tyreRoutes = require('./tyre.routes');
const batteryRoutes = require('./battery.routes');
const centringRoutes = require('./centring.routes');
const driverRoutes = require('./driver.routes');
const maintenanceRoutes = require('./maintenance.routes');
const dashboardRoutes = require('./dashboard.routes');
const brandingRoutes = require('./branding.routes');
const inventoryReportRoutes = require('./inventoryReport.routes');
const { sequelize } = require('../config/database');

const router = express.Router();

router.get('/health', async (_req, res) => {
  try {
    await sequelize.authenticate();
    res.status(200).json({ status: 'ok', database: 'connected' });
  } catch {
    res.status(503).json({ status: 'unavailable', database: 'disconnected' });
  }
});

router.use('/platform', platformRoutes);
router.use('/auth', authRoutes);
router.use('/users', userRoutes);
router.use('/access', accessRoutes);
router.use('/vehicles', vehicleRoutes);
router.use('/machinery', machineryRoutes);
router.use('/sites', siteRoutes);
router.use('/compliance', complianceRoutes);
router.use('/documents', assetDocumentRoutes);
router.use('/photos', assetPhotoRoutes);
router.use('/site-assignments', siteAssignmentRoutes);

router.use('/item-categories', itemCategoryRoutes);
router.use('/units-of-measure', unitOfMeasureRoutes);
router.use('/items', itemRoutes);
router.use('/suppliers', supplierRoutes);

router.use('/purchases', purchaseRoutes);
router.use('/stock', stockRoutes);

router.use('/asset-issues', assetIssueRoutes);
router.use('/issue-reversals', issueReversalRoutes);

router.use('/stock-adjustments', stockAdjustmentRoutes);
router.use('/stock-transfers', stockTransferRoutes);

router.use('/fuel-transactions', fuelTransactionRoutes);
router.use('/fuel-stations', fuelStationRoutes);
router.use('/fuel-collections', fuelCollectionRoutes);
router.use('/site-fuel-stock', siteFuelStockRoutes);
router.use('/fuel-reports', fuelReportRoutes);
router.use('/external-fuel-entries', externalFuelRoutes);

router.use('/adblue', adblueRoutes);

router.use('/tyres', tyreRoutes);

router.use('/batteries', batteryRoutes);

router.use('/centring', centringRoutes);

router.use('/drivers', driverRoutes);

router.use('/maintenance', maintenanceRoutes);

router.use('/dashboard', dashboardRoutes);
router.use('/branding', brandingRoutes);

router.use('/inventory-reports', inventoryReportRoutes);

module.exports = router;
