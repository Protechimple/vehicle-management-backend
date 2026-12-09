const { Op } = require("sequelize");

const {
  sequelize,
  AssetIssue,
  AssetIssueItem,
  IssueReversal,
  IssueReversalItem,
  Item,
} = require("../models");
const AppError = require("../utils/AppError");
const { containsPattern } = require("../utils/queryOptions");
const { assetRefsMatchingNumber } = require("./assetIdentifier.service");
const { assetKey, loadAssetDetails } = require("./assetDetails.service");
const {
  requireText,
  optionalText,
  requireNumber,
  optionalNumber,
  isValidDateTime,
} = require("../utils/validation");
const { parseListQuery, parseEnumFilter } = require("../utils/queryOptions");
const { buildListResponse } = require("../utils/listResponse");
const { createTenantScopedRepository } = require("./tenantScopedRepository");
const { nextSequentialCode } = require("./codeGenerator");
const { recordCreate } = require("./audit.service");
const { scopeToSite, assertSiteAllowed } = require("./siteAccess");
const { resolveAsset, ASSET_TYPES } = require("./asset.service");
const { postInventoryTransaction } = require("./inventoryTransaction.service");
const { attachBatchCost } = require("./stockBatch.service");

const repo = createTenantScopedRepository(AssetIssue);

const SORTABLE_FIELDS = ["createdAt", "issueDateTime", "issueNumber"];
const DEFAULT_SORT = "createdAt:desc";

const ISSUE_NUMBER_PREFIX = "ISS-";
const ISSUE_NUMBER_GENERATION_ATTEMPTS = 5;

const INCLUDE_FULL = [
  {
    model: AssetIssueItem,
    as: "items",
    include: [{ model: Item, as: "item", attributes: ["itemName"] }],
  },
  {
    model: IssueReversal,
    as: "reversals",
    include: [{ model: IssueReversalItem, as: "items" }],
  },
];

function toPublic(issue) {
  const json = issue.toPublicJSON();
  // The item's name comes with the document, so it still reads correctly after the item is archived.
  if (issue.items) {
    json.items = issue.items.map((line) => ({
      ...line.toPublicJSON(),
      itemName: line.item?.itemName ?? null,
    }));
  }
  if (issue.reversals) {
    json.reversals = issue.reversals.map((reversal) => ({
      ...reversal.toPublicJSON(),
      items: (reversal.items ?? []).map((line) => line.toPublicJSON()),
    }));
  }
  return json;
}

function withAsset(json, assets) {
  return {
    ...json,
    asset: assets.get(assetKey(json.assetType, json.assetId)) ?? {
      assetType: json.assetType,
      assetId: json.assetId,
    },
  };
}

async function generateIssueNumber(tenantId, { transaction } = {}) {
  return nextSequentialCode(AssetIssue, "issueNumber", ISSUE_NUMBER_PREFIX, {
    tenantId,
    transaction,
  });
}

function isIssueNumberCollision(error) {
  return (
    error.name === "SequelizeUniqueConstraintError" &&
    Object.keys(error.fields ?? {}).includes("uq_asset_issues_tenant_number")
  );
}

function meterTypeFor(assetType, asset) {
  if (assetType === ASSET_TYPES.MACHINERY) return "HOURS";
  return asset.isHoursBased ? "HOURS" : "KM";
}

function readIssueDateTime(value) {
  if (value === undefined || value === null || value === "") return new Date();
  if (!isValidDateTime(value)) {
    throw AppError.badRequest("Issue date must be a valid date and time");
  }
  return new Date(value);
}

function readAssetIssueInput(payload) {
  const assetType = requireText(payload.assetType, "Asset type", {
    max: 20,
  }).toUpperCase();
  if (!AssetIssue.ASSET_TYPES.includes(assetType)) {
    throw AppError.badRequest(
      `Asset type must be one of: ${AssetIssue.ASSET_TYPES.join(", ")}`,
    );
  }
  const assetId = requireText(payload.assetId, "Asset", { max: 64 });

  return {
    assetType,
    assetId,
    issueDateTime: readIssueDateTime(payload.issueDateTime),
    assetMeterReading: optionalNumber(
      payload.assetMeterReading,
      "Meter reading",
      { min: 0 },
    ),
    issuedToPerson: optionalText(payload.issuedToPerson, "Issued to", {
      max: 150,
    }),
    purpose: optionalText(payload.purpose, "Purpose", { max: 255 }),
  };
}

function readAssetIssueItemInput(raw, index) {
  const label = `Item ${index + 1}`;
  return {
    itemId: requireNumber(raw?.itemId, `${label}: item`, { min: 1 }),
    issuedQuantity: requireNumber(
      raw?.issuedQuantity,
      `${label}: issued quantity`,
      { min: 0.001 },
    ),
  };
}

function readAssetIssueItemsInput(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw AppError.badRequest("At least one item is required");
  }
  return rawItems.map(readAssetIssueItemInput);
}

async function assertItemUsable(tenantId, itemId) {
  const item = await Item.findOne({ where: { tenantId, id: itemId } });
  if (!item) throw AppError.badRequest("Item not found");
  if (item.status !== "active")
    throw AppError.badRequest("Item is archived and cannot be used");
  return item;
}

async function listAssetIssues({ tenantId, auth, query }) {
  const { page, limit, offset, order } = parseListQuery(query, {
    sortableFields: SORTABLE_FIELDS,
    defaultSort: DEFAULT_SORT,
  });

  const where = scopeToSite({}, auth, "siteId");
  const status = parseEnumFilter(query.status, AssetIssue.STATUSES, "Status");
  if (status) where.status = status;
  const assetType = parseEnumFilter(
    query.assetType,
    AssetIssue.ASSET_TYPES,
    "Asset type",
  );
  if (assetType) where.assetType = assetType;
  if (query.assetId) where.assetId = query.assetId;

  const search = typeof query.search === "string" ? query.search.trim() : "";
  if (search) {
    where[Op.or] = [
      { issueNumber: { [Op.like]: containsPattern(search) } },
      ...(await assetRefsMatchingNumber(tenantId, search)),
    ];
  }

  if (query.include !== "items") {
    const { rows, count } = await repo.findAndCountAll(tenantId, {
      where,
      order,
      limit,
      offset,
    });
    const assets = await loadAssetDetails(tenantId, rows, auth);
    return buildListResponse(
      rows.map((issue) => withAsset(toPublic(issue), assets)),
      { page, limit, total: count },
    );
  }

  const { rows, count } = await repo.findAndCountAll(tenantId, {
    where,
    order: [
      ...order,
      ["id", "DESC"],
      [{ model: AssetIssueItem, as: "items" }, "id", "ASC"],
    ],
    limit,
    offset,
    distinct: true,
    include: [
      {
        model: AssetIssueItem,
        as: "items",
        include: [{ model: Item, as: "item", attributes: ["itemName"] }],
      },
    ],
  });

  const assets = await loadAssetDetails(tenantId, rows, auth);
  const data = rows.map((issue) =>
    withAsset(
      {
        ...issue.toPublicJSON(),
        items: issue.items.map((line) => ({
          ...line.toPublicJSON(),
          itemName: line.item?.itemName ?? null,
        })),
      },
      assets,
    ),
  );

  await attachBatchCost(tenantId, data.flatMap((issue) => issue.items));

  return buildListResponse(data, { page, limit, total: count });
}

async function getAssetIssue({ tenantId, auth, id }) {
  const issue = await repo.findByPk(tenantId, id, { include: INCLUDE_FULL });
  if (!issue) throw AppError.notFound("Asset issue not found");
  assertSiteAllowed(auth, issue.siteId, "Asset issue not found");
  const assets = await loadAssetDetails(tenantId, [issue], auth);
  const json = toPublic(issue);
  // Each item, and each return of it, with the purchase batches its stock came from (or went back into).
  await attachBatchCost(tenantId, [...(json.items ?? []), ...(json.reversals ?? []).flatMap((r) => r.items)]);
  return withAsset(json, assets);
}

async function createAssetIssue({ tenantId, auth, actingUserId, payload }) {
  const input = readAssetIssueInput(payload);
  const itemsInput = readAssetIssueItemsInput(payload.items);

  const asset = await resolveAsset(tenantId, input.assetType, input.assetId, {
    auth,
  });
  const siteId = asset.currentSiteId;
  if (siteId == null) {
    throw AppError.badRequest(
      "This asset has no site assigned yet, so stock cannot be issued to it",
    );
  }
  const meterType =
    input.assetMeterReading != null
      ? meterTypeFor(input.assetType, asset)
      : null;

  const lines = [];
  for (const line of itemsInput) {
    const item = await assertItemUsable(tenantId, line.itemId);
    lines.push({
      itemId: line.itemId,
      uomId: item.baseUomId,
      issuedQuantity: line.issuedQuantity,
      unitCost: 0,
      totalCost: 0,
    });
  }

  const issue = await sequelize.transaction(async (transaction) => {
    let created;
    for (
      let attempt = 1;
      attempt <= ISSUE_NUMBER_GENERATION_ATTEMPTS;
      attempt += 1
    ) {
      const issueNumber = await generateIssueNumber(tenantId, { transaction });
      try {
        created = await repo.create(
          tenantId,
          {
            siteId,
            assetType: input.assetType,
            assetId: input.assetId,
            issueNumber,
            issueDateTime: input.issueDateTime,
            assetMeterReading: input.assetMeterReading,
            meterType,
            issuedToPerson: input.issuedToPerson,
            issuedByUserId: actingUserId,
            purpose: input.purpose,
            status: "issued",
          },
          { transaction },
        );
        break;
      } catch (error) {
        const isLastAttempt = attempt === ISSUE_NUMBER_GENERATION_ATTEMPTS;
        if (!isIssueNumberCollision(error) || isLastAttempt) throw error;
      }
    }

    for (const line of lines) {
      const issueItem = await AssetIssueItem.create(
        { tenantId, assetIssueId: created.id, ...line },
        { transaction },
      );

      const posted = await postInventoryTransaction({
        tenantId,
        siteId,
        itemId: line.itemId,
        uomId: line.uomId,
        transactionType: "ISSUE",
        direction: "OUT",
        quantity: line.issuedQuantity,
        referenceType: "ASSET_ISSUE_ITEM",
        referenceId: issueItem.id,
        transactionAt: input.issueDateTime,
        createdBy: actingUserId,
        transaction,
      });

      await issueItem.update(
        {
          inventoryTransactionId: posted.id,
          unitCost: Number(posted.unitCost),
          totalCost: Number(posted.totalCost),
        },
        { transaction },
      );
    }

    await recordCreate(
      {
        tenantId,
        entityType: "AssetIssue",
        entityId: created.id,
        performedBy: actingUserId,
        after: created,
      },
      { transaction },
    );

    return created;
  });

  return getAssetIssue({ tenantId, auth, id: issue.id });
}

module.exports = {
  listAssetIssues,
  getAssetIssue,
  createAssetIssue,
};
