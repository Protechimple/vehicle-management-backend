const AppError = require('../utils/AppError');
const { todayDateOnly } = require('./fuelCommon');

// The Dashboard's period: a start month and an end month ("YYYY-MM"), both included. With neither given it is the
// current month. Up to a year at once, and never past the current month.

const MAX_MONTHS = 12;
const MONTH_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;

const pad = (n) => String(n).padStart(2, '0');

function addMonths(key, count) {
  const [year, month] = key.split('-').map(Number);
  const date = new Date(year, month - 1 + count, 1);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;
}

function monthsBetween(from, to) {
  const months = [];
  for (let key = from; key <= to; key = addMonths(key, 1)) months.push(key);
  return months;
}

function lastDayOf(key) {
  const [year, month] = key.split('-').map(Number);
  return `${key}-${pad(new Date(year, month, 0).getDate())}`;
}

// Local midnight on the first of the month.
function startOf(key) {
  const [year, month] = key.split('-').map(Number);
  return new Date(year, month - 1, 1);
}

function readMonth(value, label) {
  if (typeof value !== 'string' || !MONTH_KEY.test(value)) throw AppError.badRequest(`${label} must be a month like 2026-04`);
  return value;
}

// Reads ?from=YYYY-MM&to=YYYY-MM. Gives the months, and the first and last day they cover (the last never after today).
function readMonthRange(query = {}) {
  const today = todayDateOnly();
  const current = today.slice(0, 7);
  const hasFrom = query.from !== undefined && query.from !== '';
  const hasTo = query.to !== undefined && query.to !== '';
  const from = hasFrom ? readMonth(query.from, 'From month') : hasTo ? readMonth(query.to, 'To month') : current;
  const to = hasTo ? readMonth(query.to, 'To month') : from;

  if (from > to) throw AppError.badRequest('The start month must be on or before the end month');
  if (to > current) throw AppError.badRequest('The end month cannot be after this month');
  const months = monthsBetween(from, to);
  if (months.length > MAX_MONTHS) throw AppError.badRequest(`Choose at most ${MAX_MONTHS} months at a time`);

  const last = lastDayOf(to);
  return { from, to, months, fromDate: `${from}-01`, toDate: last < today ? last : today };
}

module.exports = { MAX_MONTHS, readMonthRange, addMonths, monthsBetween, startOf };
