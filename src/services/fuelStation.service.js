const { Op } = require('sequelize');

const { sequelize, FuelStation } = require('../models');
const AppError = require('../utils/AppError');
const { optionalText, requireLettersOnlyName, optionalLocation } = require('../utils/validation');
const { parseListQuery, parseEnumFilter, containsPattern } = require('../utils/queryOptions');
const { buildListResponse } = require('../utils/listResponse');
const { createTenantScopedRepository } = require('./tenantScopedRepository');
const { archiveEntity, restoreEntity } = require('./archive.service');
const { recordCreate, recordUpdate } = require('./audit.service');
const { nextSequentialCode, isCodeCollision } = require('./codeGenerator');

const repo = createTenantScopedRepository(FuelStation);

const SORTABLE_FIELDS = ['createdAt', 'stationName'];
const DEFAULT_SORT = 'stationName:asc';

const STATION_CODE_PREFIX = 'FST-';
const STATION_CODE_GENERATION_ATTEMPTS = 5;

function toPublic(station) {
  return station.toPublicJSON();
}

// Keep the phone rule in step with the station form in the frontend's FuelStationsPage.jsx.
const PHONE_CHARACTERS = /^\+?[0-9\s\-()]+$/;

// Indian numbers only: 10 national digits (mobile starts 6–9, landline = STD code + number),
// written bare, with a leading 0, or with +91 / 91.
function readPhone(value) {
  const phone = optionalText(value, 'Phone', { max: 20 });
  if (phone === null) return null;
  if (!PHONE_CHARACTERS.test(phone)) throw AppError.badRequest('Phone can only contain digits, spaces and + - ( )');
  const digits = phone.replace(/\D/g, '');
  let national = null;
  if (phone.startsWith('+')) {
    if (digits.length === 12 && digits.startsWith('91')) national = digits.slice(2);
  } else if (digits.length === 12 && digits.startsWith('91')) national = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) national = digits.slice(1);
  else if (digits.length === 10) national = digits;
  if (!national || !/^[1-9]\d{9}$/.test(national) || /^(\d)\1+$/.test(national)) {
    throw AppError.badRequest(
      'Enter a valid Indian phone number: a 10-digit mobile (e.g. +91 98765 43210) or a landline with STD code (e.g. 020 2712 3456)'
    );
  }
  return phone;
}

// `current` is the saved station on an edit, so values saved before these rules can stay as they are.
function readStationInput(payload, { partial = false, current } = {}) {
  const input = {};

  if (!partial || payload.stationName !== undefined) {
    input.stationName = requireLettersOnlyName(payload.stationName, 'Station name', {
      max: 255,
      current: current?.stationName,
    });
  }
  if (!partial || payload.location !== undefined) {
    input.location = optionalLocation(payload.location, 'Location', { current: current?.location ?? undefined });
  }
  if (!partial || payload.phone !== undefined) {
    input.phone = readPhone(payload.phone);
  }

  return input;
}

async function assertStationUsable(tenantId, id) {
  const station = await FuelStation.findOne({ where: { tenantId, id } });
  if (!station) throw AppError.badRequest('Fuel station not found');
  if (station.status !== 'active') throw AppError.badRequest('This fuel station is archived and cannot be used');
  return station;
}

async function listFuelStations({ tenantId, query }) {
  const { page, limit, offset, order } = parseListQuery(query, {
    sortableFields: SORTABLE_FIELDS,
    defaultSort: DEFAULT_SORT,
  });

  const status = parseEnumFilter(query.status, FuelStation.STATUSES, 'Status') ?? 'active';
  const where = { status };

  const search = typeof query.search === 'string' ? query.search.trim() : '';
  if (search) where.stationName = { [Op.like]: containsPattern(search) };

  const { rows, count } = await repo.findAndCountAll(tenantId, { where, order, limit, offset });

  return buildListResponse(rows.map(toPublic), { page, limit, total: count });
}

async function getFuelStation({ tenantId, id }) {
  const station = await repo.findByPk(tenantId, id);
  if (!station) throw AppError.notFound('Fuel station not found');
  return toPublic(station);
}

async function createFuelStation({ tenantId, actingUserId, payload }) {
  const input = readStationInput(payload);

  const station = await sequelize.transaction(async (transaction) => {
    let created;

    for (let attempt = 1; attempt <= STATION_CODE_GENERATION_ATTEMPTS; attempt += 1) {
      const stationCode = await nextSequentialCode(FuelStation, 'stationCode', STATION_CODE_PREFIX, {
        tenantId,
        transaction,
      });
      try {
        created = await repo.create(
          tenantId,
          { ...input, stationCode, createdBy: actingUserId, updatedBy: actingUserId },
          { transaction }
        );
        break;
      } catch (error) {
        const isLastAttempt = attempt === STATION_CODE_GENERATION_ATTEMPTS;
        if (!isCodeCollision(error, 'uq_fuel_stations_tenant_code') || isLastAttempt) throw error;
      }
    }

    await recordCreate(
      { tenantId, entityType: 'FuelStation', entityId: created.id, performedBy: actingUserId, after: created },
      { transaction }
    );

    return created;
  });

  return toPublic(station);
}

async function updateFuelStation({ tenantId, actingUserId, id, payload }) {
  const station = await repo.findByPk(tenantId, id);
  if (!station) throw AppError.notFound('Fuel station not found');

  const input = readStationInput(payload, { partial: true, current: station });
  const before = station.toJSON();

  await sequelize.transaction(async (transaction) => {
    await station.update({ ...input, updatedBy: actingUserId }, { transaction });
    await recordUpdate(
      { tenantId, entityType: 'FuelStation', entityId: station.id, performedBy: actingUserId, before, after: station },
      { transaction }
    );
  });

  return toPublic(station);
}

async function deleteFuelStation({ tenantId, actingUserId, id, confirmation }) {
  const archived = await archiveEntity({
    model: FuelStation,
    entityType: 'FuelStation',
    tenantId,
    id,
    confirmation,
    performedBy: actingUserId,
  });

  return toPublic(archived);
}

async function restoreFuelStation({ tenantId, actingUserId, id }) {
  const restored = await restoreEntity({
    model: FuelStation,
    entityType: 'FuelStation',
    tenantId,
    id,
    performedBy: actingUserId,
  });

  return toPublic(restored);
}

module.exports = {
  assertStationUsable,
  listFuelStations,
  getFuelStation,
  createFuelStation,
  updateFuelStation,
  deleteFuelStation,
  restoreFuelStation,
};
