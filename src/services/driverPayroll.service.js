const { Op, QueryTypes, Transaction, fn, col } = require('sequelize');

const { sequelize, Driver, DriverAttendance, DriverAdvance, DriverAdvanceRecovery, DriverSalaryPayment } = require('../models');
const AppError = require('../utils/AppError');
const { optionalText, optionalTextWithLetters, optionalNumber, requireNumber } = require('../utils/validation');
const { parseListQuery, parseEnumFilter } = require('../utils/queryOptions');
const { buildListResponse } = require('../utils/listResponse');
const { recordAudit, recordArchive, recordCreate, recordUpdate } = require('./audit.service');
const { allowedSiteIds, includesSite, siteFilterIds, siteCondition, assertSiteAllowed } = require('./siteAccess');
const { requireBusinessDate, optionalDateFilter, roundMoney, todayDateOnly, siteNamesById } = require('./fuelCommon');
const { readMonthRange } = require('./monthRange');
const {
  PAYMENT_MODES,
  canSeeSalary,
  assertSalaryAllowed,
  assertDeleteConfirmed,
  readMonth,
  requireDateUpToToday,
  formatDate,
  formatMonth,
  formatRupees,
  readSiteId,
  requireActiveSite,
  isDriverVisible,
  findVisibleDriver,
  isEmployedOn,
  isEmployedDuring,
  currentAssignmentsByDriver,
  driversById,
  salaryFor,
  emptyCounts,
  driverSearchWhere,
} = require('./driverCommon');

const MAX_ENTRIES = 500;
const MAX_AMOUNT = 10000000;

const STATUS_LABELS = { present: 'Present', half_day: 'Half day', absent: 'Absent', leave: 'Leave', week_off: 'Week off', holiday: 'Holiday' };

// ---------------------------------------------------------------------------------------------------------------------
// Shared reads

// Attendance counts per driver between two dates (all sites): Map driverId → { present, half_day, leave, absent }.
async function attendanceCounts(tenantId, driverIds, from, to, { transaction } = {}) {
  const counts = new Map(driverIds.map((id) => [id, emptyCounts()]));
  if (driverIds.length === 0) return counts;
  const rows = await DriverAttendance.findAll({
    where: { tenantId, driverId: driverIds, attendanceDate: { [Op.between]: [from, to] } },
    attributes: ['driverId', 'status', [fn('COUNT', col('id')), 'days']],
    group: ['driverId', 'status'],
    raw: true,
    transaction,
  });
  for (const r of rows) counts.get(r.driverId)[r.status] = Number(r.days);
  return counts;
}

// Days in [from, to] the driver was employed and could have been marked, up to today.
function markableDays(driver, from, to) {
  const today = todayDateOnly();
  const start = driver.joiningDate > from ? driver.joiningDate : from;
  let end = driver.leftDate && driver.leftDate < to ? driver.leftDate : to;
  if (end > today) end = today;
  if (start > end) return 0;
  const toUtc = (d) => Date.UTC(...d.split('-').map((n, i) => (i === 1 ? Number(n) - 1 : Number(n))));
  return Math.round((toUtc(end) - toUtc(start)) / 86400000) + 1;
}

function countsTotal(counts) {
  return counts.present + counts.half_day + counts.leave + counts.week_off + counts.holiday + counts.absent;
}

async function paidDriverIds(tenantId, driverIds, monthKey, { transaction } = {}) {
  if (driverIds.length === 0) return new Set();
  const rows = await DriverSalaryPayment.findAll({
    where: { tenantId, driverId: driverIds, salaryMonth: monthKey, status: 'active' },
    attributes: ['driverId'],
    transaction,
  });
  return new Set(rows.map((r) => r.driverId));
}

// Advance balance (given − already recovered from salary) for several drivers at once.
async function advanceBalances(tenantId, driverIds) {
  const balances = new Map(driverIds.map((id) => [id, { given: 0, recovered: 0, balance: 0 }]));
  if (driverIds.length === 0) return balances;
  const [given, recovered] = await Promise.all([
    DriverAdvance.findAll({
      where: { tenantId, driverId: driverIds, status: 'active' },
      attributes: ['driverId', [fn('SUM', col('amount')), 'total']],
      group: ['driverId'],
      raw: true,
    }),
    DriverSalaryPayment.findAll({
      where: { tenantId, driverId: driverIds, status: 'active' },
      attributes: ['driverId', [fn('SUM', col('advance_deduction')), 'total']],
      group: ['driverId'],
      raw: true,
    }),
  ]);
  for (const r of given) balances.get(r.driverId).given = Number(r.total);
  for (const r of recovered) balances.get(r.driverId).recovered = Number(r.total);
  for (const b of balances.values()) b.balance = roundMoney(b.given - b.recovered);
  return balances;
}

// ---------------------------------------------------------------------------------------------------------------------
// Advance repayment plans: a one-time advance is asked for in full from the next salary; an EMI advance asks for its
// monthly EMI from its first month on, until it is recovered. A short salary just leaves more for later months.

const MAX_EMI_MONTHS = 60;

function addMonths(key, count) {
  const [year, month] = key.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1 + count, 1)).toISOString().slice(0, 7);
}

// Recovered so far per advance. A recovery counts only while its salary payment is active.
async function recoveredByAdvance(tenantId, advanceIds, { transaction } = {}) {
  const recovered = new Map(advanceIds.map((id) => [id, 0]));
  if (advanceIds.length === 0) return recovered;
  const rows = await DriverAdvanceRecovery.findAll({ where: { tenantId, advanceId: advanceIds }, attributes: ['advanceId', 'paymentId', 'amount'], transaction });
  if (rows.length === 0) return recovered;
  const active = await DriverSalaryPayment.findAll({ where: { tenantId, id: [...new Set(rows.map((r) => r.paymentId))], status: 'active' }, attributes: ['id'], transaction });
  const activeIds = new Set(active.map((p) => p.id));
  for (const r of rows) if (activeIds.has(r.paymentId)) recovered.set(r.advanceId, roundMoney(recovered.get(r.advanceId) + Number(r.amount)));
  return recovered;
}

function planOf(advance, recovered) {
  return { ...advance.toPublicJSON(), recovered, remaining: roundMoney(Math.max(0, Number(advance.amount) - recovered)) };
}

// What an advance asks to be deducted from the salary of a month.
function dueIn(plan, monthKey) {
  if (plan.remaining <= 0) return 0;
  if (plan.repayment !== 'emi') return plan.remaining;
  if (plan.emiStartMonth > monthKey) return 0;
  return roundMoney(Math.min(plan.emiAmount, plan.remaining));
}

// Every active advance of each driver, oldest first, with what is recovered and what is left.
async function advancePlans(tenantId, driverIds, { transaction } = {}) {
  const byDriver = new Map(driverIds.map((id) => [id, []]));
  if (driverIds.length === 0) return byDriver;
  const advances = await DriverAdvance.findAll({
    where: { tenantId, driverId: driverIds, status: 'active' },
    order: [['advanceDate', 'ASC'], ['id', 'ASC']],
    transaction,
  });
  const recovered = await recoveredByAdvance(tenantId, advances.map((a) => a.id), { transaction });
  for (const a of advances) byDriver.get(a.driverId).push(planOf(a, recovered.get(a.id)));
  return byDriver;
}

// Splits one salary's advance deduction across the driver's advances: EMIs due that month first, then one-time
// advances, then anything more pays EMIs off early (oldest first). Returns [{ advanceId, amount }].
function allocateDeduction(plans, monthKey, deduction) {
  let left = Math.round(deduction * 100);
  const taken = new Map();
  const take = (plan, limit) => {
    const already = taken.get(plan.id) ?? 0;
    const paise = Math.min(left, Math.round(limit * 100), Math.round(plan.remaining * 100) - already);
    if (paise <= 0) return;
    taken.set(plan.id, already + paise);
    left -= paise;
  };
  for (const plan of plans) if (plan.repayment === 'emi') take(plan, dueIn(plan, monthKey));
  for (const plan of plans) if (plan.repayment !== 'emi') take(plan, plan.remaining);
  for (const plan of plans) if (plan.repayment === 'emi') take(plan, plan.remaining);
  if (left > 0) throw AppError.badRequest('The advance deducted is more than the advance still to be recovered');
  return [...taken].map(([advanceId, paise]) => ({ advanceId, amount: paise / 100 }));
}

function duePlanJSON(plan, monthKey) {
  const { id, advanceDate, amount, repayment, emiMonths, emiAmount, emiStartMonth, recovered, remaining } = plan;
  return { id, advanceDate, amount, repayment, emiMonths, emiAmount, emiStartMonth, recovered, remaining, due: dueIn(plan, monthKey) };
}

function driverSummary(driver, currentAssignment) {
  return {
    id: driver.id,
    driverCode: driver.driverCode,
    name: driver.name,
    siteId: driver.siteId,
    salaryType: driver.salaryType,
    employmentStatus: driver.employmentStatus,
    joiningDate: driver.joiningDate,
    leftDate: driver.leftDate,
    currentAssignment: currentAssignment ?? null,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Attendance

// The drivers to mark at some sites on a date: those working there now, plus anyone already marked there that day.
// siteIds null means every site.
async function driversForDay(tenantId, siteIds, date, { transaction, lock = false } = {}) {
  let siteWhere = {};
  if (siteIds) {
    const markedHere = await DriverAttendance.findAll({
      where: { tenantId, siteId: siteCondition(siteIds), attendanceDate: date },
      attributes: ['driverId'],
      transaction,
    });
    siteWhere = { [Op.or]: [{ siteId: siteCondition(siteIds) }, ...(markedHere.length ? [{ id: markedHere.map((r) => r.driverId) }] : [])] };
  }
  const drivers = await Driver.findAll({
    where: {
      tenantId,
      joiningDate: { [Op.lte]: date },
      [Op.and]: [{ [Op.or]: [{ leftDate: null }, { leftDate: { [Op.gte]: date } }] }, siteWhere],
    },
    order: [['name', 'ASC'], ['id', 'ASC']],
    transaction,
    ...(lock ? { lock: Transaction.LOCK.UPDATE } : {}),
  });
  return drivers;
}

function blankSite(value) {
  return value === undefined || value === null || value === '';
}

// The site a day is marked at: the one asked for, or a single-site user's own site. Null means "all my sites" (every
// site for the Admin): each driver is then marked at the site they're already marked at that day, else their own site.
function daySite(auth, requested) {
  const allowed = allowedSiteIds(auth);
  if (blankSite(requested) && (allowed === null || allowed.length > 1)) return null;
  const siteId = readSiteId(auth, requested);
  assertSiteAllowed(auth, siteId, 'Site not found');
  return siteId;
}

async function getAttendanceDay({ tenantId, auth, query }) {
  const siteId = daySite(auth, query.siteId);
  const date = requireBusinessDate(query.date, 'Date');

  const drivers = await driversForDay(tenantId, siteId ? [siteId] : allowedSiteIds(auth), date);
  const ids = drivers.map((d) => d.id);
  const [records, current, paid] = await Promise.all([
    ids.length ? DriverAttendance.findAll({ where: { tenantId, driverId: ids, attendanceDate: date } }) : [],
    currentAssignmentsByDriver(tenantId, ids),
    paidDriverIds(tenantId, ids, date.slice(0, 7)),
  ]);
  const byDriver = new Map(records.map((r) => [r.driverId, r]));

  const rows = drivers.map((d) => {
    const record = byDriver.get(d.id);
    return {
      ...driverSummary(d, current.get(d.id)),
      status: record?.status ?? null,
      note: record?.note ?? null,
      markedAtSiteId: record?.siteId ?? null,
      salaryPaid: paid.has(d.id),
    };
  });
  const summary = { total: rows.length, present: 0, half_day: 0, leave: 0, week_off: 0, holiday: 0, absent: 0, notMarked: 0 };
  for (const r of rows) {
    if (r.status) summary[r.status] += 1;
    else summary.notMarked += 1;
  }
  return { siteId, date, drivers: rows, summary };
}

function readEntries(payload) {
  const entries = Array.isArray(payload.entries) ? payload.entries : null;
  if (!entries || entries.length === 0) throw AppError.badRequest('Mark attendance for at least one driver');
  if (entries.length > MAX_ENTRIES) throw AppError.badRequest(`At most ${MAX_ENTRIES} drivers can be saved at once`);
  const seen = new Set();
  return entries.map((entry, index) => {
    const driverId = requireNumber(entry?.driverId, `Driver on row ${index + 1}`, { min: 1 });
    if (seen.has(driverId)) throw AppError.badRequest('The same driver is listed twice');
    seen.add(driverId);
    const status = entry.status === null || entry.status === '' || entry.status === undefined ? null : String(entry.status);
    if (status !== null && !DriverAttendance.STATUSES.includes(status)) {
      throw AppError.badRequest('Attendance must be Present, Half day, Leave, Week off, Holiday or Absent');
    }
    return { driverId, status, note: status ? optionalText(entry.note, 'Note', { max: 255 }) : null };
  });
}

// Saves a whole day at a site (or at all the user's sites) in one go. A row with no status clears that driver's mark.
async function saveAttendanceDay({ tenantId, auth, actingUserId, payload }) {
  const siteId = daySite(auth, payload.siteId);
  const date = requireBusinessDate(payload.date, 'Date');
  if (date > todayDateOnly()) throw AppError.badRequest("Attendance can't be marked for a future date");
  const entries = readEntries(payload);
  const scope = siteId ? [siteId] : allowedSiteIds(auth);

  const changes = await sequelize.transaction(async (transaction) => {
    const activeSites = new Set();
    const requireActive = async (id) => {
      if (activeSites.has(Number(id))) return;
      await requireActiveSite(tenantId, id, transaction);
      activeSites.add(Number(id));
    };
    if (siteId) await requireActive(siteId);
    // Locking the drivers makes a salary payment for them wait until this save is done, and the other way round.
    const drivers = await driversForDay(tenantId, scope, date, { transaction, lock: true });
    const byId = new Map(drivers.map((d) => [d.id, d]));
    const paid = await paidDriverIds(tenantId, [...byId.keys()], date.slice(0, 7), { transaction });
    const existing = await DriverAttendance.findAll({
      where: { tenantId, driverId: entries.map((e) => e.driverId), attendanceDate: date },
      transaction,
      lock: Transaction.LOCK.UPDATE,
    });
    const existingByDriver = new Map(existing.map((r) => [r.driverId, r]));

    const done = [];
    for (const entry of entries) {
      const driver = byId.get(entry.driverId);
      if (!driver || !isDriverVisible(auth, driver) || !isEmployedOn(driver, date)) {
        throw AppError.badRequest('One of the drivers is not working at this site on this date. Reload the page and try again');
      }
      const record = existingByDriver.get(entry.driverId);
      // With all sites, a mark stays at the site it was made at; a new one goes to the driver's own site.
      const markSiteId = siteId ?? record?.siteId ?? driver.siteId;
      const unchanged = record ? record.status === entry.status && (record.note ?? null) === entry.note && record.siteId === markSiteId : entry.status === null;
      if (unchanged) continue;
      if (paid.has(driver.id)) {
        throw AppError.conflict(`${driver.name}'s salary for ${formatMonth(date.slice(0, 7))} is already paid, so their attendance for that month can't be changed. Delete the salary payment first`);
      }
      if (scope && !includesSite(scope, markSiteId)) {
        throw AppError.badRequest(`${driver.name} is already marked at a site you don't cover on this date`);
      }
      if (entry.status !== null) await requireActive(markSiteId);

      if (entry.status === null) {
        await record.destroy({ transaction });
        done.push({ driverId: driver.id, siteId: record.siteId, from: record.status, to: null });
      } else if (record) {
        done.push({ driverId: driver.id, siteId: markSiteId, from: record.status, to: entry.status });
        await record.update({ status: entry.status, note: entry.note, siteId: markSiteId, markedBy: actingUserId }, { transaction });
      } else {
        await DriverAttendance.create(
          { tenantId, driverId: driver.id, siteId: markSiteId, attendanceDate: date, status: entry.status, note: entry.note, markedBy: actingUserId },
          { transaction }
        );
        done.push({ driverId: driver.id, siteId: markSiteId, from: null, to: entry.status });
      }
    }

    // One audit entry per site and day, as when the day is marked one site at a time.
    const bySite = new Map();
    for (const { siteId: changeSiteId, ...change } of done) {
      if (!bySite.has(changeSiteId)) bySite.set(changeSiteId, []);
      bySite.get(changeSiteId).push(change);
    }
    for (const [changeSiteId, siteChanges] of bySite) {
      await recordAudit(
        {
          tenantId,
          entityType: 'DriverAttendance',
          entityId: `${changeSiteId}:${date}`,
          action: 'UPDATED',
          after: { siteId: changeSiteId, date, changes: siteChanges },
          performedBy: actingUserId,
        },
        { transaction }
      );
    }
    return done;
  });

  const day = await getAttendanceDay({ tenantId, auth, query: { siteId: siteId ?? '', date } });
  return { ...day, changed: changes.length };
}

// A month at a glance: one row per driver, one cell per day.
async function getAttendanceRegister({ tenantId, auth, query }) {
  const month = readMonth(query.month);
  let drivers;
  // The sites the register covers: marks made elsewhere are still shown, flagged, but not counted. Null counts all.
  let siteIds = null;
  if (query.driverId) {
    drivers = [await findVisibleDriver(tenantId, auth, query.driverId)];
  } else {
    siteIds = siteFilterIds(auth, query.siteId);
    const markedAt = await DriverAttendance.findAll({
      where: { tenantId, attendanceDate: { [Op.between]: [month.start, month.end] }, ...(siteIds ? { siteId: siteCondition(siteIds) } : {}) },
      attributes: [[fn('DISTINCT', col('driver_id')), 'driverId']],
      raw: true,
    });
    const where = siteIds
      ? { [Op.or]: [{ siteId: siteCondition(siteIds) }, ...(markedAt.length ? [{ id: markedAt.map((r) => r.driverId) }] : [])] }
      : {};
    drivers = await Driver.findAll({ where: { ...where, tenantId }, order: [['name', 'ASC'], ['id', 'ASC']] });
    drivers = drivers.filter((d) => isEmployedDuring(d, month.start, month.end));
  }

  const ids = drivers.map((d) => d.id);
  const [records, paid] = await Promise.all([
    ids.length ? DriverAttendance.findAll({ where: { tenantId, driverId: ids, attendanceDate: { [Op.between]: [month.start, month.end] } } }) : [],
    paidDriverIds(tenantId, ids, month.key),
  ]);
  const byDriver = new Map(ids.map((id) => [id, {}]));
  for (const r of records) {
    const otherSite = siteIds !== null && !includesSite(siteIds, r.siteId);
    byDriver.get(r.driverId)[Number(r.attendanceDate.slice(8, 10))] = { status: r.status, siteId: r.siteId, note: r.note, ...(otherSite ? { otherSite } : {}) };
  }

  const withSalary = canSeeSalary(auth);
  const rows = drivers.map((d) => {
    const days = byDriver.get(d.id);
    const counts = emptyCounts();
    for (const cell of Object.values(days)) if (!cell.otherSite) counts[cell.status] += 1;
    // A day marked at any site is not "not marked".
    const notMarked = Math.max(0, markableDays(d, month.start, month.end) - Object.keys(days).length);
    const { paidDays } = salaryFor({ salaryType: d.salaryType, salaryRate: null, daysInMonth: month.days, counts });
    return {
      ...driverSummary(d),
      days,
      counts,
      notMarked,
      ...(withSalary ? { paidDays } : {}),
      salaryPaid: paid.has(d.id),
    };
  });
  return { month: month.key, daysInMonth: month.days, drivers: rows };
}

// A month's changes, grouped by driver to keep the request small: [{ driverId, days: { "5": "present", "6": null } }].
// A day set to null clears that day's mark.
function readMonthEntries(payload, month) {
  const rows = Array.isArray(payload.drivers) ? payload.drivers : null;
  if (!rows || rows.length === 0) throw AppError.badRequest('Change at least one day before saving');
  if (rows.length > MAX_ENTRIES) throw AppError.badRequest(`At most ${MAX_ENTRIES} drivers can be saved at once`);
  const seen = new Set();
  const cells = [];
  rows.forEach((row, index) => {
    const driverId = requireNumber(row?.driverId, `Driver on row ${index + 1}`, { min: 1 });
    if (seen.has(driverId)) throw AppError.badRequest('The same driver is listed twice');
    seen.add(driverId);
    const days = row.days && typeof row.days === 'object' && !Array.isArray(row.days) ? row.days : null;
    if (!days || Object.keys(days).length === 0) throw AppError.badRequest(`Driver on row ${index + 1} has no days to save`);
    for (const [key, value] of Object.entries(days)) {
      const day = Number(key);
      if (!/^\d{1,2}$/.test(key) || day < 1 || day > month.days) throw AppError.badRequest(`Day ${key} is not in ${formatMonth(month.key)}`);
      const status = value === null || value === '' ? null : String(value);
      if (status !== null && !DriverAttendance.STATUSES.includes(status)) {
        throw AppError.badRequest('Attendance must be Present, Half day, Leave, Week off, Holiday or Absent');
      }
      cells.push({ driverId, date: `${month.key}-${String(day).padStart(2, '0')}`, status });
    }
  });
  return cells;
}

// Saves many drivers' days of one month in one go: all of it, or none of it. The same rules as marking a day apply to
// every day. A mark already made at another site can't be changed from one site's register, and a changed mark keeps
// its note.
async function saveAttendanceMonth({ tenantId, auth, actingUserId, payload }) {
  const siteId = daySite(auth, payload.siteId);
  const month = readMonth(payload.month);
  const cells = readMonthEntries(payload, month);
  const today = todayDateOnly();
  const future = cells.find((c) => c.date > today);
  if (future) throw AppError.badRequest(`Attendance can't be marked for a future date (${formatDate(future.date)})`);
  // The sites the save may mark at: the chosen one, or all the user's sites (null: every site, for the Admin).
  const scope = siteId ? [siteId] : allowedSiteIds(auth);
  const driverIds = [...new Set(cells.map((c) => c.driverId))];

  const changes = await sequelize.transaction(async (transaction) => {
    const activeSites = new Set();
    const requireActive = async (id) => {
      if (activeSites.has(Number(id))) return;
      await requireActiveSite(tenantId, id, transaction);
      activeSites.add(Number(id));
    };
    if (siteId) await requireActive(siteId);
    // Locking the drivers makes a salary payment for them wait until this save is done, and the other way round.
    const drivers = await Driver.findAll({
      where: { tenantId, id: driverIds },
      order: [['name', 'ASC'], ['id', 'ASC']],
      transaction,
      lock: Transaction.LOCK.UPDATE,
    });
    const byId = new Map(drivers.map((d) => [d.id, d]));
    const paid = await paidDriverIds(tenantId, driverIds, month.key, { transaction });
    const existing = await DriverAttendance.findAll({
      where: { tenantId, driverId: driverIds, attendanceDate: { [Op.between]: [month.start, month.end] } },
      transaction,
      lock: Transaction.LOCK.UPDATE,
    });
    const existingByDay = new Map(existing.map((r) => [`${r.driverId}:${r.attendanceDate}`, r]));

    const done = [];
    const toCreate = [];
    for (const cell of cells) {
      const driver = byId.get(cell.driverId);
      if (!driver) throw AppError.badRequest('One of the drivers was not found. Reload the page and try again');
      const record = existingByDay.get(`${cell.driverId}:${cell.date}`);
      const unchanged = record ? record.status === cell.status : cell.status === null;
      if (unchanged) continue;

      const on = formatDate(cell.date);
      if (!isEmployedOn(driver, cell.date)) throw AppError.badRequest(`${driver.name} was not working on ${on}`);
      if (record && scope && !includesSite(scope, record.siteId)) {
        throw AppError.badRequest(
          siteId
            ? `${driver.name} is marked at another site on ${on}. Change it from that site's register`
            : `${driver.name} is already marked at a site you don't cover on ${on}`
        );
      }
      // Like a day's list: a driver can be marked at these sites if they work there now, or are already marked there.
      if (!record && scope && !includesSite(scope, driver.siteId)) {
        throw AppError.badRequest(`${driver.name} doesn't work at this site, so they can't be marked here on ${on}`);
      }
      if (paid.has(driver.id)) {
        throw AppError.conflict(`${driver.name}'s salary for ${formatMonth(month.key)} is already paid, so their attendance for that month can't be changed. Delete the salary payment first`);
      }
      const markSiteId = record?.siteId ?? siteId ?? driver.siteId;
      if (cell.status !== null) await requireActive(markSiteId);

      if (cell.status === null) {
        await record.destroy({ transaction });
        done.push({ driverId: driver.id, siteId: record.siteId, date: cell.date, from: record.status, to: null });
      } else if (record) {
        done.push({ driverId: driver.id, siteId: markSiteId, date: cell.date, from: record.status, to: cell.status });
        await record.update({ status: cell.status, markedBy: actingUserId }, { transaction });
      } else {
        toCreate.push({ tenantId, driverId: driver.id, siteId: markSiteId, attendanceDate: cell.date, status: cell.status, note: null, markedBy: actingUserId });
        done.push({ driverId: driver.id, siteId: markSiteId, date: cell.date, from: null, to: cell.status });
      }
    }
    if (toCreate.length) await DriverAttendance.bulkCreate(toCreate, { transaction });

    // One audit entry per site for the month.
    const bySite = new Map();
    for (const { siteId: changeSiteId, ...change } of done) {
      if (!bySite.has(changeSiteId)) bySite.set(changeSiteId, []);
      bySite.get(changeSiteId).push(change);
    }
    for (const [changeSiteId, siteChanges] of bySite) {
      await recordAudit(
        {
          tenantId,
          entityType: 'DriverAttendance',
          entityId: `${changeSiteId}:${month.key}`,
          action: 'UPDATED',
          after: { siteId: changeSiteId, month: month.key, changes: siteChanges },
          performedBy: actingUserId,
        },
        { transaction }
      );
    }
    return done;
  });

  const register = await getAttendanceRegister({ tenantId, auth, query: { month: month.key, siteId: siteId ?? '' } });
  return { ...register, changed: changes.length };
}

// ---------------------------------------------------------------------------------------------------------------------
// Salary sheet and payments

async function getSalarySheet({ tenantId, auth, query }) {
  assertSalaryAllowed(auth);
  const month = readMonth(query.month);
  const siteIds = siteFilterIds(auth, query.siteId);
  const siteWhere = siteIds ? { siteId: siteCondition(siteIds) } : {};

  const payments = await DriverSalaryPayment.findAll({ where: { tenantId, salaryMonth: month.key, status: 'active', ...siteWhere } });
  const driverWhere = siteIds ? { [Op.or]: [siteWhere, ...(payments.length ? [{ id: payments.map((p) => p.driverId) }] : [])] } : {};
  const drivers = (await Driver.findAll({ where: { ...driverWhere, tenantId }, order: [['name', 'ASC'], ['id', 'ASC']] })).filter((d) => payments.some((p) => p.driverId === d.id) || isEmployedDuring(d, month.start, month.end));

  const ids = drivers.map((d) => d.id);
  const [counts, balances, current, plans] = await Promise.all([
    attendanceCounts(tenantId, ids, month.start, month.end),
    advanceBalances(tenantId, ids),
    currentAssignmentsByDriver(tenantId, ids),
    advancePlans(tenantId, ids),
  ]);
  const paymentByDriver = new Map(payments.map((p) => [p.driverId, p]));

  const rows = drivers.map((d) => {
    const c = counts.get(d.id);
    const { paidDays, gross } = salaryFor({ salaryType: d.salaryType, salaryRate: d.salaryRate, daysInMonth: month.days, counts: c });
    const balance = balances.get(d.id);
    // What this month's salary should recover: the EMIs due plus every one-time advance, never more than is earned.
    const open = plans.get(d.id).filter((p) => p.remaining > 0).map((p) => duePlanJSON(p, month.key));
    const emiDue = roundMoney(open.filter((p) => p.repayment === 'emi').reduce((t, p) => t + p.due, 0));
    const oneTimeDue = roundMoney(open.filter((p) => p.repayment !== 'emi').reduce((t, p) => t + p.due, 0));
    const suggestedDeduction = gross == null ? 0 : roundMoney(Math.min(emiDue + oneTimeDue, gross));
    const payment = paymentByDriver.get(d.id);
    return {
      ...driverSummary(d, current.get(d.id)),
      salaryRate: d.salaryRate == null ? null : Number(d.salaryRate),
      counts: c,
      notMarked: Math.max(0, markableDays(d, month.start, month.end) - countsTotal(c)),
      paidDays,
      grossAmount: gross,
      advanceBalance: balance.balance,
      advanceDue: { emi: emiDue, oneTime: oneTimeDue, total: roundMoney(emiDue + oneTimeDue) },
      advances: open,
      suggestedDeduction,
      netPayable: gross == null ? null : roundMoney(gross - suggestedDeduction),
      payment: payment ? payment.toPublicJSON() : null,
    };
  });

  const sum = (pick) => roundMoney(rows.reduce((total, r) => total + (Number(pick(r)) || 0), 0));
  const paidRows = rows.filter((r) => r.payment);
  const unpaid = rows.filter((r) => !r.payment);
  return {
    month: month.key,
    daysInMonth: month.days,
    drivers: rows,
    totals: {
      drivers: rows.length,
      paid: paidRows.length,
      unpaid: unpaid.length,
      netPaid: sum((r) => r.payment?.netAmount),
      netPayable: roundMoney(unpaid.reduce((total, r) => total + (Number(r.netPayable) || 0), 0)),
      advanceBalance: sum((r) => r.advanceBalance),
    },
  };
}

function readPaymentMode(value) {
  const mode = typeof value === 'string' && value ? value.trim().toLowerCase() : 'cash';
  if (!PAYMENT_MODES.includes(mode)) throw AppError.badRequest('Payment mode must be Cash, Bank transfer, UPI or Cheque');
  return mode;
}

function readAmount(value, label, { required = false } = {}) {
  const amount = required ? requireNumber(value, label, { min: 0, max: MAX_AMOUNT }) : optionalNumber(value, label, { min: 0, max: MAX_AMOUNT });
  return amount === null ? 0 : roundMoney(amount);
}

async function createPayment({ tenantId, auth, actingUserId, payload }) {
  assertSalaryAllowed(auth);
  const month = readMonth(payload.month, 'Salary month');
  const paidDate = requireDateUpToToday(payload.paidDate, 'Paid on');
  if (paidDate < month.start) throw AppError.badRequest(`The payment date can't be before ${formatDate(month.start)}`);
  const paymentMode = readPaymentMode(payload.paymentMode);
  const otherAddition = readAmount(payload.otherAddition, 'Other additions');
  const otherDeduction = readAmount(payload.otherDeduction, 'Other deductions');
  const advanceDeduction = readAmount(payload.advanceDeduction, 'Advance deducted');
  const notes = optionalTextWithLetters(payload.notes, 'Notes', { max: 500 });
  if ((otherAddition > 0 || otherDeduction > 0) && !notes) {
    throw AppError.badRequest('Write a note saying what the other additions or deductions are for');
  }
  await findVisibleDriver(tenantId, auth, payload.driverId);

  const created = await sequelize.transaction(async (transaction) => {
    const driver = await findVisibleDriver(tenantId, auth, payload.driverId, { transaction, lock: true });
    if (!isEmployedDuring(driver, month.start, month.end)) throw AppError.badRequest(`${driver.name} was not working in ${formatMonth(month.key)}`);
    if (driver.salaryRate == null) throw AppError.badRequest(`Set ${driver.name}'s salary first (edit the driver)`);
    const already = await DriverSalaryPayment.findOne({ where: { tenantId, driverId: driver.id, salaryMonth: month.key, status: 'active' }, transaction });
    if (already) throw AppError.conflict(`${driver.name}'s salary for ${formatMonth(month.key)} is already paid`);

    const counts = (await attendanceCounts(tenantId, [driver.id], month.start, month.end, { transaction })).get(driver.id);
    const { paidDays, gross } = salaryFor({ salaryType: driver.salaryType, salaryRate: driver.salaryRate, daysInMonth: month.days, counts });
    if (paidDays === 0 && otherAddition === 0) {
      throw AppError.badRequest(`${driver.name} has no paid days in ${formatMonth(month.key)}. Mark their attendance first`);
    }

    const plans = (await advancePlans(tenantId, [driver.id], { transaction })).get(driver.id);
    const balance = roundMoney(plans.reduce((t, p) => t + p.remaining, 0));
    if (advanceDeduction > balance) {
      throw AppError.badRequest(`Only ${formatRupees(balance)} of advance is still to be recovered from ${driver.name}`);
    }
    const recoveries = allocateDeduction(plans, month.key, advanceDeduction);
    const netAmount = roundMoney(gross + otherAddition - advanceDeduction - otherDeduction);
    if (netAmount < 0) throw AppError.badRequest('The deductions are more than the salary earned. Deduct less this month');

    const payment = await DriverSalaryPayment.create(
      {
        tenantId,
        driverId: driver.id,
        siteId: driver.siteId,
        salaryMonth: month.key,
        salaryType: driver.salaryType,
        salaryRate: driver.salaryRate,
        daysInMonth: month.days,
        presentDays: counts.present,
        halfDays: counts.half_day,
        leaveDays: counts.leave,
        weekOffDays: counts.week_off,
        holidayDays: counts.holiday,
        absentDays: counts.absent,
        paidDays,
        grossAmount: gross,
        otherAddition,
        advanceDeduction,
        otherDeduction,
        netAmount,
        paidDate,
        paymentMode,
        notes,
        createdBy: actingUserId,
      },
      { transaction }
    );
    if (recoveries.length) {
      await DriverAdvanceRecovery.bulkCreate(
        recoveries.map((r) => ({ ...r, tenantId, driverId: driver.id, paymentId: payment.id })),
        { transaction }
      );
    }
    await recordCreate(
      { tenantId, entityType: 'DriverSalaryPayment', entityId: payment.id, performedBy: actingUserId, after: { ...payment.toJSON(), advanceRecoveries: recoveries } },
      { transaction }
    );
    return payment;
  });

  const [json] = await withDriverNames(tenantId, [created]);
  return json;
}

async function withDriverNames(tenantId, rows) {
  const [drivers, siteNames] = await Promise.all([driversById(tenantId, rows.map((r) => r.driverId)), siteNamesById(tenantId, rows.map((r) => r.siteId))]);
  return rows.map((r) => ({
    ...r.toPublicJSON(),
    driverName: drivers.get(r.driverId)?.name ?? null,
    driverCode: drivers.get(r.driverId)?.driverCode ?? null,
    siteName: siteNames.get(r.siteId) ?? null,
  }));
}

// The where-clause shared by the payments and advances lists: site, driver, search and status. A payment belongs to
// the site it was paid at; an advance follows its driver (bySite: 'driver'), so the site is the driver's site now.
// Returns null when nothing can match.
async function ledgerWhere(tenantId, auth, query, Model, { bySite = 'record' } = {}) {
  const where = { status: parseEnumFilter(query.status, Model.STATUSES, 'Status') ?? 'active' };
  let driverIds = null;
  const narrow = (ids) => {
    driverIds = driverIds === null ? ids : driverIds.filter((id) => ids.includes(id));
  };
  if (query.driverId) {
    const driver = await findVisibleDriver(tenantId, auth, query.driverId);
    narrow([driver.id]);
  } else {
    const siteIds = siteFilterIds(auth, query.siteId);
    if (siteIds && bySite === 'driver') {
      const atSites = await Driver.findAll({ where: { tenantId, siteId: siteCondition(siteIds) }, attributes: ['id'] });
      narrow(atSites.map((d) => d.id));
    } else if (siteIds) {
      where.siteId = siteCondition(siteIds);
    }
  }
  const search = typeof query.search === 'string' ? query.search.trim() : '';
  if (search) {
    const drivers = await Driver.findAll({ where: { tenantId, ...driverSearchWhere(search) }, attributes: ['id'] });
    narrow(drivers.map((d) => d.id));
  }
  if (driverIds !== null) {
    if (driverIds.length === 0) return null;
    where.driverId = driverIds;
  }
  return where;
}

async function listPayments({ tenantId, auth, query }) {
  assertSalaryAllowed(auth);
  const { page, limit, offset, order } = parseListQuery(query, { sortableFields: ['salaryMonth', 'paidDate', 'netAmount'], defaultSort: 'salaryMonth:desc' });
  const where = await ledgerWhere(tenantId, auth, query, DriverSalaryPayment);
  if (!where) return buildListResponse([], { page, limit, total: 0 });
  const monthFrom = query.monthFrom ? readMonth(query.monthFrom, 'From month', { allowFuture: true }).key : null;
  const monthTo = query.monthTo ? readMonth(query.monthTo, 'To month', { allowFuture: true }).key : null;
  if (monthFrom && monthTo && monthFrom > monthTo) throw AppError.badRequest('From month must be on or before To month');
  if (monthFrom || monthTo) where.salaryMonth = { ...(monthFrom ? { [Op.gte]: monthFrom } : {}), ...(monthTo ? { [Op.lte]: monthTo } : {}) };

  const { rows, count } = await DriverSalaryPayment.findAndCountAll({ where: { ...where, tenantId }, order: [...order, ['id', 'DESC']], limit, offset });
  return buildListResponse(await withDriverNames(tenantId, rows), { page, limit, total: count });
}

async function findVisiblePayment(tenantId, auth, id, { transaction } = {}) {
  const payment = await DriverSalaryPayment.findOne({ where: { tenantId, id }, transaction, ...(transaction ? { lock: Transaction.LOCK.UPDATE } : {}) });
  if (!payment) throw AppError.notFound('Salary payment not found');
  assertSiteAllowed(auth, payment.siteId, 'Salary payment not found');
  return payment;
}

// Deleting a payment unlocks that month's attendance and puts any advance it recovered back on the driver's balance.
async function deletePayment({ tenantId, auth, actingUserId, id, confirmation }) {
  assertSalaryAllowed(auth);
  assertDeleteConfirmed(confirmation);
  const found = await findVisiblePayment(tenantId, auth, id);
  await sequelize.transaction(async (transaction) => {
    await Driver.findOne({ where: { tenantId, id: found.driverId }, transaction, lock: Transaction.LOCK.UPDATE });
    const payment = await findVisiblePayment(tenantId, auth, id, { transaction });
    if (payment.status !== 'active') throw AppError.conflict('This salary payment is already deleted');
    await payment.update({ status: 'archived', archivedAt: new Date(), archivedBy: actingUserId }, { transaction });
    await recordArchive({ tenantId, entityType: 'DriverSalaryPayment', entityId: payment.id, performedBy: actingUserId }, { transaction });
  });
  return { id: Number(id) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Advances (uchal): money given to a driver before payday, recovered from later salary.

// Reads the repayment plan: one-time (default), or EMI over emiMonths starting from the salary of emiStartMonth.
function readRepayment(payload, advanceDate, amount) {
  const repayment = payload.repayment === undefined || payload.repayment === null || payload.repayment === '' ? 'one_time' : String(payload.repayment);
  if (!DriverAdvance.REPAYMENTS.includes(repayment)) throw AppError.badRequest('Recovery must be One time or Monthly EMI');
  if (repayment !== 'emi') return { repayment, emiMonths: null, emiAmount: null, emiStartMonth: null };

  const emiMonths = requireNumber(payload.emiMonths, 'EMI months', { min: 2, max: MAX_EMI_MONTHS });
  if (!Number.isInteger(emiMonths)) throw AppError.badRequest('EMI months must be a whole number');
  const advanceMonth = advanceDate.slice(0, 7);
  const emiStartMonth = readMonth(payload.emiStartMonth, 'First EMI month', { allowFuture: true }).key;
  if (emiStartMonth < advanceMonth) throw AppError.badRequest(`The first EMI can't be before ${formatMonth(advanceMonth)}, the month the advance is given`);
  if (emiStartMonth > addMonths(advanceMonth, 12)) throw AppError.badRequest('The first EMI must be within 12 months of the advance');
  if (amount < emiMonths) throw AppError.badRequest(`An EMI must be at least ₹1. Choose at most ${Math.floor(amount)} months for this amount`);
  return { repayment, emiMonths, emiAmount: emiAmountFor(amount, emiMonths), emiStartMonth };
}

// The monthly EMI: whole rupees, rounded up, so the advance is recovered in the months chosen (the last EMI is
// smaller). When whole rupees would finish a month early, it is rounded up to the paisa instead.
function emiAmountFor(amount, months) {
  const rupees = Math.ceil(amount / months);
  if (rupees * (months - 1) < amount) return rupees;
  return Math.ceil(roundMoney((amount * 100) / months)) / 100;
}

function readAdvanceInput(payload, current) {
  const raw = requireNumber(payload.amount, 'Amount', { min: 0, max: MAX_AMOUNT });
  // Checked after rounding to paise, so 0.001 can't be saved as ₹0.00.
  const amount = roundMoney(raw);
  if (amount <= 0) throw AppError.badRequest('Amount must be greater than 0');
  const advanceDate = requireDateUpToToday(payload.advanceDate, 'Date');
  return {
    advanceDate,
    amount,
    paymentMode: readPaymentMode(payload.paymentMode),
    ...readRepayment(payload, advanceDate, amount),
    notes: optionalTextWithLetters(payload.notes, 'Notes', { max: 500, current: current?.notes }),
  };
}

// Advances with their driver and site names, and how much of each is recovered and left.
async function advancesJSON(tenantId, rows, { transaction } = {}) {
  const [named, recovered] = await Promise.all([withDriverNames(tenantId, rows), recoveredByAdvance(tenantId, rows.map((r) => r.id), { transaction })]);
  return named.map((a) => {
    const got = recovered.get(a.id) ?? 0;
    return { ...a, recovered: got, remaining: roundMoney(Math.max(0, a.amount - got)) };
  });
}

async function listAdvances({ tenantId, auth, query }) {
  assertSalaryAllowed(auth);
  const { page, limit, offset, order } = parseListQuery(query, { sortableFields: ['advanceDate', 'amount'], defaultSort: 'advanceDate:desc' });
  const where = await ledgerWhere(tenantId, auth, query, DriverAdvance, { bySite: 'driver' });
  if (!where) return buildListResponse([], { page, limit, total: 0 });
  const dateFrom = optionalDateFilter(query.dateFrom, 'From date');
  const dateTo = optionalDateFilter(query.dateTo, 'To date');
  if (dateFrom && dateTo && dateFrom > dateTo) throw AppError.badRequest('From date must be on or before To date');
  if (dateFrom || dateTo) where.advanceDate = { ...(dateFrom ? { [Op.gte]: dateFrom } : {}), ...(dateTo ? { [Op.lte]: dateTo } : {}) };
  const repayment = parseEnumFilter(query.repayment, DriverAdvance.REPAYMENTS, 'Recovery');
  if (repayment) where.repayment = repayment;

  const { rows, count } = await DriverAdvance.findAndCountAll({ where: { ...where, tenantId }, order: [...order, ['id', 'DESC']], limit, offset });
  return buildListResponse(await advancesJSON(tenantId, rows), { page, limit, total: count });
}

async function createAdvance({ tenantId, auth, actingUserId, payload }) {
  assertSalaryAllowed(auth);
  const input = readAdvanceInput(payload);
  await findVisibleDriver(tenantId, auth, payload.driverId);

  const created = await sequelize.transaction(async (transaction) => {
    const driver = await findVisibleDriver(tenantId, auth, payload.driverId, { transaction, lock: true });
    if (driver.employmentStatus !== 'working') throw AppError.badRequest(`${driver.name} is marked as left, so an advance can't be given`);
    if (input.advanceDate < driver.joiningDate) throw AppError.badRequest(`The date can't be before ${driver.name} joined (${formatDate(driver.joiningDate)})`);
    const advance = await DriverAdvance.create(
      { ...input, tenantId, driverId: driver.id, siteId: driver.siteId, createdBy: actingUserId, updatedBy: actingUserId },
      { transaction }
    );
    await recordCreate({ tenantId, entityType: 'DriverAdvance', entityId: advance.id, performedBy: actingUserId, after: advance }, { transaction });
    return advance;
  });
  const [json] = await advancesJSON(tenantId, [created]);
  return json;
}

// An advance is the driver's: it is seen and changed by whoever looks after the driver now, wherever it was given.
async function findVisibleAdvance(tenantId, auth, id, { transaction } = {}) {
  const advance = await DriverAdvance.findOne({ where: { tenantId, id }, transaction, ...(transaction ? { lock: Transaction.LOCK.UPDATE } : {}) });
  if (!advance) throw AppError.notFound('Advance not found');
  const driver = await Driver.findOne({ where: { tenantId, id: advance.driverId }, attributes: ['id', 'siteId'], transaction });
  if (!driver || !isDriverVisible(auth, driver)) throw AppError.notFound('Advance not found');
  return advance;
}

// Changing the amount, months or first month re-plans what is left; what was already deducted stays.
async function updateAdvance({ tenantId, auth, actingUserId, id, payload }) {
  assertSalaryAllowed(auth);
  const found = await findVisibleAdvance(tenantId, auth, id);

  const updated = await sequelize.transaction(async (transaction) => {
    const driver = await Driver.findOne({ where: { tenantId, id: found.driverId }, transaction, lock: Transaction.LOCK.UPDATE });
    const advance = await findVisibleAdvance(tenantId, auth, id, { transaction });
    if (advance.status !== 'active') throw AppError.conflict('This advance is deleted');
    const input = readAdvanceInput(payload, advance);
    if (input.advanceDate < driver.joiningDate) throw AppError.badRequest(`The date can't be before ${driver.name} joined (${formatDate(driver.joiningDate)})`);
    const recovered = (await recoveredByAdvance(tenantId, [advance.id], { transaction })).get(advance.id);
    if (input.amount < recovered) {
      throw AppError.conflict(
        `${formatRupees(recovered)} of this advance has already been deducted from ${driver.name}'s salary, so it can't be less than that. Delete those salary payments first`
      );
    }

    const before = advance.toJSON();
    await advance.update({ ...input, updatedBy: actingUserId }, { transaction });
    await recordUpdate({ tenantId, entityType: 'DriverAdvance', entityId: advance.id, performedBy: actingUserId, before, after: advance }, { transaction });
    return advance;
  });
  const [json] = await advancesJSON(tenantId, [updated]);
  return json;
}

async function deleteAdvance({ tenantId, auth, actingUserId, id, confirmation }) {
  assertSalaryAllowed(auth);
  assertDeleteConfirmed(confirmation);
  const found = await findVisibleAdvance(tenantId, auth, id);
  await sequelize.transaction(async (transaction) => {
    const driver = await Driver.findOne({ where: { tenantId, id: found.driverId }, transaction, lock: Transaction.LOCK.UPDATE });
    const advance = await findVisibleAdvance(tenantId, auth, id, { transaction });
    if (advance.status !== 'active') throw AppError.conflict('This advance is already deleted');
    const recovered = (await recoveredByAdvance(tenantId, [advance.id], { transaction })).get(advance.id);
    if (recovered > 0) {
      throw AppError.conflict(
        `${formatRupees(recovered)} of this advance has already been deducted from ${driver.name}'s salary, so it can't be deleted. Delete those salary payments first`
      );
    }
    await advance.update({ status: 'archived', archivedAt: new Date(), archivedBy: actingUserId }, { transaction });
    await recordArchive({ tenantId, entityType: 'DriverAdvance', entityId: advance.id, performedBy: actingUserId }, { transaction });
  });
  return { id: Number(id) };
}

// One advance's repayment history: each salary that recovered part of it, with what was left after.
async function getAdvanceRepayments({ tenantId, auth, id }) {
  assertSalaryAllowed(auth);
  const advance = await findVisibleAdvance(tenantId, auth, id);
  const [json] = await advancesJSON(tenantId, [advance]);
  const recoveries = await DriverAdvanceRecovery.findAll({ where: { tenantId, advanceId: advance.id }, attributes: ['paymentId', 'amount'] });
  const payments = recoveries.length
    ? await DriverSalaryPayment.findAll({ where: { tenantId, id: recoveries.map((r) => r.paymentId), status: 'active' }, order: [['salaryMonth', 'ASC'], ['id', 'ASC']] })
    : [];
  const amountByPayment = new Map();
  for (const r of recoveries) amountByPayment.set(r.paymentId, roundMoney((amountByPayment.get(r.paymentId) ?? 0) + Number(r.amount)));

  let left = json.amount;
  const repayments = payments.map((p) => {
    const amount = amountByPayment.get(p.id);
    left = roundMoney(left - amount);
    return { paymentId: p.id, salaryMonth: p.salaryMonth, paidDate: p.paidDate, paymentMode: p.paymentMode, amount, balanceAfter: Math.max(0, left) };
  });
  return {
    advance: { ...json, dueThisMonth: json.status === 'active' ? dueIn(json, todayDateOnly().slice(0, 7)) : 0 },
    repayments,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Reports

// Splits an amount across sites by weight, in paise, so the parts add up to the amount exactly. weights: [[siteId, w]].
function splitByWeight(amount, weights) {
  const total = weights.reduce((t, [, w]) => t + w, 0);
  const paise = Math.round(amount * 100);
  const parts = weights.map(([siteId, w]) => {
    const exact = (paise * w) / total;
    return { siteId, paise: Math.floor(exact), rest: exact - Math.floor(exact) };
  });
  let left = paise - parts.reduce((t, p) => t + p.paise, 0);
  for (const p of [...parts].sort((a, b) => b.rest - a.rest)) {
    if (left <= 0) break;
    p.paise += 1;
    left -= 1;
  }
  return new Map(parts.map((p) => [p.siteId, p.paise / 100]));
}

// Each salary paid in the period, split across the sites its paid days were worked at (a month with no paid day stays
// at the site it was paid at). One row per payment and site: [{ paymentId, month, siteId, gross, …, netPaid }].
async function salarySharesBySite(tenantId, range) {
  const payments = await DriverSalaryPayment.findAll({
    where: { tenantId, status: 'active', salaryMonth: { [Op.between]: [range.from, range.to] } },
    attributes: ['id', 'driverId', 'siteId', 'salaryMonth', 'salaryType', 'grossAmount', 'otherAddition', 'advanceDeduction', 'otherDeduction'],
  });
  if (payments.length === 0) return [];
  const days = await sequelize.query(
    `SELECT a.driver_id AS driverId, DATE_FORMAT(a.attendance_date, '%Y-%m') AS month, a.site_id AS siteId,
            SUM(a.status = 'present') AS present, SUM(a.status = 'half_day') AS halfDay,
            SUM(a.status IN ('leave', 'week_off', 'holiday')) AS paidOff
       FROM driver_attendance a
      WHERE a.tenant_id = :tenantId AND a.driver_id IN (:driverIds) AND a.attendance_date BETWEEN :fromDate AND :toDate
      GROUP BY a.driver_id, month, a.site_id`,
    {
      replacements: { tenantId, driverIds: [...new Set(payments.map((p) => p.driverId))], fromDate: range.fromDate, toDate: readMonth(range.to, 'To month', { allowFuture: true }).end },
      type: QueryTypes.SELECT,
    }
  );
  const daysOf = new Map();
  for (const d of days) {
    const k = `${d.driverId}|${d.month}`;
    if (!daysOf.has(k)) daysOf.set(k, []);
    daysOf.get(k).push(d);
  }

  const shares = [];
  for (const p of payments) {
    const worked = (daysOf.get(`${p.driverId}|${p.salaryMonth}`) ?? [])
      .map((d) => [Number(d.siteId), Number(d.present) + Number(d.halfDay) * 0.5 + (p.salaryType === 'monthly' ? Number(d.paidOff) : 0)])
      .filter(([, w]) => w > 0);
    const weights = worked.length ? worked : [[Number(p.siteId), 1]];
    const [gross, additions, advance, other] = [p.grossAmount, p.otherAddition, p.advanceDeduction, p.otherDeduction].map((amount) => splitByWeight(Number(amount), weights));
    for (const [siteId] of weights) {
      const share = {
        paymentId: p.id,
        month: p.salaryMonth,
        siteId,
        gross: gross.get(siteId),
        additions: additions.get(siteId),
        advanceRecovered: advance.get(siteId),
        otherDeductions: other.get(siteId),
      };
      share.netPaid = roundMoney(share.gross + share.additions - share.advanceRecovered - share.otherDeductions);
      shares.push(share);
    }
  }
  return shares;
}

async function getReports({ tenantId, auth, query }) {
  const range = readMonthRange(query);
  const siteIds = siteFilterIds(auth, query.siteId);
  const siteClause = (column) => (siteIds ? ` AND ${column} IN (:siteIds)` : '');
  const replacements = { tenantId, fromDate: range.fromDate, toDate: range.toDate, from: range.from, to: range.to, siteIds };

  // Attendance by driver over the period, at the chosen sites.
  const attendanceRows = await sequelize.query(
    `SELECT a.driver_id AS driverId,
            SUM(a.status = 'present') AS present, SUM(a.status = 'half_day') AS halfDay,
            SUM(a.status = 'leave') AS leaveDays, SUM(a.status = 'week_off') AS weekOff, SUM(a.status = 'holiday') AS holiday,
            SUM(a.status = 'absent') AS absent
       FROM driver_attendance a
      WHERE a.tenant_id = :tenantId AND a.attendance_date BETWEEN :fromDate AND :toDate${siteClause('a.site_id')}
      GROUP BY a.driver_id`,
    { replacements, type: QueryTypes.SELECT }
  );
  const drivers = await driversById(tenantId, attendanceRows.map((r) => r.driverId));
  const attendance = attendanceRows
    .map((r) => {
      const d = drivers.get(r.driverId);
      const counts = {
        present: Number(r.present),
        half_day: Number(r.halfDay),
        leave: Number(r.leaveDays),
        week_off: Number(r.weekOff),
        holiday: Number(r.holiday),
        absent: Number(r.absent),
      };
      return { driverId: r.driverId, driverCode: d?.driverCode, name: d?.name, siteId: d?.siteId, counts, daysWorked: counts.present + counts.half_day * 0.5 };
    })
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));

  const result = { from: range.from, to: range.to, months: range.months, attendance };
  if (!canSeeSalary(auth)) return result;

  // Salary paid, by month and by the site the days were worked at; advances given, by month and the site they were
  // given at.
  const [allShares, advanceRows] = await Promise.all([
    salarySharesBySite(tenantId, range),
    sequelize.query(
      `SELECT DATE_FORMAT(v.advance_date, '%Y-%m') AS month, v.site_id AS siteId, SUM(v.amount) AS advancesGiven
         FROM driver_advances v
        WHERE v.tenant_id = :tenantId AND v.status = 'active' AND v.advance_date BETWEEN :fromDate AND :toDate${siteClause('v.site_id')}
        GROUP BY month, v.site_id`,
      { replacements, type: QueryTypes.SELECT }
    ),
  ]);

  const key = (r) => `${r.month}|${r.siteId}`;
  const salary = new Map();
  const blank = (r) => ({ month: r.month, siteId: r.siteId, payments: 0, gross: 0, additions: 0, advanceRecovered: 0, otherDeductions: 0, netPaid: 0, advancesGiven: 0 });
  const shares = allShares.filter((s) => !siteIds || includesSite(siteIds, s.siteId));
  for (const s of shares) {
    const row = salary.get(key(s)) ?? blank(s);
    row.payments += 1;
    for (const field of ['gross', 'additions', 'advanceRecovered', 'otherDeductions', 'netPaid']) row[field] = roundMoney(row[field] + s[field]);
    salary.set(key(s), row);
  }
  // A salary split across two sites shows on both rows; this counts it once.
  result.salaryPayments = new Set(shares.map((s) => s.paymentId)).size;
  for (const r of advanceRows) {
    const row = salary.get(key(r)) ?? blank(r);
    row.advancesGiven = roundMoney(Number(r.advancesGiven));
    salary.set(key(r), row);
  }
  result.salary = [...salary.values()].sort((a, b) => (a.month === b.month ? a.siteId - b.siteId : a.month < b.month ? 1 : -1));

  // Advances still to be recovered, today, for drivers at the chosen sites.
  const visibleDrivers = await Driver.findAll({ where: { tenantId, ...(siteIds ? { siteId: siteCondition(siteIds) } : {}) }, attributes: ['id', 'driverCode', 'name', 'siteId', 'employmentStatus'] });
  const balances = await advanceBalances(tenantId, visibleDrivers.map((d) => d.id));
  result.advanceBalances = visibleDrivers
    .map((d) => ({ driverId: d.id, driverCode: d.driverCode, name: d.name, siteId: d.siteId, employmentStatus: d.employmentStatus, ...balances.get(d.id) }))
    .filter((r) => r.balance !== 0)
    .sort((a, b) => b.balance - a.balance);
  return result;
}

module.exports = {
  STATUS_LABELS,
  getAttendanceDay,
  saveAttendanceDay,
  getAttendanceRegister,
  saveAttendanceMonth,
  getSalarySheet,
  listPayments,
  createPayment,
  deletePayment,
  listAdvances,
  createAdvance,
  updateAdvance,
  deleteAdvance,
  getAdvanceRepayments,
  getReports,
};
