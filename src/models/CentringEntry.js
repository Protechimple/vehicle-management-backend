const { DataTypes, Model } = require('sequelize');
const { sequelize } = require('../config/database');

const STATUSES = ['active', 'archived'];
// issue / return: material handed from a site's store to its workers for a piece of work, and back (it stays the site's).
// consume: material used up at work (cement and the like), recorded by a return.
const TYPES = ['purchase', 'dispatch', 'scrap', 'adjustment', 'issue', 'return', 'consume'];
const DISPATCH_STATUSES = ['in_transit', 'received', 'cancelled'];

// Each kind of entry gets its own numbering, as in the Inventory module.
const PREFIXES = { purchase: 'CPUR-', dispatch: 'CDSP-', scrap: 'CSCR-', adjustment: 'CADJ-', issue: 'CISS-', return: 'CRET-', consume: 'CUSE-' };

// Why an adjustment was made, as a user chooses it. A stock count sets the stock to what was counted; "Lost" takes
// material away. "Found" is never chosen: it is made when missing material of a dispatch turns up.
const ADJUSTMENT_REASONS = ['Lost', 'Stock count'];
const FOUND_REASON = 'Found';

class CentringEntry extends Model {
  toPublicJSON() {
    return {
      id: this.id,
      entryNumber: this.entryNumber,
      entryType: this.entryType,
      entryDate: this.entryDate,
      fromSiteId: this.fromSiteId,
      toSiteId: this.toSiteId,
      supplierId: this.supplierId,
      billNumber: this.billNumber,
      reason: this.reason,
      purpose: this.purpose,
      issuedTo: this.issuedTo,
      remarks: this.remarks,
      dispatchStatus: this.dispatchStatus,
      vehicleId: this.vehicleId,
      vehicleNumber: this.vehicleNumber,
      driverName: this.driverName,
      receivedDate: this.receivedDate,
      receivedAt: this.receivedAt,
      receivedBy: this.receivedBy,
      receiveRemarks: this.receiveRemarks,
      cancelledAt: this.cancelledAt,
      cancelledBy: this.cancelledBy,
      relatedEntryId: this.relatedEntryId,
      totalAmount: Number(this.totalAmount),
      scrapValue: this.scrapValue == null ? null : Number(this.scrapValue),
      status: this.status,
      createdBy: this.createdBy,
      createdAt: this.createdAt,
    };
  }
}

CentringEntry.init(
  {
    id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true, autoIncrement: true },
    tenantId: { type: DataTypes.STRING(64), allowNull: false, references: { model: 'tenants', key: 'tenant_id' } },
    entryNumber: { type: DataTypes.STRING(32), allowNull: false },
    entryType: { type: DataTypes.ENUM(...TYPES), allowNull: false },
    // Dispatches only: in transit until the receiving site counts what arrived, or cancelled before that.
    dispatchStatus: { type: DataTypes.ENUM(...DISPATCH_STATUSES), allowNull: true },
    entryDate: { type: DataTypes.DATEONLY, allowNull: false },
    fromSiteId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, references: { model: 'sites', key: 'id' } },
    toSiteId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'sites', key: 'id' } },
    // The vehicle that carried a dispatch: one of the organization's, or the number of a hired one.
    vehicleId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, references: { model: 'vehicles', key: 'id' } },
    vehicleNumber: { type: DataTypes.STRING(32), allowNull: true },
    driverName: { type: DataTypes.STRING(150), allowNull: true },
    receivedDate: { type: DataTypes.DATEONLY, allowNull: true },
    receivedAt: { type: DataTypes.DATE, allowNull: true },
    receivedBy: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, references: { model: 'users', key: 'id' } },
    receiveRemarks: { type: DataTypes.STRING(1000), allowNull: true },
    cancelledAt: { type: DataTypes.DATE, allowNull: true },
    cancelledBy: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, references: { model: 'users', key: 'id' } },
    // A "Found" adjustment: the dispatch whose missing material it brings back.
    relatedEntryId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, references: { model: 'centring_entries', key: 'id' } },
    supplierId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, references: { model: 'centring_suppliers', key: 'id' } },
    billNumber: { type: DataTypes.STRING(60), allowNull: true },
    reason: { type: DataTypes.STRING(40), allowNull: true },
    // Issues only: the work the material was issued for, and who took it.
    purpose: { type: DataTypes.STRING(255), allowNull: true },
    issuedTo: { type: DataTypes.STRING(150), allowNull: true },
    remarks: { type: DataTypes.STRING(1000), allowNull: true },
    totalAmount: { type: DataTypes.DECIMAL(14, 2), allowNull: false, defaultValue: 0 },
    // Scrap only: what the scrapped material is worth as scrap (the sum of its lines).
    scrapValue: { type: DataTypes.DECIMAL(14, 2), allowNull: true },
    status: { type: DataTypes.ENUM(...STATUSES), allowNull: false, defaultValue: 'active' },
    archivedAt: { type: DataTypes.DATE, allowNull: true },
    archivedBy: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, references: { model: 'users', key: 'id' } },
    createdBy: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'users', key: 'id' } },
  },
  { sequelize, modelName: 'CentringEntry', tableName: 'centring_entries' }
);

CentringEntry.STATUSES = STATUSES;
CentringEntry.TYPES = TYPES;
CentringEntry.PREFIXES = PREFIXES;
CentringEntry.ADJUSTMENT_REASONS = ADJUSTMENT_REASONS;
CentringEntry.FOUND_REASON = FOUND_REASON;
CentringEntry.DISPATCH_STATUSES = DISPATCH_STATUSES;

module.exports = CentringEntry;
