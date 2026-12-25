const { Op } = require('sequelize');

const { sequelize, Site, Vehicle, Machinery } = require('../models');
const AppError = require('../utils/AppError');
const { requireLettersOnlyName, optionalLocation } = require('../utils/validation');
const { parseListQuery, parseEnumFilter, containsPattern } = require('../utils/queryOptions');
const { buildListResponse } = require('../utils/listResponse');
const { createTenantScopedRepository } = require('./tenantScopedRepository');
const { restoreEntity } = require('./archive.service');
const { recordAudit, recordCreate, recordUpdate, snapshot } = require('./audit.service');
const { findSiteDependencies, describeDependencies } = require('./siteDependencies');
const { scopeToSite, assertSiteAllowed } = require('./siteAccess');
const { isAssetTypeEnabled } = require('../config/features');

const repo = createTenantScopedRepository(Site);

const SORTABLE_FIELDS = ['createdAt', 'name'];
const DEFAULT_SORT = 'name:asc';

function toPublic(site) {
  return site.toPublicJSON();
}

// `current` is the saved site on an edit, so values saved before these rules can stay as they are.
function readSiteInput(payload, { partial = false, current } = {}) {
  const input = {};

  if (!partial || payload.name !== undefined) {
    input.name = requireLettersOnlyName(payload.name, 'Site name', { max: 150, current: current?.name });
  }
  if (!partial || payload.location !== undefined) {
    input.location = optionalLocation(payload.location, 'Location', { current: current?.location ?? undefined });
  }

  return input;
}

// Site names are unique within the organisation, archived sites included. The match ignores case (the column's
// collation does), so "D-mart" and "d-mart" clash. The unique index uq_sites_tenant_name stops two saves at once.
function duplicateNameMessage(name, clash) {
  return clash?.status === 'archived'
    ? `An archived site named "${clash.name}" already exists. Restore it from the Archived list, or choose a different name.`
    : `A site named "${clash?.name ?? name}" already exists. Choose a different name.`;
}

async function assertSiteNameAvailable(tenantId, name, { excludeId, transaction } = {}) {
  const clash = await Site.findOne({
    where: { tenantId, name, ...(excludeId ? { id: { [Op.ne]: excludeId } } : {}) },
    attributes: ['id', 'name', 'status'],
    transaction,
  });
  if (clash) throw AppError.conflict(duplicateNameMessage(name, clash));
}

// Turns the unique index's refusal (a save that raced another with the same name) into the same clear message.
async function saveSite(name, work) {
  try {
    return await sequelize.transaction(work);
  } catch (error) {
    if (error.name === 'SequelizeUniqueConstraintError') throw AppError.conflict(duplicateNameMessage(name));
    throw error;
  }
}

async function listSites({ tenantId, auth, query }) {
  const { page, limit, offset, order } = parseListQuery(query, {
    sortableFields: SORTABLE_FIELDS,
    defaultSort: DEFAULT_SORT,
  });

  const status = parseEnumFilter(query.status, Site.STATUSES, 'Status') ?? 'active';
  const where = scopeToSite({ status }, auth, 'id');

  const search = typeof query.search === 'string' ? query.search.trim() : '';
  if (search) {
    where[Op.or] = [{ name: { [Op.like]: containsPattern(search) } }, { location: { [Op.like]: containsPattern(search) } }];
  }

  const { rows, count } = await repo.findAndCountAll(tenantId, { where, order, limit, offset });

  return buildListResponse(rows.map(toPublic), { page, limit, total: count });
}

async function getSite({ tenantId, auth, id }) {
  const site = await repo.findByPk(tenantId, id);
  if (!site) throw AppError.notFound('Site not found');
  assertSiteAllowed(auth, site.id, 'Site not found');
  return toPublic(site);
}

async function assertSiteAssignable(tenantId, siteId) {
  const site = await Site.findOne({ where: { tenantId, id: siteId } });
  if (!site) throw AppError.badRequest('Site not found');
  if (site.status !== 'active') throw AppError.badRequest('Site is archived and cannot be assigned');
  return site;
}

async function listAssetsAtSite({ tenantId, auth, siteId }) {
  const site = await repo.findByPk(tenantId, siteId);
  if (!site) throw AppError.notFound('Site not found');
  assertSiteAllowed(auth, site.id, 'Site not found');

  // Vehicles or machinery switched off for the organization are left out.
  const [vehicles, machinery] = await Promise.all([
    isAssetTypeEnabled(auth?.disabledFeatures, 'VEHICLE') ? Vehicle.findAll({ where: { tenantId, currentSiteId: siteId, status: 'active' } }) : [],
    isAssetTypeEnabled(auth?.disabledFeatures, 'MACHINERY') ? Machinery.findAll({ where: { tenantId, currentSiteId: siteId, status: 'active' } }) : [],
  ]);

  return [
    ...vehicles.map((vehicle) => ({ assetType: 'VEHICLE', ...vehicle.toPublicJSON() })),
    ...machinery.map((machine) => ({ assetType: 'MACHINERY', ...machine.toPublicJSON() })),
  ];
}

async function createSite({ tenantId, actingUserId, payload }) {
  const input = readSiteInput(payload);

  const site = await saveSite(input.name, async (transaction) => {
    await assertSiteNameAvailable(tenantId, input.name, { transaction });
    const created = await repo.create(
      tenantId,
      { ...input, createdBy: actingUserId, updatedBy: actingUserId },
      { transaction }
    );

    await recordCreate(
      { tenantId, entityType: 'Site', entityId: created.id, performedBy: actingUserId, after: created },
      { transaction }
    );

    return created;
  });

  return toPublic(site);
}

async function updateSite({ tenantId, auth, actingUserId, id, payload }) {
  const site = await repo.findByPk(tenantId, id);
  if (!site) throw AppError.notFound('Site not found');
  assertSiteAllowed(auth, site.id, 'Site not found');

  const input = readSiteInput(payload, { partial: true, current: site });

  const before = site.toJSON();

  const updated = await saveSite(input.name ?? site.name, async (transaction) => {
    if (input.name !== undefined) await assertSiteNameAvailable(tenantId, input.name, { excludeId: site.id, transaction });
    await site.update({ ...input, updatedBy: actingUserId }, { transaction });

    await recordUpdate(
      { tenantId, entityType: 'Site', entityId: site.id, performedBy: actingUserId, before, after: site },
      { transaction }
    );

    return site;
  });

  return toPublic(updated);
}

function cannotDeleteMessage(site, modules) {
  return `"${site.name}" can't be deleted because it has records in: ${describeDependencies(modules)}.`;
}

async function getSiteDependencies({ tenantId, auth, id }) {
  const site = await repo.findByPk(tenantId, id);
  if (!site) throw AppError.notFound('Site not found');
  assertSiteAllowed(auth, site.id, 'Site not found');

  const modules = await findSiteDependencies(site.id);
  return {
    canDelete: modules.length === 0,
    modules,
    message: modules.length === 0 ? null : cannotDeleteMessage(site, modules),
  };
}

// Permanent delete, only for a site nothing points at. The foreign keys on every site column are RESTRICT, so
// even a record added between the check and the delete makes the database refuse rather than leave an orphan.
async function deleteSite({ tenantId, auth, actingUserId, id, confirmation }) {
  if (confirmation !== 'DELETE') throw AppError.badRequest('Type DELETE to confirm this action.');

  try {
    return await sequelize.transaction(async (transaction) => {
      const site = await Site.findOne({ where: { tenantId, id }, transaction, lock: transaction.LOCK.UPDATE });
      if (!site) throw AppError.notFound('Site not found');
      assertSiteAllowed(auth, site.id, 'Site not found');

      const dependencies = await findSiteDependencies(site.id, { transaction });
      if (dependencies.length > 0) throw AppError.conflict(cannotDeleteMessage(site, dependencies));

      const before = snapshot(site);
      await site.destroy({ transaction });
      await recordAudit(
        { tenantId, entityType: 'Site', entityId: before.id, action: 'DELETED', before, performedBy: actingUserId },
        { transaction }
      );

      return { id: before.id, name: before.name };
    });
  } catch (error) {
    if (error.name === 'SequelizeForeignKeyConstraintError') {
      throw AppError.conflict("This site can't be deleted because records are still linked to it.");
    }
    throw error;
  }
}

async function restoreSite({ tenantId, actingUserId, id }) {
  const restored = await restoreEntity({
    model: Site,
    entityType: 'Site',
    tenantId,
    id,
    performedBy: actingUserId,
  });

  return toPublic(restored);
}

module.exports = {
  listSites,
  getSite,
  listAssetsAtSite,
  createSite,
  updateSite,
  getSiteDependencies,
  deleteSite,
  restoreSite,
  assertSiteAssignable,
};
