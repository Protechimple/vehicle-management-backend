const { sequelize } = require('../config/database');
const Tenant = require('./Tenant');
const User = require('./User');
const PlatformAdmin = require('./PlatformAdmin');
const AuditLog = require('./AuditLog');
const PasswordResetToken = require('./PasswordResetToken');
const Vehicle = require('./Vehicle');
const Machinery = require('./Machinery');
const Site = require('./Site');
const ComplianceDocument = require('./ComplianceDocument');
const AssetDocument = require('./AssetDocument');
const AssetPhoto = require('./AssetPhoto');
const SiteAssignment = require('./SiteAssignment');
const ItemCategory = require('./ItemCategory');
const UnitOfMeasure = require('./UnitOfMeasure');
const Item = require('./Item');
const Supplier = require('./Supplier');
const Purchase = require('./Purchase');
const PurchaseItem = require('./PurchaseItem');
const InventoryTransaction = require('./InventoryTransaction');
const StockBalance = require('./StockBalance');
const StockBatch = require('./StockBatch');
const StockBatchMovement = require('./StockBatchMovement');
const AssetIssue = require('./AssetIssue');
const AssetIssueItem = require('./AssetIssueItem');
const IssueReversal = require('./IssueReversal');
const IssueReversalItem = require('./IssueReversalItem');
const StockAdjustment = require('./StockAdjustment');
const StockAdjustmentItem = require('./StockAdjustmentItem');
const StockTransfer = require('./StockTransfer');
const StockTransferItem = require('./StockTransferItem');
const FuelTransaction = require('./FuelTransaction');
const FuelStation = require('./FuelStation');
const FuelCollection = require('./FuelCollection');
const FuelCollectionContainer = require('./FuelCollectionContainer');
const SiteFuelStock = require('./SiteFuelStock');
const FuelStockLedger = require('./FuelStockLedger');
const FuelStockAdjustment = require('./FuelStockAdjustment');
const ExternalFuelEntry = require('./ExternalFuelEntry');
const TyreType = require('./TyreType');
const TyrePurchase = require('./TyrePurchase');
const TyrePurchaseItem = require('./TyrePurchaseItem');
const Tyre = require('./Tyre');
const TyreEvent = require('./TyreEvent');
const TyreAssetLayout = require('./TyreAssetLayout');
const TyreTransfer = require('./TyreTransfer');
const Maintenance = require('./Maintenance');
const AdBluePurchase = require('./AdBluePurchase');
const AdBlueFilling = require('./AdBlueFilling');
const Battery = require('./Battery');
const BatteryEvent = require('./BatteryEvent');
const CentringCategory = require('./CentringCategory');
const CentringSubCategory = require('./CentringSubCategory');
const CentringSupplier = require('./CentringSupplier');
const CentringItem = require('./CentringItem');
const CentringUnit = require('./CentringUnit');
const CentringEntry = require('./CentringEntry');
const CentringEntryLine = require('./CentringEntryLine');
const Driver = require('./Driver');
const DriverAssignment = require('./DriverAssignment');
const DriverAttendance = require('./DriverAttendance');
const DriverAdvance = require('./DriverAdvance');
const DriverSalaryPayment = require('./DriverSalaryPayment');
const DriverAdvanceRecovery = require('./DriverAdvanceRecovery');
const UserSite = require('./UserSite');
const RolePermission = require('./RolePermission');
const UserPermission = require('./UserPermission');
const TenantFeature = require('./TenantFeature');
const { ASSET_TYPES, registerAssetModel } = require('../services/asset.service');

Tenant.hasMany(User, { foreignKey: 'tenantId', as: 'users' });
User.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });

Tenant.hasMany(TenantFeature, { foreignKey: 'tenantId', as: 'features', onDelete: 'CASCADE' });

Tenant.hasMany(AuditLog, { foreignKey: 'tenantId', as: 'auditLogs' });
AuditLog.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });

AuditLog.belongsTo(User, { foreignKey: 'performedBy', as: 'performer' });

User.hasMany(PasswordResetToken, { foreignKey: 'userId', as: 'passwordResetTokens', onDelete: 'CASCADE' });
PasswordResetToken.belongsTo(User, { foreignKey: 'userId', as: 'user' });

User.belongsTo(User, { foreignKey: 'managerId', as: 'manager' });
User.hasMany(User, { foreignKey: 'managerId', as: 'reports' });
User.hasMany(UserSite, { foreignKey: 'userId', as: 'managedSites', onDelete: 'CASCADE' });
UserSite.belongsTo(User, { foreignKey: 'userId', as: 'user' });
UserSite.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });
User.hasMany(UserPermission, { foreignKey: 'userId', as: 'permissionOverrides', onDelete: 'CASCADE' });

Tenant.hasMany(Vehicle, { foreignKey: 'tenantId', as: 'vehicles' });
Vehicle.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });
Vehicle.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
Vehicle.belongsTo(User, { foreignKey: 'updatedBy', as: 'updater' });
Vehicle.belongsTo(User, { foreignKey: 'archivedBy', as: 'archiver' });

registerAssetModel(ASSET_TYPES.VEHICLE, Vehicle);

Tenant.hasMany(Machinery, { foreignKey: 'tenantId', as: 'machinery' });
Machinery.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });
Machinery.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
Machinery.belongsTo(User, { foreignKey: 'updatedBy', as: 'updater' });
Machinery.belongsTo(User, { foreignKey: 'archivedBy', as: 'archiver' });

registerAssetModel(ASSET_TYPES.MACHINERY, Machinery);

Tenant.hasMany(Site, { foreignKey: 'tenantId', as: 'sites' });
Site.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });
Site.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
Site.belongsTo(User, { foreignKey: 'updatedBy', as: 'updater' });
Site.belongsTo(User, { foreignKey: 'archivedBy', as: 'archiver' });

Site.hasMany(Vehicle, { foreignKey: 'currentSiteId', as: 'vehicles' });
Vehicle.belongsTo(Site, { foreignKey: 'currentSiteId', as: 'currentSite' });
Site.hasMany(Machinery, { foreignKey: 'currentSiteId', as: 'machinery' });
Machinery.belongsTo(Site, { foreignKey: 'currentSiteId', as: 'currentSite' });

AssetDocument.belongsTo(User, { foreignKey: 'uploadedBy', as: 'uploader' });
AssetPhoto.belongsTo(User, { foreignKey: 'uploadedBy', as: 'uploader' });

Tenant.hasMany(SiteAssignment, { foreignKey: 'tenantId', as: 'siteAssignments' });
SiteAssignment.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });
Site.hasMany(SiteAssignment, { foreignKey: 'siteId', as: 'assignments' });
SiteAssignment.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });
SiteAssignment.belongsTo(User, { foreignKey: 'assignedBy', as: 'assigner' });

Tenant.hasMany(ItemCategory, { foreignKey: 'tenantId', as: 'itemCategories' });
ItemCategory.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });
ItemCategory.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
ItemCategory.belongsTo(User, { foreignKey: 'updatedBy', as: 'updater' });
ItemCategory.belongsTo(User, { foreignKey: 'archivedBy', as: 'archiver' });

Tenant.hasMany(UnitOfMeasure, { foreignKey: 'tenantId', as: 'unitsOfMeasure' });
UnitOfMeasure.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });
UnitOfMeasure.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
UnitOfMeasure.belongsTo(User, { foreignKey: 'updatedBy', as: 'updater' });
UnitOfMeasure.belongsTo(User, { foreignKey: 'archivedBy', as: 'archiver' });

Tenant.hasMany(Item, { foreignKey: 'tenantId', as: 'items' });
Item.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });
Item.belongsTo(ItemCategory, { foreignKey: 'categoryId', as: 'category' });
Item.belongsTo(UnitOfMeasure, { foreignKey: 'baseUomId', as: 'baseUom' });
Item.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
Item.belongsTo(User, { foreignKey: 'updatedBy', as: 'updater' });
Item.belongsTo(User, { foreignKey: 'archivedBy', as: 'archiver' });

Tenant.hasMany(Supplier, { foreignKey: 'tenantId', as: 'suppliers' });
Supplier.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });
Supplier.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
Supplier.belongsTo(User, { foreignKey: 'updatedBy', as: 'updater' });
Supplier.belongsTo(User, { foreignKey: 'archivedBy', as: 'archiver' });


Tenant.hasMany(Purchase, { foreignKey: 'tenantId', as: 'purchases' });
Purchase.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });
Site.hasMany(Purchase, { foreignKey: 'siteId', as: 'purchases' });
Purchase.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });
Purchase.belongsTo(Supplier, { foreignKey: 'supplierId', as: 'supplier' });
Purchase.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
Purchase.belongsTo(User, { foreignKey: 'updatedBy', as: 'updater' });

Purchase.hasMany(PurchaseItem, { foreignKey: 'purchaseId', as: 'items' });
PurchaseItem.belongsTo(Purchase, { foreignKey: 'purchaseId', as: 'purchase' });
PurchaseItem.belongsTo(Item, { foreignKey: 'itemId', as: 'item' });
PurchaseItem.belongsTo(UnitOfMeasure, { foreignKey: 'uomId', as: 'uom' });

Tenant.hasMany(InventoryTransaction, { foreignKey: 'tenantId', as: 'inventoryTransactions' });
InventoryTransaction.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });
Site.hasMany(InventoryTransaction, { foreignKey: 'siteId', as: 'inventoryTransactions' });
InventoryTransaction.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });
InventoryTransaction.belongsTo(Item, { foreignKey: 'itemId', as: 'item' });
InventoryTransaction.belongsTo(UnitOfMeasure, { foreignKey: 'uomId', as: 'uom' });
InventoryTransaction.belongsTo(User, { foreignKey: 'createdBy', as: 'creator' });
InventoryTransaction.belongsTo(InventoryTransaction, {
  foreignKey: 'reversedTransactionId',
  as: 'reversedTransaction',
});

Tenant.hasMany(StockBalance, { foreignKey: 'tenantId', as: 'stockBalances' });
StockBalance.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });
Site.hasMany(StockBalance, { foreignKey: 'siteId', as: 'stockBalances' });
StockBalance.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });
StockBalance.belongsTo(Item, { foreignKey: 'itemId', as: 'item' });

Tenant.hasMany(StockBatch, { foreignKey: 'tenantId', as: 'stockBatches' });
StockBatch.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });
StockBatch.belongsTo(Item, { foreignKey: 'itemId', as: 'item' });
StockBatch.belongsTo(InventoryTransaction, { foreignKey: 'inventoryTransactionId', as: 'inventoryTransaction' });
StockBatch.hasMany(StockBatchMovement, { foreignKey: 'stockBatchId', as: 'movements' });
StockBatchMovement.belongsTo(StockBatch, { foreignKey: 'stockBatchId', as: 'batch' });
StockBatchMovement.belongsTo(InventoryTransaction, { foreignKey: 'inventoryTransactionId', as: 'inventoryTransaction' });

Tenant.hasMany(AssetIssue, { foreignKey: 'tenantId', as: 'assetIssues' });
AssetIssue.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });
Site.hasMany(AssetIssue, { foreignKey: 'siteId', as: 'assetIssues' });
AssetIssue.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });
AssetIssue.belongsTo(User, { foreignKey: 'issuedByUserId', as: 'issuedByUser' });

AssetIssue.hasMany(AssetIssueItem, { foreignKey: 'assetIssueId', as: 'items' });
AssetIssueItem.belongsTo(AssetIssue, { foreignKey: 'assetIssueId', as: 'assetIssue' });
AssetIssueItem.belongsTo(Item, { foreignKey: 'itemId', as: 'item' });
AssetIssueItem.belongsTo(UnitOfMeasure, { foreignKey: 'uomId', as: 'uom' });
AssetIssueItem.belongsTo(InventoryTransaction, {
  foreignKey: 'inventoryTransactionId',
  as: 'inventoryTransaction',
});

AssetIssue.hasMany(IssueReversal, { foreignKey: 'assetIssueId', as: 'reversals' });
IssueReversal.belongsTo(AssetIssue, { foreignKey: 'assetIssueId', as: 'assetIssue' });
IssueReversal.belongsTo(User, { foreignKey: 'reversedBy', as: 'reverser' });

IssueReversal.hasMany(IssueReversalItem, { foreignKey: 'issueReversalId', as: 'items' });
IssueReversalItem.belongsTo(IssueReversal, { foreignKey: 'issueReversalId', as: 'issueReversal' });
IssueReversalItem.belongsTo(AssetIssueItem, { foreignKey: 'assetIssueItemId', as: 'assetIssueItem' });
IssueReversalItem.belongsTo(InventoryTransaction, {
  foreignKey: 'inventoryTransactionId',
  as: 'inventoryTransaction',
});

Tenant.hasMany(StockAdjustment, { foreignKey: 'tenantId', as: 'stockAdjustments' });
StockAdjustment.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });
Site.hasMany(StockAdjustment, { foreignKey: 'siteId', as: 'stockAdjustments' });
StockAdjustment.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });
StockAdjustment.belongsTo(User, { foreignKey: 'requestedBy', as: 'requester' });

StockAdjustment.hasMany(StockAdjustmentItem, { foreignKey: 'adjustmentId', as: 'items' });
StockAdjustmentItem.belongsTo(StockAdjustment, { foreignKey: 'adjustmentId', as: 'adjustment' });
StockAdjustmentItem.belongsTo(Item, { foreignKey: 'itemId', as: 'item' });
StockAdjustmentItem.belongsTo(UnitOfMeasure, { foreignKey: 'uomId', as: 'uom' });
StockAdjustmentItem.belongsTo(InventoryTransaction, {
  foreignKey: 'inventoryTransactionId',
  as: 'inventoryTransaction',
});

Tenant.hasMany(StockTransfer, { foreignKey: 'tenantId', as: 'stockTransfers' });
StockTransfer.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });
Site.hasMany(StockTransfer, { foreignKey: 'fromSiteId', as: 'stockTransfersOut' });
StockTransfer.belongsTo(Site, { foreignKey: 'fromSiteId', as: 'fromSite' });
Site.hasMany(StockTransfer, { foreignKey: 'toSiteId', as: 'stockTransfersIn' });
StockTransfer.belongsTo(Site, { foreignKey: 'toSiteId', as: 'toSite' });
StockTransfer.belongsTo(User, { foreignKey: 'dispatchedBy', as: 'dispatcher' });
StockTransfer.belongsTo(User, { foreignKey: 'receivedBy', as: 'receiver' });

StockTransfer.hasMany(StockTransferItem, { foreignKey: 'stockTransferId', as: 'items' });
StockTransferItem.belongsTo(StockTransfer, { foreignKey: 'stockTransferId', as: 'stockTransfer' });
StockTransferItem.belongsTo(Item, { foreignKey: 'itemId', as: 'item' });
StockTransferItem.belongsTo(UnitOfMeasure, { foreignKey: 'uomId', as: 'uom' });
StockTransferItem.belongsTo(InventoryTransaction, {
  foreignKey: 'transferOutTransactionId',
  as: 'transferOutTransaction',
});
StockTransferItem.belongsTo(InventoryTransaction, {
  foreignKey: 'transferInTransactionId',
  as: 'transferInTransaction',
});

Tenant.hasMany(FuelTransaction, { foreignKey: 'tenantId', as: 'fuelTransactions' });
FuelTransaction.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });
Site.hasMany(FuelTransaction, { foreignKey: 'siteId', as: 'fuelTransactions' });
FuelTransaction.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });
FuelTransaction.belongsTo(FuelStation, { foreignKey: 'fuelStationId', as: 'fuelStation' });

Tenant.hasMany(FuelStation, { foreignKey: 'tenantId', as: 'fuelStations' });
FuelStation.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });

Tenant.hasMany(FuelCollection, { foreignKey: 'tenantId', as: 'fuelCollections' });
FuelCollection.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });
FuelCollection.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });
FuelCollection.belongsTo(Vehicle, { foreignKey: 'carrierVehicleId', as: 'carrierVehicle' });
FuelCollection.belongsTo(FuelStation, { foreignKey: 'fuelStationId', as: 'fuelStation' });
FuelCollection.hasMany(FuelCollectionContainer, { foreignKey: 'collectionId', as: 'containers', onDelete: 'CASCADE' });
FuelCollectionContainer.belongsTo(FuelCollection, { foreignKey: 'collectionId', as: 'collection' });

Tenant.hasMany(SiteFuelStock, { foreignKey: 'tenantId', as: 'siteFuelStocks' });
SiteFuelStock.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });

Tenant.hasMany(FuelStockLedger, { foreignKey: 'tenantId', as: 'fuelStockLedger' });
FuelStockLedger.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });

Tenant.hasMany(FuelStockAdjustment, { foreignKey: 'tenantId', as: 'fuelStockAdjustments' });
FuelStockAdjustment.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });

Tenant.hasMany(ExternalFuelEntry, { foreignKey: 'tenantId', as: 'externalFuelEntries' });
ExternalFuelEntry.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });

TyrePurchase.hasMany(TyrePurchaseItem, { foreignKey: 'purchaseId', as: 'items' });
TyrePurchaseItem.belongsTo(TyrePurchase, { foreignKey: 'purchaseId', as: 'purchase' });
TyrePurchaseItem.belongsTo(TyreType, { foreignKey: 'tyreTypeId', as: 'tyreType' });
TyrePurchase.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });
Tyre.belongsTo(TyreType, { foreignKey: 'tyreTypeId', as: 'tyreType' });
Tyre.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });
Tyre.hasMany(TyreEvent, { foreignKey: 'tyreId', as: 'events' });
TyreEvent.belongsTo(Tyre, { foreignKey: 'tyreId', as: 'tyre' });
TyreTransfer.hasMany(TyreEvent, { foreignKey: 'transferId', as: 'events' });

Tenant.hasMany(Maintenance, { foreignKey: 'tenantId', as: 'maintenance' });
Maintenance.belongsTo(Tenant, { foreignKey: 'tenantId', as: 'tenant' });
Maintenance.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });

Tenant.hasMany(AdBluePurchase, { foreignKey: 'tenantId', as: 'adBluePurchases' });
AdBluePurchase.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });
Tenant.hasMany(AdBlueFilling, { foreignKey: 'tenantId', as: 'adBlueFillings' });
AdBlueFilling.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });

Tenant.hasMany(Battery, { foreignKey: 'tenantId', as: 'batteries' });
Battery.belongsTo(Site, { foreignKey: 'siteId', as: 'site' });
Battery.hasMany(BatteryEvent, { foreignKey: 'batteryId', as: 'events' });
BatteryEvent.belongsTo(Battery, { foreignKey: 'batteryId', as: 'battery' });

Tenant.hasMany(CentringItem, { foreignKey: 'tenantId', as: 'centringItems' });
Tenant.hasMany(CentringUnit, { foreignKey: 'tenantId', as: 'centringUnits' });
Tenant.hasMany(CentringEntry, { foreignKey: 'tenantId', as: 'centringEntries' });
CentringSubCategory.belongsTo(CentringCategory, { foreignKey: 'categoryId', as: 'category' });
CentringItem.belongsTo(CentringCategory, { foreignKey: 'categoryId', as: 'category' });
CentringItem.belongsTo(CentringSubCategory, { foreignKey: 'subCategoryId', as: 'subCategory' });
CentringEntry.belongsTo(CentringSupplier, { foreignKey: 'supplierId', as: 'supplier' });
CentringEntry.hasMany(CentringEntryLine, { foreignKey: 'entryId', as: 'lines' });
CentringEntryLine.belongsTo(CentringEntry, { foreignKey: 'entryId', as: 'entry' });
CentringEntryLine.belongsTo(CentringItem, { foreignKey: 'itemId', as: 'item' });

module.exports = {
  sequelize,
  Tenant,
  User,
  PlatformAdmin,
  AuditLog,
  PasswordResetToken,
  Vehicle,
  Machinery,
  Site,
  ComplianceDocument,
  AssetDocument,
  AssetPhoto,
  SiteAssignment,
  ItemCategory,
  UnitOfMeasure,
  Item,
  Supplier,
  Purchase,
  PurchaseItem,
  InventoryTransaction,
  StockBalance,
  StockBatch,
  StockBatchMovement,
  AssetIssue,
  AssetIssueItem,
  IssueReversal,
  IssueReversalItem,
  StockAdjustment,
  StockAdjustmentItem,
  StockTransfer,
  StockTransferItem,
  FuelTransaction,
  FuelStation,
  FuelCollection,
  FuelCollectionContainer,
  SiteFuelStock,
  FuelStockLedger,
  FuelStockAdjustment,
  ExternalFuelEntry,
  TyreType,
  TyrePurchase,
  TyrePurchaseItem,
  Tyre,
  TyreEvent,
  TyreAssetLayout,
  TyreTransfer,
  Maintenance,
  AdBluePurchase,
  AdBlueFilling,
  Battery,
  BatteryEvent,
  CentringCategory,
  CentringSubCategory,
  CentringSupplier,
  CentringItem,
  CentringUnit,
  CentringEntry,
  CentringEntryLine,
  Driver,
  DriverAssignment,
  DriverAttendance,
  DriverAdvance,
  DriverSalaryPayment,
  DriverAdvanceRecovery,
  UserSite,
  RolePermission,
  UserPermission,
  TenantFeature,
};
