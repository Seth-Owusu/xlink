import "dotenv/config";
import mongoose from "mongoose";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const registrationCollectionName = "routergatewayregistrations";
const addressIndexName = "tunnelAddress_1";
const reservationExpression = {
  $cond: [
    {
      $and: [
        { $eq: ["$active", false] },
        { $eq: ["$provisioningStatus", "revoked"] },
        { $eq: ["$status", "revoked"] },
      ],
    },
    false,
    true,
  ],
};

function hasTunnelAddressKey(index) {
  return Object.keys(index.key ?? {}).length === 1 && index.key.tunnelAddress === 1;
}

function isDesiredAddressIndex(index) {
  return index.name === addressIndexName &&
    hasTunnelAddressKey(index) &&
    index.unique === true &&
    index.partialFilterExpression?.tunnelAddressReserved === true &&
    Object.keys(index.partialFilterExpression).length === 1 &&
    index.sparse !== true &&
    index.expireAfterSeconds === undefined &&
    index.collation === undefined;
}

function isLegacyAddressIndex(index) {
  return index.name === addressIndexName &&
    hasTunnelAddressKey(index) &&
    index.unique === true &&
    index.partialFilterExpression === undefined &&
    index.sparse !== true &&
    index.expireAfterSeconds === undefined &&
    index.collation === undefined;
}

function shouldReserveAddress(registration) {
  return !(
    registration.active === false &&
    registration.provisioningStatus === "revoked" &&
    registration.status === "revoked"
  );
}

async function readRegistrationPlan(collection) {
  const cursor = collection.find({}, {
    projection: {
      tunnelAddress: 1,
      tunnelAddressReserved: 1,
      active: 1,
      provisioningStatus: 1,
      status: 1,
    },
  });
  const reservedByAddress = new Map();
  let documentCount = 0;
  let reservationsToSet = 0;
  let reservedRegistrations = 0;
  let releasedRegistrations = 0;
  for await (const record of cursor) {
    documentCount += 1;
    const shouldReserve = shouldReserveAddress(record);
    if (record.tunnelAddressReserved !== shouldReserve) reservationsToSet += 1;
    if (shouldReserve) {
      reservedRegistrations += 1;
      const address = record.tunnelAddress ?? null;
      reservedByAddress.set(address, (reservedByAddress.get(address) ?? 0) + 1);
    } else {
      releasedRegistrations += 1;
    }
  }
  return {
    documentCount,
    reservationsToSet,
    reservedRegistrations,
    releasedRegistrations,
    duplicateAddresses: [...reservedByAddress]
      .filter(([, count]) => count > 1)
      .map(([tunnelAddress, count]) => ({ tunnelAddress, count })),
  };
}

function getIndexPlan(indexes) {
  const namedIndex = indexes.find((index) => index.name === addressIndexName);
  const blockers = [];
  if (
    namedIndex &&
    !isDesiredAddressIndex(namedIndex) &&
    !isLegacyAddressIndex(namedIndex)
  ) {
    blockers.push(`Index "${addressIndexName}" does not match the known legacy or target definition.`);
  }

  for (const index of indexes) {
    if (
      index.name !== addressIndexName &&
      hasTunnelAddressKey(index) &&
      index.unique === true
    ) {
      blockers.push(`Unique tunnel-address index "${index.name}" must be reviewed manually.`);
    }
  }

  const desiredIndexPresent = Boolean(namedIndex && isDesiredAddressIndex(namedIndex));
  const legacyIndexPresent = Boolean(namedIndex && isLegacyAddressIndex(namedIndex));
  return {
    blockers,
    desiredIndexPresent,
    legacyIndexToDrop: legacyIndexPresent ? addressIndexName : null,
    createDesiredIndex: !desiredIndexPresent,
    unrelatedIndexesPreserved: indexes
      .filter((index) => index.name !== addressIndexName)
      .map((index) => index.name),
  };
}

async function readIndexes(collection) {
  try {
    return await collection.indexes();
  } catch (error) {
    if (error?.code === 26 || error?.codeName === "NamespaceNotFound") return [];
    throw error;
  }
}

export async function migrateGatewayAddressReservations(collection, { dryRun = false } = {}) {
  const [registrationPlan, indexes] = await Promise.all([
    readRegistrationPlan(collection),
    readIndexes(collection),
  ]);
  const indexPlan = getIndexPlan(indexes);
  const plan = {
    ...registrationPlan,
    ...indexPlan,
    canApply: registrationPlan.duplicateAddresses.length === 0 && indexPlan.blockers.length === 0,
  };

  if (dryRun) return { ...plan, dryRun: true, applied: false };
  if (registrationPlan.duplicateAddresses.length > 0) {
    throw new Error("Cannot migrate gateway addresses while reserved addresses are duplicated.");
  }
  if (indexPlan.blockers.length > 0) {
    throw new Error(`Cannot migrate gateway address indexes: ${indexPlan.blockers.join(" ")}`);
  }

  const updateResult = registrationPlan.documentCount === 0
    ? { modifiedCount: 0 }
    : await collection.updateMany({}, [
        { $set: { tunnelAddressReserved: reservationExpression } },
      ]);
  if (indexPlan.legacyIndexToDrop) {
    await collection.dropIndex(indexPlan.legacyIndexToDrop);
  }
  if (indexPlan.createDesiredIndex) {
    await collection.createIndex(
      { tunnelAddress: 1 },
      {
        name: addressIndexName,
        unique: true,
        partialFilterExpression: { tunnelAddressReserved: true },
      },
    );
  }
  return {
    ...plan,
    dryRun: false,
    applied: true,
    modifiedCount: updateResult.modifiedCount ?? 0,
  };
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
  if (!databaseName) {
    throw new Error("MONGODB_URI must include a database name in its path.");
  }
  return databaseName;
}

export function parseMigrationOptions(args, env) {
  const targetDatabase = optionValue(args, "--target-database");
  const targetEnvironment = optionValue(args, "--target-environment")?.toLowerCase();
  const dryRun = args.includes("--dry-run");
  const environment = (env.NODE_ENV ?? "development").toLowerCase();
  const configuredEnvironment = env.XLINK_MIGRATION_ENVIRONMENT?.toLowerCase();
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
    throw new Error("--target-environment must match XLINK_MIGRATION_ENVIRONMENT.");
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
  if (!dryRun && !args.includes("--confirm-maintenance-window")) {
    throw new Error("Confirm the API and gateway agent are stopped with --confirm-maintenance-window.");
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
  output("Gateway address migration target.", {
    database: options.targetDatabase,
    environment: options.targetEnvironment,
    nodeEnvironment: options.environment,
    configuredEnvironment: options.configuredEnvironment,
    mode: options.dryRun ? "dry-run" : "apply",
  });
  const connection = await connect(env.MONGODB_URI);
  try {
    const result = await migrateGatewayAddressReservations(
      connection.db.collection(registrationCollectionName),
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
    console.error("Gateway address reservation migration failed.", {
      errorCode: error?.code ?? "migration_failed",
    });
    process.exitCode = 1;
  });
}
