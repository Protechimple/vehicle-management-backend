const AppError = require('./AppError');

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})?)?$/;

const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 200;

function requireText(value, label, { max = 255 } = {}) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw AppError.badRequest(`${label} is required`);
  if (text.length > max) throw AppError.badRequest(`${label} must be ${max} characters or fewer`);
  return text;
}

function requireEmail(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!email) throw AppError.badRequest('Email is required');
  if (email.length > 255 || !EMAIL_PATTERN.test(email)) {
    throw AppError.badRequest('Enter a valid email address');
  }
  return email;
}

function requirePassword(value) {
  const password = typeof value === 'string' ? value : '';
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw AppError.badRequest(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw AppError.badRequest(`Password must be ${MAX_PASSWORD_LENGTH} characters or fewer`);
  }
  return password;
}

function optionalText(value, label, { max = 255 } = {}) {
  if (value === undefined || value === null || isBlankString(value)) return null;
  return requireText(value, label, { max });
}

// Free text that must say something in words: at least one letter, so "12345" or "12-34" is refused. Digits mixed
// with words ("Bill 42 lost") are fine. `current` is the saved value on an edit, so text saved before this rule can
// stay as it is.
function assertHasLetters(text, label, { current, message } = {}) {
  if (text === null || (current != null && text === current)) return text;
  if (!/\p{L}/u.test(text)) throw AppError.badRequest(message ?? `${label} can't be only numbers. Use words`);
  return text;
}

function optionalTextWithLetters(value, label, { max = 255, ...rest } = {}) {
  return assertHasLetters(optionalText(value, label, { max }), label, rest);
}

function requireTextWithLetters(value, label, { max = 255, ...rest } = {}) {
  return assertHasLetters(requireText(value, label, { max }), label, rest);
}

function isBlankString(value) {
  return typeof value === 'string' && value.trim() === '';
}

function requireNumber(value, label, { min, max } = {}) {
  const number = Number(value);
  const isNumberOrText = typeof value === 'number' || (typeof value === 'string' && !isBlankString(value));
  if (!isNumberOrText || !Number.isFinite(number)) {
    throw AppError.badRequest(`${label} must be a number`);
  }
  if (min !== undefined && number < min) {
    throw AppError.badRequest(`${label} must be ${min} or greater`);
  }
  if (max !== undefined && number > max) {
    throw AppError.badRequest(`${label} must be ${max} or less`);
  }
  return number;
}

function optionalNumber(value, label, options = {}) {
  if (value === undefined || value === null || isBlankString(value)) return null;
  return requireNumber(value, label, options);
}

const PHONE_ALLOWED_CHARACTERS = /^\+?[0-9\s\-()]+$/;
const MIN_PHONE_DIGITS = 10;
const MAX_PHONE_DIGITS = 15;

function optionalPhone(value, label = 'Phone') {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw AppError.badRequest(`${label} must be text`);
  const phone = value.trim();
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '');
  if (
    !PHONE_ALLOWED_CHARACTERS.test(phone) ||
    digits.length < MIN_PHONE_DIGITS ||
    digits.length > MAX_PHONE_DIGITS
  ) {
    throw AppError.badRequest(
      `${label} must be a valid number with ${MIN_PHONE_DIGITS}–${MAX_PHONE_DIGITS} digits (digits, spaces, + - ( ) only)`
    );
  }
  return phone;
}

// Name and location rules for sites and fuel stations. Keep in step with the frontend's src/utils/placeValidation.js.
// `current` is the value already saved: a record saved before these rules can be edited without being forced to change it.
const LETTERS_ONLY_NAME = /^\p{L}[\p{L}\p{M}]*( [\p{L}\p{M}]+)*$/u;
const LOCATION_CHARACTERS = /^[\p{L}\p{M}0-9 .,&'()/#–-]+$/u;

function requireLettersOnlyName(value, label, { max = 255, current } = {}) {
  const name = requireText(value, label, { max }).replace(/\s+/g, ' ');
  if (current !== undefined && name === current) return name;
  if (/\d/.test(name)) throw AppError.badRequest(`${label} cannot contain numbers. Use letters only`);
  if (!LETTERS_ONLY_NAME.test(name)) {
    throw AppError.badRequest(`${label} can only contain letters and spaces, with no symbols`);
  }
  return name;
}

function optionalLocation(value, label = 'Location', { max = 255, current } = {}) {
  const location = optionalText(value, label, { max });
  if (location === null) return null;
  if (current !== undefined && location === current) return location;
  if (location.length < 3) throw AppError.badRequest(`${label} must be at least 3 characters`);
  if (!/^[\p{L}0-9]/u.test(location)) throw AppError.badRequest(`${label} must start with a letter or number`);
  if (!/\p{L}/u.test(location)) {
    throw AppError.badRequest(`${label} must include a place name, not only numbers or symbols`);
  }
  if (!LOCATION_CHARACTERS.test(location)) {
    throw AppError.badRequest(`${label} can only use letters, numbers, spaces and . , & ' ( ) / # -`);
  }
  return location;
}

// new Date('2026-02-30') quietly rolls over to 2 March, so the date must also survive the round trip.
function isValidDateOnly(value) {
  if (typeof value !== 'string' || !DATE_ONLY_PATTERN.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

// ISO only (date, or date and time). new Date() alone would also read "5" as a date in 2001.
function isValidDateTime(value) {
  if (typeof value !== 'string' || !DATE_TIME_PATTERN.test(value)) return false;
  return isValidDateOnly(value.slice(0, 10)) && !Number.isNaN(new Date(value).getTime());
}

function requireDateOnly(value, label) {
  if (!isValidDateOnly(value)) {
    throw AppError.badRequest(`${label} must be a valid date (YYYY-MM-DD)`);
  }
  return value;
}

function requireIdFilter(value, label) {
  const id = requireNumber(value, label, { min: 1 });
  if (!Number.isInteger(id)) throw AppError.badRequest(`${label} must be a number`);
  return id;
}

function optionalEmail(value) {
  if (value === undefined || value === null || value === '') return null;
  return requireEmail(value);
}

module.exports = {
  MIN_PASSWORD_LENGTH,
  requireText,
  requireEmail,
  requirePassword,
  optionalText,
  optionalTextWithLetters,
  requireTextWithLetters,
  requireNumber,
  optionalNumber,
  optionalEmail,
  optionalPhone,
  requireLettersOnlyName,
  optionalLocation,
  isValidDateOnly,
  isValidDateTime,
  requireDateOnly,
  requireIdFilter,
};
