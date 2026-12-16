import "dotenv/config";
import mongoose from "mongoose";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const collectionName = "routers";
const normalizedIndexName = "router_normalized_display_name_unique";
const displayNameIndexName = "displayName_lookup";

function isDisplayNameIndex(index) {
  return Object.keys(index.key ?? {}).length === 1 && index.key.displayName === 1;
}

function normalizedName(value) {
  return value.normalize("NFKC").trim().toLowerCase();
}

function isNormalizedIndex(index) {
  return (
    index.name === normalizedIndexName &&
    Object.keys(index.key ?? {}).length === 1 &&
    index.key.normalizedDisplayName === 1 &&
    index.unique === true &&
    index.partialFilterExpression?.normalizedDisplayName?.$type === "string"
  );
}

function optionValue(args, option) {
  const positions = args.reduce((matches, value, index) => {
    if (value === option) matches.push(index);
    return matches;
  }, []);
  if (positions.length > 1) throw new Error(`Specify ${option} only once.`);
  if (positions.length === 0) return null;
  const value = args[positions[0] + 1];
  if (!value || value.startsWith("--")) throw new Error(`Provide a value for ${option}.`);
  return value;
}

function databaseNameFromUri(uri) {
  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error("MONGODB_URI must be a valid MongoDB connection URI.");
  }
  if (!["mongodb:", "mongodb+srv:"].includes(parsed.protocol)) {
    throw new Error("MONGODB_URI must use mongodb:// or mongodb+srv://.");
  }
  let databaseName;
  try {
    databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
  } catch {
    throw new Error("MONGODB_URI contains an invalid database name.");
  }
  if (!databaseName) throw new Error("MONGODB_URI must include a database name in its path.");
  return databaseName;
}

export function summarizeDuplicateRouterNames(records) {
  const groups = new Map();
  for (const record of records) {
    if (typeof record.displayName !== "string" || record.displayName.trim() === "") continue;
    const key = normalizedName(record.displayName);
    const group = groups.get(key) ?? { displayName: record.displayName.trim(), routerIds: [] };
    group.routerIds.push(String(record._id ?? record.id));
    groups.set(key, group);
  }
  return [...groups.values()]
    .filter((group) => group.routerIds.length > 1)
    .map((group) => ({ ...group, count: group.routerIds.length }));
}

function validateDisplayNames(records) {
  const invalidRecords = records
    .filter((record) =>
      typeof record.displayName !== "string" || normalizedName(record.displayName) === ""
    )
    .map((record) => String(record._id ?? record.id));
  if (invalidRecords.length > 0) {
    throw new Error(
      `Router records have missing or blank display names; no migration changes were made. Router IDs: ${invalidRecords.join(", ")}.`,
    );
  }
}

async function readRouterRecords(collection) {
  return collection.find({}, {
    projection: { _id: 1, displayName: 1, normalizedDisplayName: 1 },
  }).toArray();
}

export async function migrateRouterDisplayNameIndex(collection, { dryRun = true } = {}) {
  const indexes = await collection.indexes();
  const legacyUniqueIndexes = indexes.filter((index) =>
    isDisplayNameIndex(index) && index.unique === true
  );
  const records = await readRouterRecords(collection);
  validateDisplayNames(records);
  const duplicateNames = summarizeDuplicateRouterNames(records);
  const recordsNeedingBackfill = records.filter((record) =>
    record.normalizedDisplayName !== normalizedName(record.displayName)
  );
  const result = {
    dryRun,
    applied: false,
    routerCount: records.length,
    recordsNeedingBackfill: recordsNeedingBackfill.length,
    recordsChanged: 0,
    duplicateNames,
    uniqueIndexesToDrop: legacyUniqueIndexes.map((index) => index.name),
    normalizedIndexVerified: indexes.some(isNormalizedIndex),
  };

  if (dryRun) return result;
  if (duplicateNames.length > 0) {
    throw new Error(
      "Normalized duplicate router names were found; no changes were made. Review the dry-run report and resolve conflicts manually.",
    );
  }

  for (const record of recordsNeedingBackfill) {
    await collection.updateOne(
      { _id: record._id },
      { $set: { normalizedDisplayName: normalizedName(record.displayName) } },
    );
  }

  const backfilledRecords = await readRouterRecords(collection);
  validateDisplayNames(backfilledRecords);
  const invalidNormalizedRecords = backfilledRecords.filter((record) =>
    record.normalizedDisplayName !== normalizedName(record.displayName)
  );
  if (invalidNormalizedRecords.length > 0) {
    throw new Error(
      "Router display-name backfill verification failed; the legacy unique index was preserved.",
    );
  }

  const backfilledDuplicates = summarizeDuplicateRouterNames(backfilledRecords);
  if (backfilledDuplicates.length > 0) {
    throw new Error(
      "Normalized duplicate router names were found after backfill; the legacy unique index was preserved.",
    );
  }

  await collection.createIndex(
    { normalizedDisplayName: 1 },
    {
      name: normalizedIndexName,
      unique: true,
      partialFilterExpression: { normalizedDisplayName: { $type: "string" } },
    },
  );
  const indexesAfterCreate = await collection.indexes();
  if (!indexesAfterCreate.some(isNormalizedIndex)) {
    throw new Error(
      "Normalized unique index verification failed; the legacy unique index was preserved.",
    );
  }

  const postIndexRecords = await readRouterRecords(collection);
  validateDisplayNames(postIndexRecords);
  if (
    postIndexRecords.some((record) =>
      record.normalizedDisplayName !== normalizedName(record.displayName)
    ) ||
    summarizeDuplicateRouterNames(postIndexRecords).length > 0
  ) {
    throw new Error(
      "Router display-name data changed during index creation; the legacy unique index was preserved.",
    );
  }

  for (const index of legacyUniqueIndexes) {
    await collection.dropIndex(index.name);
  }

  const hasDisplayNameLookup = indexesAfterCreate.some((index) =>
    index.name === displayNameIndexName &&
    isDisplayNameIndex(index) &&
    index.unique !== true
  );
  if (!hasDisplayNameLookup) {
    await collection.createIndex(
      { displayName: 1 },
      { name: displayNameIndexName },
    );
  }

  const finalIndexes = await collection.indexes();
  if (!finalIndexes.some(isNormalizedIndex)) {
    throw new Error("Normalized unique index is missing after migration.");
  }
  if (finalIndexes.some((index) => isDisplayNameIndex(index) && index.unique === true)) {
    throw new Error("A legacy unique display-name index remains after migration.");
  }

  return {
    ...result,
    dryRun: false,
    applied: true,
    recordsChanged: recordsNeedingBackfill.length,
    recordsNeedingBackfill: 0,
    normalizedIndexVerified: true,
    uniqueIndexesToDrop: legacyUniqueIndexes.map((index) => index.name),
  };
}

export function parseMigrationOptions(args, env) {
  const targetDatabase = optionValue(args, "--target-database");
  const targetEnvironment = optionValue(args, "--target-environment")?.toLowerCase();
  const apply = args.includes("--apply");
  const dryRun = args.includes("--dry-run") || !apply;
  const environment = (env.NODE_ENV ?? "development").toLowerCase();
  const configuredEnvironment = env.XLINK_MIGRATION_ENVIRONMENT?.toLowerCase();

  if (args.includes("--apply") && args.includes("--dry-run")) {
    throw new Error("Choose either --apply or --dry-run.");
  }
  if (!targetDatabase || !/^[A-Za-z0-9_-]{1,63}$/.test(targetDatabase)) {
    throw new Error("Provide a valid --target-database name.");
  }
  if (!["development", "test", "staging", "production"].includes(targetEnvironment)) {
    throw new Error("Provide --target-environment as development, test, staging, or production.");
  }
  if (!["development", "test", "staging", "production"].includes(configuredEnvironment)) {
    throw new Error("XLINK_MIGRATION_ENVIRONMENT must identify this deployment environment.");
  }
  if (targetEnvironment !== configuredEnvironment) {
    throw new Error("--target-environment must exactly match XLINK_MIGRATION_ENVIRONMENT.");
  }
  if (!env.MONGODB_URI) throw new Error("MONGODB_URI must be configured for this migration.");
  if (databaseNameFromUri(env.MONGODB_URI) !== targetDatabase) {
    throw new Error("--target-database must exactly match the database in MONGODB_URI.");
  }
  if (environment === "production" && targetEnvironment !== "production") {
    throw new Error("NODE_ENV=production requires --target-environment production.");
  }
  const productionTarget = environment === "production" || targetEnvironment === "production";
  if (
    productionTarget &&
    (
      !args.includes("--allow-production-migration") ||
      env.XLINK_PRODUCTION_MIGRATION_APPROVAL !== `I_ACKNOWLEDGE_PRODUCTION:${targetDatabase}`
    )
  ) {
    throw new Error(
      "Production targets are blocked by default; override requires --allow-production-migration and a matching XLINK_PRODUCTION_MIGRATION_APPROVAL.",
    );
  }
  if (apply && !args.includes("--confirm-maintenance-window")) {
    throw new Error("Confirm the API and all other router writers are stopped with --confirm-maintenance-window.");
  }
  return {
    targetDatabase,
    targetEnvironment,
    environment,
    configuredEnvironment,
    dryRun,
  };
}

export async function connectMigrationDatabase(uri, mongooseInstance = mongoose) {
  const connection = mongooseInstance.createConnection(uri, {
    autoIndex: false,
    autoCreate: false,
  });
  await connection.asPromise();
  return connection;
}

export async function executeMigration({
  args,
  env,
  connect = connectMigrationDatabase,
  output = console.log,
}) {
  const options = parseMigrationOptions(args, env);
  output("Router display-name index migration target.", {
    database: options.targetDatabase,
    environment: options.targetEnvironment,
    nodeEnvironment: options.environment,
    configuredEnvironment: options.configuredEnvironment,
    mode: options.dryRun ? "dry-run" : "apply",
  });
  const connection = await connect(env.MONGODB_URI);
  try {
    const result = await migrateRouterDisplayNameIndex(
      connection.db.collection(collectionName),
      { dryRun: options.dryRun },
    );
    output(JSON.stringify(result, null, 2));
    return result;
  } finally {
    await connection.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  executeMigration({
    args: process.argv.slice(2),
    env: process.env,
  }).catch((error) => {
    console.error("Router display-name index migration failed.", {
      errorCode: error?.code ?? "migration_failed",
      message: error instanceof Error ? error.message : "Unknown migration error.",
    });
    process.exitCode = 1;
  });
}
