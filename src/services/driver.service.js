const { Op, Transaction } = require('sequelize');

const { sequelize, Driver, DriverAssignment, DriverAttendance, DriverAdvance, DriverSalaryPayment, Machinery } = require('../models');
const AppError = require('../utils/AppError');
const {
  requireText,
  optionalText,
  requireTextWithLetters,
  optionalTextWithLetters,
  optionalNumber,
  optionalPhone,
  requireDateOnly,
} = require('../utils/validation');
const { parseListQuery, parseEnumFilter } = require('../utils/queryOptions');
const { buildListResponse } = require('../utils/listResponse');
const { recordAudit, recordCreate, recordUpdate } = require('./audit.service');
const { nextSequentialCode } = require('./codeGenerator');
const { resolveAsset } = require('./asset.service');
const { siteFilterIds, siteCondition, assertSiteAllowed } = require('./siteAccess');
const { todayDateOnly, siteNamesById } = require('./fuelCommon');
const { machineAssetIdsMatchingRcpl, vehicleAssetIdsMatchingRegistration } = require('./assetIdentifier.service');
const {
  canSeeSalary,
  assertDeleteConfirmed,
  requireDateUpToToday,
  previousDay,
  formatMonth,
  formatDate,
  readSiteId,
  requireActiveSite,
  findVisibleDriver,
  assetInfo,
  assetLabels,
  currentAssignmentsByDriver,
  driversById,
  driverSearchWhere,
} = require('./driverCommon');

const CODE_PREFIX = 'DRV-';
const MAX_SALARY_RATE = 10000000;
const LICENCE_WARNING_DAYS = 30;

function addDays(dateOnly, days) {
  const [y, m, d] = dateOnly.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function toPublic(driver, auth, extra = {}) {
  return { ...driver.toPublicJSON({ withSalary: canSeeSalary(auth) }), ...extra };
}

// ---------------------------------------------------------------------------------------------------------------------
// Drivers

function readLicenceNumber(value) {
  const text = optionalText(value, 'Licence number', { max: 50 });
  if (text === null) return null;
  const licence = text.toUpperCase().replace(/\s+/g, ' ');
  if (!/^[A-Z0-9][A-Z0-9 /-]*$/.test(licence)) {
    throw AppError.badRequest('Licence number can only use letters, numbers, spaces, / and -');
  }
  return licence;
}

function readMobile(value) {
  const mobile = optionalPhone(value, 'Mobile number');
  if (mobile === null) throw AppError.badRequest('Mobile number is required');
  return mobile;
}

function readSalaryType(value) {
  const type = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!Driver.SALARY_TYPES.includes(type)) throw AppError.badRequest('Salary type must be Monthly or Daily wage');
  return type;
}

function readSalaryRate(value, salaryType) {
  const rate = optionalNumber(value, salaryType === 'daily' ? 'Daily wage' : 'Monthly salary', { min: 0, max: MAX_SALARY_RATE });
  if (rate === null) return null;
  // Checked after rounding to paise, so 0.001 can't be saved as ₹0.00.
  const rounded = Math.round(rate * 100) / 100;
  if (rounded <= 0) throw AppError.badRequest(`${salaryType === 'daily' ? 'Daily wage' : 'Monthly salary'} must be greater than 0`);
  return rounded;
}

function readDriverInput(payload, { auth, current } = {}) {
  // The salary type decides how the rate is paid, so only someone who may see salaries can change it. Anyone else
  // keeps the driver's type (a new driver gets the type they choose; there is no rate yet).
  const salaryType =
    current && !canSeeSalary(auth) ? current.salaryType : readSalaryType(payload.salaryType ?? current?.salaryType ?? 'monthly');
  const input = {
    name: requireTextWithLetters(payload.name, 'Name', { max: 150, current: current?.name }).replace(/\s+/g, ' '),
    mobile: readMobile(payload.mobile),
    address: optionalText(payload.address, 'Address', { max: 500 }),
    licenceNumber: readLicenceNumber(payload.licenceNumber),
    licenceType: optionalText(payload.licenceType, 'Licence type', { max: 100 }),
    licenceExpiry: payload.licenceExpiry ? requireDateOnly(payload.licenceExpiry, 'Licence expiry') : null,
    joiningDate: requireDateUpToToday(payload.joiningDate, 'Joining date'),
    salaryType,
    notes: optionalTextWithLetters(payload.notes, 'Notes', { max: 1000, current: current?.notes }),
  };
  // Only someone who may see salaries can set or change the rate. Anyone else leaves it as it is, and so does an edit
  // that doesn't send the rate at all.
  if (canSeeSalary(auth) && (!current || payload.salaryRate !== undefined)) input.salaryRate = readSalaryRate(payload.salaryRate, salaryType);
  if (current && salaryType !== current.salaryType && payload.salaryRate === undefined && current.salaryRate != null) {
    throw AppError.badRequest(`Enter the ${salaryType === 'daily' ? 'daily wage' : 'monthly salary'} too when changing the salary type`);
  }
  return input;
}

async function assertLicenceUnique(tenantId, licenceNumber, exceptId, transaction) {
  if (!licenceNumber) return;
  const clash = await Driver.findOne({
    where: { tenantId, licenceNumber, ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}) },
    attributes: ['id', 'name', 'driverCode'],
    transaction,
  });
  if (clash) throw AppError.conflict(`Licence ${licenceNumber} is already saved for ${clash.name} (${clash.driverCode})`);
}

function licenceFilter(value) {
  const today = todayDateOnly();
  switch (value) {
    case 'expired':
      return { licenceExpiry: { [Op.lt]: today } };
    case 'expiring':
      return { licenceExpiry: { [Op.gte]: today, [Op.lte]: addDays(today, LICENCE_WARNING_DAYS) } };
    case 'missing':
      return { [Op.or]: [{ licenceNumber: null }, { licenceExpiry: null }] };
    default:
      return {};
  }
}

async function listDrivers({ tenantId, auth, query }) {
  const { page, limit, offset, order } = parseListQuery(query, {
    sortableFields: ['name', 'driverCode', 'joiningDate', 'licenceExpiry'],
    defaultSort: 'name:asc',
  });

  const status = query.status === 'all' ? undefined : parseEnumFilter(query.status, Driver.EMPLOYMENT_STATUSES, 'Status') ?? 'working';
  const salaryType = parseEnumFilter(query.salaryType, Driver.SALARY_TYPES, 'Salary type');
  const licence = parseEnumFilter(query.licence, ['expired', 'expiring', 'missing'], 'Licence');
  const siteIds = siteFilterIds(auth, query.siteId);

  const conditions = [licenceFilter(licence)];
  const search = typeof query.search === 'string' ? query.search.trim() : '';
  if (search) conditions.push(driverSearchWhere(search));

  const where = {
    ...(status ? { employmentStatus: status } : {}),
    ...(salaryType ? { salaryType } : {}),
    ...(siteIds ? { siteId: siteCondition(siteIds) } : {}),
    [Op.and]: conditions,
  };

  const { rows, count } = await Driver.findAndCountAll({ where: { ...where, tenantId }, order: [...order, ['id', 'ASC']], limit, offset });
  const current = await currentAssignmentsByDriver(tenantId, rows.map((d) => d.id));
  const data = rows.map((d) => toPublic(d, auth, { currentAssignment: current.get(d.id) ?? null }));
  return buildListResponse(data, { page, limit, total: count });
}

async function advanceBalanceOf(tenantId, driverId, transaction) {
  const [given, recovered] = await Promise.all([
    DriverAdvance.sum('amount', { where: { tenantId, driverId, status: 'active' }, transaction }),
    DriverSalaryPayment.sum('advanceDeduction', { where: { tenantId, driverId, status: 'active' }, transaction }),
  ]);
  const g = Number(given ?? 0);
  const r = Number(recovered ?? 0);
  return { given: g, recovered: r, balance: Math.round((g - r) * 100) / 100 };
}

async function getDriver({ tenantId, auth, id }) {
  const driver = await findVisibleDriver(tenantId, auth, id);
  const current = await currentAssignmentsByDriver(tenantId, [driver.id]);
  const extra = { currentAssignment: current.get(driver.id) ?? null };
  if (canSeeSalary(auth)) extra.advances = await advanceBalanceOf(tenantId, driver.id);
  return toPublic(driver, auth, extra);
}

async function createDriver({ tenantId, auth, actingUserId, payload }) {
  const input = readDriverInput(payload, { auth });
  const siteId = readSiteId(auth, payload.siteId);

  const created = await sequelize.transaction(async (transaction) => {
    await requireActiveSite(tenantId, siteId, transaction);
    await assertLicenceUnique(tenantId, input.licenceNumber, null, transaction);
    const driverCode = await nextSequentialCode(Driver, 'driverCode', CODE_PREFIX, { tenantId, transaction });
    const driver = await Driver.create(
      { ...input, tenantId, driverCode, siteId, employmentStatus: 'working', createdBy: actingUserId, updatedBy: actingUserId },
      { transaction }
    );
    await recordCreate({ tenantId, entityType: 'Driver', entityId: driver.id, performedBy: actingUserId, after: driver }, { transaction });
    return driver;
  });

  return getDriver({ tenantId, auth, id: created.id });
}

async function updateDriver({ tenantId, auth, actingUserId, id, payload }) {
  await findVisibleDriver(tenantId, auth, id);

  await sequelize.transaction(async (transaction) => {
    const driver = await findVisibleDriver(tenantId, auth, id, { transaction, lock: true });
    const input = readDriverInput(payload, { auth, current: driver });
    const siteId = payload.siteId === undefined || payload.siteId === '' ? driver.siteId : readSiteId(auth, payload.siteId);
    if (Number(siteId) !== Number(driver.siteId)) {
      await requireActiveSite(tenantId, siteId, transaction);
      // A driver stays at the site of the vehicle or machine they are on; moving that vehicle or machine moves them.
      const open = await DriverAssignment.findOne({ where: { tenantId, driverId: driver.id, endDate: null }, transaction });
      if (open && Number(open.siteId) !== Number(siteId)) {
        const label = (await assetLabels(tenantId, [open])).get(`${open.assetType}:${open.assetId}`) ?? open.assetId;
        throw AppError.conflict(`${driver.name} is on ${label}, which is at another site. End that assignment first, or move the vehicle/machine instead`);
      }
    }
    await assertLicenceUnique(tenantId, input.licenceNumber, driver.id, transaction);

    // The joining date can't move past work, advances or salary already recorded.
    if (input.joiningDate > driver.joiningDate) {
      const [firstAttendance, firstAssignment, firstAdvance, firstPaidMonth] = await Promise.all([
        DriverAttendance.min('attendanceDate', { where: { tenantId, driverId: driver.id }, transaction }),
        DriverAssignment.min('startDate', { where: { tenantId, driverId: driver.id }, transaction }),
        DriverAdvance.min('advanceDate', { where: { tenantId, driverId: driver.id, status: 'active' }, transaction }),
        DriverSalaryPayment.min('salaryMonth', { where: { tenantId, driverId: driver.id, status: 'active' }, transaction }),
      ]);
      const earliest = [firstAttendance, firstAssignment].filter(Boolean).sort()[0];
      if (earliest && input.joiningDate > earliest) {
        throw AppError.conflict(`Work is already recorded for this driver from ${formatDate(earliest)}, so the joining date must be on or before that day`);
      }
      if (firstAdvance && input.joiningDate > firstAdvance) {
        throw AppError.conflict(`An advance was given to this driver on ${formatDate(firstAdvance)}, so the joining date must be on or before that day`);
      }
      if (firstPaidMonth && input.joiningDate.slice(0, 7) > firstPaidMonth) {
        throw AppError.conflict(`Salary is already paid for ${formatMonth(firstPaidMonth)}, so the joining date can't be after that month`);
      }
    }
    if (driver.leftDate && input.joiningDate > driver.leftDate) {
      throw AppError.badRequest('The joining date must be before the date the driver left');
    }

    const before = driver.toJSON();
    await driver.update({ ...input, siteId, updatedBy: actingUserId }, { transaction });
    await recordUpdate({ tenantId, entityType: 'Driver', entityId: driver.id, performedBy: actingUserId, before, after: driver }, { transaction });
  });

  return getDriver({ tenantId, auth, id });
}

// The driver stops working here. Their vehicle or machine is freed from the same day.
async function markLeft({ tenantId, auth, actingUserId, id, payload }) {
  await findVisibleDriver(tenantId, auth, id);
  const leftDate = requireDateUpToToday(payload.leftDate, 'Last working day');

  await sequelize.transaction(async (transaction) => {
    const driver = await findVisibleDriver(tenantId, auth, id, { transaction, lock: true });
    if (driver.employmentStatus === 'left') throw AppError.conflict('This driver is already marked as left');
    if (leftDate < driver.joiningDate) throw AppError.badRequest(`The last working day can't be before the joining date (${formatDate(driver.joiningDate)})`);

    const laterAttendance = await DriverAttendance.max('attendanceDate', {
      where: { tenantId, driverId: driver.id, attendanceDate: { [Op.gt]: leftDate } },
      transaction,
    });
    if (laterAttendance) {
      throw AppError.conflict(`Attendance is marked for this driver up to ${formatDate(laterAttendance)}. Choose that day or later, or clear that attendance first`);
    }
    const [laterAdvance, laterPaidMonth] = await Promise.all([
      DriverAdvance.max('advanceDate', { where: { tenantId, driverId: driver.id, status: 'active', advanceDate: { [Op.gt]: leftDate } }, transaction }),
      DriverSalaryPayment.max('salaryMonth', { where: { tenantId, driverId: driver.id, status: 'active', salaryMonth: { [Op.gt]: leftDate.slice(0, 7) } }, transaction }),
    ]);
    if (laterAdvance) {
      throw AppError.conflict(`An advance was given to this driver on ${formatDate(laterAdvance)}. The last working day can't be before that`);
    }
    if (laterPaidMonth) {
      throw AppError.conflict(`Salary is already paid for ${formatMonth(laterPaidMonth)}. The last working day can't be before that month`);
    }

    const open = await DriverAssignment.findOne({ where: { tenantId, driverId: driver.id, endDate: null }, transaction, lock: Transaction.LOCK.UPDATE });
    if (open) {
      if (leftDate < open.startDate) {
        throw AppError.conflict(`This driver was put on their current vehicle/machine on ${formatDate(open.startDate)}. The last working day can't be before that`);
      }
      const beforeAssignment = open.toJSON();
      await open.update({ endDate: leftDate, endedBy: actingUserId }, { transaction });
      await recordUpdate(
        { tenantId, entityType: 'DriverAssignment', entityId: open.id, performedBy: actingUserId, before: beforeAssignment, after: open },
        { transaction }
      );
    }

    const before = driver.toJSON();
    await driver.update({ employmentStatus: 'left', leftDate, updatedBy: actingUserId }, { transaction });
    await recordUpdate({ tenantId, entityType: 'Driver', entityId: driver.id, performedBy: actingUserId, before, after: driver }, { transaction });
  });

  return getDriver({ tenantId, auth, id });
}

async function markRejoined({ tenantId, auth, actingUserId, id }) {
  await sequelize.transaction(async (transaction) => {
    const driver = await findVisibleDriver(tenantId, auth, id, { transaction, lock: true });
    if (driver.employmentStatus === 'working') throw AppError.conflict('This driver is already working');
    await requireActiveSite(tenantId, driver.siteId, transaction);
    const before = driver.toJSON();
    await driver.update({ employmentStatus: 'working', leftDate: null, updatedBy: actingUserId }, { transaction });
    await recordUpdate({ tenantId, entityType: 'Driver', entityId: driver.id, performedBy: actingUserId, before, after: driver }, { transaction });
  });
  return getDriver({ tenantId, auth, id });
}

// A driver is removed for good only when nothing was ever recorded for them (an entry made by mistake). Anyone with
// history is marked as Left instead, so their attendance and salary records stay.
async function deleteDriver({ tenantId, auth, actingUserId, id, confirmation }) {
  assertDeleteConfirmed(confirmation);
  await findVisibleDriver(tenantId, auth, id);

  await sequelize.transaction(async (transaction) => {
    const driver = await findVisibleDriver(tenantId, auth, id, { transaction, lock: true });
    const where = { tenantId, driverId: driver.id };
    const [assignments, attendance, advances, payments] = await Promise.all([
      DriverAssignment.count({ where, transaction }),
      DriverAttendance.count({ where, transaction }),
      DriverAdvance.count({ where, transaction }),
      DriverSalaryPayment.count({ where, transaction }),
    ]);
    const linked = [
      [assignments, 'vehicle/machine assignment', 'vehicle/machine assignments'],
      [attendance, 'attendance day', 'attendance days'],
      [advances, 'advance', 'advances'],
      [payments, 'salary payment', 'salary payments'],
    ]
      .filter(([n]) => n > 0)
      .map(([n, one, many]) => `${n} ${n === 1 ? one : many}`);
    if (linked.length > 0) {
      throw AppError.conflict(`${driver.name} can't be deleted because they have ${linked.join(', ')}. Mark them as Left instead`);
    }

    const before = driver.toJSON();
    await driver.destroy({ transaction });
    await recordAudit({ tenantId, entityType: 'Driver', entityId: before.id, action: 'DELETED', before, performedBy: actingUserId }, { transaction });
  });

  return { id: Number(id) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Assignments: which vehicle or machine a driver is on. One driver, one asset, at a time.

async function assignmentsWithNames(tenantId, rows) {
  const [info, drivers, siteNames] = await Promise.all([
    assetInfo(tenantId, rows),
    driversById(tenantId, rows.map((r) => r.driverId)),
    siteNamesById(tenantId, rows.map((r) => r.siteId)),
  ]);
  return rows.map((r) => {
    const driver = drivers.get(r.driverId);
    return {
      ...r.toPublicJSON(),
      assetLabel: info.get(`${r.assetType}:${r.assetId}`)?.label ?? null,
      assetRecordId: info.get(`${r.assetType}:${r.assetId}`)?.recordId ?? null,
      driverName: driver?.name ?? null,
      driverCode: driver?.driverCode ?? null,
      siteName: siteNames.get(r.siteId) ?? null,
    };
  });
}

async function listAssignments({ tenantId, auth, query }) {
  const { page, limit, offset, order } = parseListQuery(query, {
    sortableFields: ['startDate', 'endDate'],
    defaultSort: 'startDate:desc',
  });

  const where = {};
  const siteIds = siteFilterIds(auth, query.siteId);
  if (siteIds) where.siteId = siteCondition(siteIds);
  const status = parseEnumFilter(query.status, ['current', 'ended'], 'Status');
  if (status === 'current') where.endDate = null;
  if (status === 'ended') where.endDate = { [Op.ne]: null };
  const assetType = parseEnumFilter(query.assetType, DriverAssignment.ASSET_TYPES, 'Asset type');
  if (assetType) where.assetType = assetType;
  if (query.assetId) where.assetId = String(query.assetId).slice(0, 64);
  if (query.driverId) {
    // Asking for one driver's history: allowed when the driver is one of the user's, wherever the assignments were.
    const driver = await findVisibleDriver(tenantId, auth, query.driverId);
    where.driverId = driver.id;
    delete where.siteId;
    if (query.siteId) where.siteId = siteCondition(siteFilterIds(auth, query.siteId));
  }

  const search = typeof query.search === 'string' ? query.search.trim() : '';
  if (search) {
    const [drivers, machineIds, vehicleIds] = await Promise.all([
      Driver.findAll({ where: { tenantId, ...driverSearchWhere(search) }, attributes: ['id'] }),
      machineAssetIdsMatchingRcpl(tenantId, search),
      vehicleAssetIdsMatchingRegistration(tenantId, search),
    ]);
    const or = [];
    if (drivers.length) or.push({ driverId: drivers.map((d) => d.id) });
    if (machineIds.length) or.push({ assetType: 'MACHINERY', assetId: machineIds });
    if (vehicleIds.length) or.push({ assetType: 'VEHICLE', assetId: vehicleIds });
    if (or.length === 0) return buildListResponse([], { page, limit, total: 0 });
    where[Op.or] = or;
  }

  const { rows, count } = await DriverAssignment.findAndCountAll({ where: { ...where, tenantId }, order: [...order, ['id', 'DESC']], limit, offset });
  return buildListResponse(await assignmentsWithNames(tenantId, rows), { page, limit, total: count });
}

function readAsset(payload) {
  const assetType = requireText(payload.assetType, 'Asset type', { max: 20 }).toUpperCase();
  if (!DriverAssignment.ASSET_TYPES.includes(assetType)) throw AppError.badRequest('Asset type must be Vehicle or Machinery');
  return { assetType, assetId: requireText(payload.assetId, assetType === 'VEHICLE' ? 'Vehicle' : 'Machine', { max: 64 }) };
}

// Closes an open assignment the day before `startDate`, or refuses when it began on or after that day.
async function closeBefore(open, startDate, { tenantId, actingUserId, transaction, who }) {
  if (open.startDate >= startDate) {
    throw AppError.conflict(`${who} since ${formatDate(open.startDate)}. The new assignment must start after that day`);
  }
  const before = open.toJSON();
  await open.update({ endDate: previousDay(startDate), endedBy: actingUserId }, { transaction });
  await recordUpdate({ tenantId, entityType: 'DriverAssignment', entityId: open.id, performedBy: actingUserId, before, after: open }, { transaction });
}

async function assertNoOverlap(where, startDate, { transaction, who }) {
  const clash = await DriverAssignment.findOne({ where: { ...where, endDate: { [Op.gte]: startDate } }, order: [['endDate', 'DESC']], transaction });
  if (clash) {
    throw AppError.conflict(`${who} from ${formatDate(clash.startDate)} to ${formatDate(clash.endDate)}. The new assignment must start after ${formatDate(clash.endDate)}`);
  }
}

async function createAssignment({ tenantId, auth, actingUserId, payload }) {
  const asset = readAsset(payload);
  const startDate = requireDateUpToToday(payload.startDate, 'From date');
  const notes = optionalTextWithLetters(payload.notes, 'Notes', { max: 500 });
  await findVisibleDriver(tenantId, auth, payload.driverId);

  const created = await sequelize.transaction(async (transaction) => {
    // The driver row, then the asset row: every change to either one's assignments takes turns behind these locks.
    const driver = await findVisibleDriver(tenantId, auth, payload.driverId, { transaction, lock: true });
    const assetRecord = await resolveAsset(tenantId, asset.assetType, asset.assetId, { transaction, auth, lock: Transaction.LOCK.UPDATE });
    const assetName = asset.assetType === 'VEHICLE' ? assetRecord.registrationNumber : Machinery.label(assetRecord);

    if (driver.employmentStatus !== 'working') throw AppError.badRequest(`${driver.name} is marked as left, so they can't be assigned`);
    if (assetRecord.status !== 'active') throw AppError.badRequest('This vehicle/machine is archived, so a driver cannot be assigned to it');
    if (startDate < driver.joiningDate) throw AppError.badRequest(`The from date can't be before ${driver.name} joined (${formatDate(driver.joiningDate)})`);

    const driverOpen = await DriverAssignment.findOne({ where: { tenantId, driverId: driver.id, endDate: null }, transaction, lock: Transaction.LOCK.UPDATE });
    const assetOpen = await DriverAssignment.findOne({ where: { tenantId, ...asset, endDate: null }, transaction, lock: Transaction.LOCK.UPDATE });
    if (driverOpen && assetOpen && driverOpen.id === assetOpen.id) throw AppError.conflict(`${driver.name} is already on ${assetName}`);

    if (driverOpen) {
      const labels = await assetLabels(tenantId, [driverOpen]);
      const onAsset = labels.get(`${driverOpen.assetType}:${driverOpen.assetId}`) ?? driverOpen.assetId;
      await closeBefore(driverOpen, startDate, { tenantId, actingUserId, transaction, who: `${driver.name} has been on ${onAsset}` });
    }
    if (assetOpen) {
      const other = await Driver.findOne({ where: { tenantId, id: assetOpen.driverId }, attributes: ['name'], transaction });
      await closeBefore(assetOpen, startDate, { tenantId, actingUserId, transaction, who: `${assetName} has been driven by ${other?.name ?? 'another driver'}` });
    }

    // Past assignments can't overlap the new one either.
    const others = [driverOpen?.id, assetOpen?.id].filter(Boolean);
    const exclude = others.length ? { id: { [Op.notIn]: others } } : {};
    await assertNoOverlap({ tenantId, driverId: driver.id, ...exclude }, startDate, { transaction, who: `${driver.name} was on another vehicle/machine` });
    await assertNoOverlap({ tenantId, ...asset, ...exclude }, startDate, { transaction, who: `${assetName} had another driver` });

    const siteId = assetRecord.currentSiteId ?? driver.siteId;
    const assignment = await DriverAssignment.create(
      { tenantId, driverId: driver.id, ...asset, siteId, startDate, endDate: null, notes, createdBy: actingUserId },
      { transaction }
    );
    await recordCreate({ tenantId, entityType: 'DriverAssignment', entityId: assignment.id, performedBy: actingUserId, after: assignment }, { transaction });

    // The driver goes where their vehicle or machine is.
    if (assetRecord.currentSiteId && Number(assetRecord.currentSiteId) !== Number(driver.siteId)) {
      const before = driver.toJSON();
      await driver.update({ siteId: assetRecord.currentSiteId, updatedBy: actingUserId }, { transaction });
      await recordUpdate({ tenantId, entityType: 'Driver', entityId: driver.id, performedBy: actingUserId, before, after: driver }, { transaction });
    }
    return assignment;
  });

  const [json] = await assignmentsWithNames(tenantId, [created]);
  return json;
}

async function findVisibleAssignment(tenantId, auth, id, { transaction, lock } = {}) {
  const assignment = await DriverAssignment.findOne({ where: { tenantId, id }, transaction, ...(lock ? { lock: Transaction.LOCK.UPDATE } : {}) });
  if (!assignment) throw AppError.notFound('Assignment not found');
  assertSiteAllowed(auth, assignment.siteId, 'Assignment not found');
  return assignment;
}

async function endAssignment({ tenantId, auth, actingUserId, id, payload }) {
  const endDate = requireDateUpToToday(payload.endDate, 'Last day');
  const found = await findVisibleAssignment(tenantId, auth, id);

  const ended = await sequelize.transaction(async (transaction) => {
    await Driver.findOne({ where: { tenantId, id: found.driverId }, transaction, lock: Transaction.LOCK.UPDATE });
    const assignment = await findVisibleAssignment(tenantId, auth, id, { transaction, lock: true });
    if (assignment.endDate !== null) throw AppError.conflict('This assignment has already ended');
    if (endDate < assignment.startDate) throw AppError.badRequest(`The last day can't be before the from date (${formatDate(assignment.startDate)})`);
    const before = assignment.toJSON();
    await assignment.update({ endDate, endedBy: actingUserId }, { transaction });
    await recordUpdate({ tenantId, entityType: 'DriverAssignment', entityId: assignment.id, performedBy: actingUserId, before, after: assignment }, { transaction });
    return assignment;
  });

  const [json] = await assignmentsWithNames(tenantId, [ended]);
  return json;
}

// For an assignment entered by mistake.
async function deleteAssignment({ tenantId, auth, actingUserId, id, confirmation }) {
  assertDeleteConfirmed(confirmation);
  const found = await findVisibleAssignment(tenantId, auth, id);
  await sequelize.transaction(async (transaction) => {
    await Driver.findOne({ where: { tenantId, id: found.driverId }, transaction, lock: Transaction.LOCK.UPDATE });
    const assignment = await findVisibleAssignment(tenantId, auth, id, { transaction, lock: true });
    const before = assignment.toJSON();
    await assignment.destroy({ transaction });
    await recordAudit({ tenantId, entityType: 'DriverAssignment', entityId: before.id, action: 'DELETED', before, performedBy: actingUserId }, { transaction });
  });
  return { id: Number(id) };
}

module.exports = {
  LICENCE_WARNING_DAYS,
  advanceBalanceOf,
  listDrivers,
  getDriver,
  createDriver,
  updateDriver,
  markLeft,
  markRejoined,
  deleteDriver,
  listAssignments,
  createAssignment,
  endAssignment,
  deleteAssignment,
};
