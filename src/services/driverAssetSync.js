const { Transaction } = require('sequelize');

const { Driver, DriverAssignment } = require('../models');
const AppError = require('../utils/AppError');
const { recordCreate, recordUpdate } = require('./audit.service');
const { todayDateOnly } = require('./fuelCommon');

// Keeps Driver Management in step with vehicles and machines: a vehicle or machine with a driver on it can't be
// archived, and when it moves to another site its driver moves with it.

function previousDay(dateOnly) {
  const [y, m, d] = dateOnly.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

const assetWord = (assetType) => (assetType === 'VEHICLE' ? 'vehicle' : 'machine');

async function assertNoDriverOnAsset({ tenantId, assetType, assetId, transaction }) {
  const open = await DriverAssignment.findOne({ where: { tenantId, assetType, assetId, endDate: null }, transaction });
  if (!open) return;
  const driver = await Driver.findOne({ where: { tenantId, id: open.driverId }, attributes: ['name'], transaction });
  throw AppError.conflict(
    `${driver?.name ?? 'A driver'} is on this ${assetWord(assetType)}. End that driver assignment (Driver Management → Driver Assignments) before archiving it`
  );
}

// The vehicle or machine is now at siteId. Its current assignment is split at today (the part before stays at the old
// site, so site-wise history stays true) and the driver's own site becomes siteId.
async function moveDriverWithAsset({ tenantId, assetType, assetId, siteId, actingUserId, transaction }) {
  if (siteId == null) return;
  const open = await DriverAssignment.findOne({ where: { tenantId, assetType, assetId, endDate: null }, transaction, lock: Transaction.LOCK.UPDATE });
  if (!open) return;

  if (Number(open.siteId) !== Number(siteId)) {
    const today = todayDateOnly();
    const before = open.toJSON();
    if (open.startDate < today) {
      await open.update({ endDate: previousDay(today), endedBy: actingUserId }, { transaction });
      await recordUpdate({ tenantId, entityType: 'DriverAssignment', entityId: open.id, performedBy: actingUserId, before, after: open }, { transaction });
      const moved = await DriverAssignment.create(
        {
          tenantId,
          driverId: open.driverId,
          assetType,
          assetId,
          siteId,
          startDate: today,
          endDate: null,
          notes: `Moved with the ${assetWord(assetType)} to another site`,
          createdBy: actingUserId,
        },
        { transaction }
      );
      await recordCreate({ tenantId, entityType: 'DriverAssignment', entityId: moved.id, performedBy: actingUserId, after: moved }, { transaction });
    } else {
      await open.update({ siteId }, { transaction });
      await recordUpdate({ tenantId, entityType: 'DriverAssignment', entityId: open.id, performedBy: actingUserId, before, after: open }, { transaction });
    }
  }

  const driver = await Driver.findOne({ where: { tenantId, id: open.driverId }, transaction, lock: Transaction.LOCK.UPDATE });
  if (driver && Number(driver.siteId) !== Number(siteId)) {
    const before = driver.toJSON();
    await driver.update({ siteId, updatedBy: actingUserId }, { transaction });
    await recordUpdate({ tenantId, entityType: 'Driver', entityId: driver.id, performedBy: actingUserId, before, after: driver }, { transaction });
  }
}

module.exports = { assertNoDriverOnAsset, moveDriverWithAsset };
