const { DataTypes, Model } = require('sequelize');
const { sequelize } = require('../config/database');

class CentringEntryLine extends Model {}

CentringEntryLine.init(
  {
    id: { type: DataTypes.INTEGER.UNSIGNED, primaryKey: true, autoIncrement: true },
    tenantId: { type: DataTypes.STRING(64), allowNull: false, references: { model: 'tenants', key: 'tenant_id' } },
    entryId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'centring_entries', key: 'id' } },
    itemId: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, references: { model: 'centring_items', key: 'id' } },
    direction: { type: DataTypes.ENUM('in', 'out'), allowNull: false, defaultValue: 'in' },
    quantity: { type: DataTypes.DECIMAL(14, 3), allowNull: false },
    // Dispatches: how much of the quantity sent arrived, and that part's share of the amount. The rest is missing.
    receivedQuantity: { type: DataTypes.DECIMAL(14, 3), allowNull: true },
    unitPrice: { type: DataTypes.DECIMAL(14, 4), allowNull: false, defaultValue: 0 },
    taxPercent: { type: DataTypes.DECIMAL(5, 2), allowNull: false, defaultValue: 0 },
    amount: { type: DataTypes.DECIMAL(14, 2), allowNull: false, defaultValue: 0 },
    receivedAmount: { type: DataTypes.DECIMAL(14, 2), allowNull: true },
    shortageNote: { type: DataTypes.STRING(255), allowNull: true },
    // Scrap: what this item is worth as scrap.
    scrapValue: { type: DataTypes.DECIMAL(14, 2), allowNull: true },
    // Returns: of the quantity that came back from the workers, how much was damaged (scrapped) and how much was lost.
    damagedQuantity: { type: DataTypes.DECIMAL(14, 3), allowNull: true },
    lostQuantity: { type: DataTypes.DECIMAL(14, 3), allowNull: true },
    // ... and how much was used up at work.
    usedQuantity: { type: DataTypes.DECIMAL(14, 3), allowNull: true },
  },
  { sequelize, modelName: 'CentringEntryLine', tableName: 'centring_entry_lines', timestamps: false }
);

module.exports = CentringEntryLine;
