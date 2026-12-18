const { Op, Transaction } = require('sequelize');

const { Driver, DriverAssignment, Machinery, Site, Vehicle } = require('../models');
const AppError = require('../utils/AppError');
const { can } = require('../config/permissions');
const { requireNumber } = require('../utils/validation');
const { containsPattern } = require('../utils/queryOptions');
const { allowedSiteIds, includesSite, ownSiteFor, siteCondition } = require('./siteAccess');
const { requireBusinessDate, roundMoney, todayDateOnly } = require('./fuelCommon');

const MONTH_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;
const pad = (n) => String(n).padStart(2, '0');

const PAYMENT_MODES = ['cash', 'bank', 'upi', 'cheque'];

function canSeeSalary(auth) {
  return can(auth, 'DRIVER', 'SALARY');
}

function assertSalaryAllowed(auth) {
  if (!canSeeSalary(auth)) throw AppError.forbidden();
}

function assertDeleteConfirmed(confirmation) {
  if (confirmation !== 'DELETE') throw AppError.badRequest('Type DELETE to confirm this action.');
}

// 'YYYY-MM' → its first and last day and how many days it has. Never a month after the current one.
function readMonth(value, label = 'Month', { allowFuture = false } = {}) {
  if (typeof value !== 'string' || !MONTH_KEY.test(value)) throw AppError.badRequest(`${label} must be a month like 2026-04`);
  if (!allowFuture && value > todayDateOnly().slice(0, 7)) throw AppError.badRequest(`${label} cannot be after this month`);
  const [year, month] = value.split('-').map(Number);
  const days = new Date(year, month, 0).getDate();
  return { key: value, start: `${value}-01`, end: `${value}-${pad(days)}`, days };
}

// A date that has already come: today or earlier.
function requireDateUpToToday(value, label) {
  const date = requireBusinessDate(value, label);
  if (date > todayDateOnly()) throw AppError.badRequest(`${label} cannot be in the future`);
  return date;
}

function previousDay(dateOnly) {
  const [y, m, d] = dateOnly.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d - 1));
  return date.toISOString().slice(0, 10);
}

function formatDate(dateOnly) {
  if (!dateOnly) return '';
  const [y, m, d] = String(dateOnly).split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

function formatMonth(key) {
  const [y, m] = key.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
}

function formatRupees(value) {
  return `₹${Number(value).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// The site a new record is for: the user's only site, or one of theirs they named, or (Admin) any site named.
function readSiteId(auth, requested, label = 'Site') {
  const own = ownSiteFor(auth, requested);
  if (own !== null) return own;
  const id = requireNumber(requested, label, { min: 1 });
  if (!Number.isInteger(id)) throw AppError.badRequest(`${label} must be a valid site`);
  return id;
}

async function requireActiveSite(tenantId, siteId, transaction) {
  const site = await Site.findOne({ where: { tenantId, id: siteId }, transaction });
  if (!site) throw AppError.badRequest('Site not found');
  if (site.status !== 'active') throw AppError.badRequest('This site is archived. Choose an active site');
  return site;
}

// A driver is seen by the Admin, and by site staff whose sites include the driver's current site.
function driverSiteWhere(auth) {
  const siteIds = allowedSiteIds(auth);
  return siteIds === null ? {} : { siteId: siteCondition(siteIds) };
}

function isDriverVisible(auth, driver) {
  const siteIds = allowedSiteIds(auth);
  return siteIds === null || includesSite(siteIds, driver.siteId);
}

async function findVisibleDriver(tenantId, auth, id, { transaction, lock = false } = {}) {
  const driverId = Number(id);
  if (!Number.isInteger(driverId) || driverId < 1) throw AppError.notFound('Driver not found');
  const driver = await Driver.findOne({
    where: { tenantId, id: driverId },
    transaction,
    ...(lock ? { lock: Transaction.LOCK.UPDATE } : {}),
  });
  if (!driver || !isDriverVisible(auth, driver)) throw AppError.notFound('Driver not found');
  return driver;
}

// Was the driver on the payroll on this date (joined, and not yet left)?
function isEmployedOn(driver, dateOnly) {
  if (driver.joiningDate > dateOnly) return false;
  return !driver.leftDate || driver.leftDate >= dateOnly;
}

function isEmployedDuring(driver, from, to) {
  if (driver.joiningDate > to) return false;
  return !driver.leftDate || driver.leftDate >= from;
}

// For each asset, keyed "TYPE:assetId": its label ("MH12AB1234" for a vehicle, "RCPL · name" for a machine) and the
// record id its page is opened by.
async function assetInfo(tenantId, records) {
  const idsOf = (type) => [...new Set(records.filter((r) => r && r.assetType === type).map((r) => r.assetId))];
  const vehicleIds = idsOf('VEHICLE');
  const machineIds = idsOf('MACHINERY');

  const [vehicles, machines] = await Promise.all([
    vehicleIds.length ? Vehicle.findAll({ where: { tenantId, assetId: vehicleIds }, attributes: ['id', 'assetId', 'registrationNumber'] }) : [],
    machineIds.length ? Machinery.findAll({ where: { tenantId, assetId: machineIds }, attributes: ['id', 'assetId', 'name', 'rcpl'] }) : [],
  ]);

  const info = new Map();
  for (const v of vehicles) info.set(`VEHICLE:${v.assetId}`, { label: v.registrationNumber, recordId: v.id });
  for (const m of machines) info.set(`MACHINERY:${m.assetId}`, { label: Machinery.label(m), recordId: m.id });
  return info;
}

async function assetLabels(tenantId, records) {
  const info = await assetInfo(tenantId, records);
  return new Map([...info].map(([key, value]) => [key, value.label]));
}

// The vehicle or machine each driver is on now: Map driverId → { assetType, assetId, assetLabel, startDate, assignmentId }.
async function currentAssignmentsByDriver(tenantId, driverIds, { transaction } = {}) {
  const ids = [...new Set(driverIds)];
  if (ids.length === 0) return new Map();
  const rows = await DriverAssignment.findAll({ where: { tenantId, driverId: ids, endDate: null }, transaction });
  const info = await assetInfo(tenantId, rows);
  return new Map(
    rows.map((r) => [
      r.driverId,
      {
        assignmentId: r.id,
        assetType: r.assetType,
        assetId: r.assetId,
        assetLabel: info.get(`${r.assetType}:${r.assetId}`)?.label ?? null,
        assetRecordId: info.get(`${r.assetType}:${r.assetId}`)?.recordId ?? null,
        startDate: r.startDate,
      },
    ])
  );
}

async function driversById(tenantId, ids, { transaction } = {}) {
  const unique = [...new Set(ids.filter((id) => id != null))];
  if (unique.length === 0) return new Map();
  const drivers = await Driver.findAll({ where: { tenantId, id: unique }, attributes: ['id', 'driverCode', 'name', 'siteId', 'employmentStatus'], transaction });
  return new Map(drivers.map((d) => [d.id, d]));
}

// What a driver earned in a month from their attendance counts.
// Monthly: rate × paid days ÷ days in the month, where leave, week off and holiday days are paid.
// Daily wage: rate × days worked; leave, week off and holiday are unpaid.
function salaryFor({ salaryType, salaryRate, daysInMonth, counts }) {
  const worked = counts.present + counts.half_day * 0.5;
  const paidOff = (counts.leave ?? 0) + (counts.week_off ?? 0) + (counts.holiday ?? 0);
  const paidDays = salaryType === 'monthly' ? worked + paidOff : worked;
  const rate = salaryRate == null ? null : Number(salaryRate);
  const gross = rate == null ? null : roundMoney(salaryType === 'monthly' ? (rate * paidDays) / daysInMonth : rate * paidDays);
  return { paidDays, gross };
}

function emptyCounts() {
  return { present: 0, half_day: 0, leave: 0, week_off: 0, holiday: 0, absent: 0 };
}

// Driver ids matching a search on name, code, mobile or licence number.
function driverSearchWhere(search) {
  const like = { [Op.like]: containsPattern(search) };
  return { [Op.or]: [{ name: like }, { driverCode: like }, { mobile: like }, { licenceNumber: like }] };
}

module.exports = {
  PAYMENT_MODES,
  canSeeSalary,
  assertSalaryAllowed,
  assertDeleteConfirmed,
  readMonth,
  requireDateUpToToday,
  previousDay,
  formatDate,
  formatMonth,
  formatRupees,
  readSiteId,
  requireActiveSite,
  driverSiteWhere,
  isDriverVisible,
  findVisibleDriver,
  isEmployedOn,
  isEmployedDuring,
  assetInfo,
  assetLabels,
  currentAssignmentsByDriver,
  driversById,
  salaryFor,
  emptyCounts,
  driverSearchWhere,
};
