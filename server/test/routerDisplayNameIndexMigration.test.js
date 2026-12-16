import assert from "node:assert/strict";
import { test } from "node:test";
import { Router } from "../models/Router.js";
import {
  migrateRouterDisplayNameIndex,
  parseMigrationOptions,
} from "../migrateRouterDisplayNameIndex.js";

function createCollection({
  records = [],
  indexes = [],
  failCreateIndex = false,
  hideNormalizedIndex = false,
  insertRecordOnNormalizedIndex = false,
  failUpdateOnceAt = null,
} = {}) {
  const state = {
    records: structuredClone(records),
    indexes: structuredClone(indexes),
    mutations: [],
    failCreateIndex,
    hideNormalizedIndex,
    insertRecordOnNormalizedIndex,
    failUpdateOnceAt,
    updateCount: 0,
  };
  return {
    state,
    collection: {
      async indexes() {
        const indexesToReturn = state.hideNormalizedIndex
          ? state.indexes.filter((index) =>
            index.name !== "router_normalized_display_name_unique"
          )
          : state.indexes;
        return structuredClone(indexesToReturn);
      },
      find(_query, _options) {
        return {
          async toArray() {
            return structuredClone(state.records);
          },
        };
      },
      async updateOne(filter, update) {
        state.mutations.push(`update:${filter._id}`);
        state.updateCount += 1;
        if (state.updateCount === state.failUpdateOnceAt) {
          state.failUpdateOnceAt = null;
          throw new Error("simulated migration interruption");
        }
        const record = state.records.find((item) => item._id === filter._id);
        Object.assign(record, update.$set);
        return { matchedCount: 1, modifiedCount: 1 };
      },
      async dropIndex(name) {
        state.mutations.push(`drop:${name}`);
        state.indexes = state.indexes.filter((index) => index.name !== name);
      },
      async createIndex(key, options) {
        state.mutations.push(`create:${options.name}`);
        if (state.failCreateIndex) throw new Error("index creation failed");
        state.indexes = state.indexes.filter((index) => index.name !== options.name);
        state.indexes.push({ key, ...options });
        if (
          state.insertRecordOnNormalizedIndex &&
          options.name === "router_normalized_display_name_unique"
        ) {
          state.records.push({ _id: "late-router", displayName: "Late Router" });
        }
        return options.name;
      },
    },
  };
}

const legacyIndexes = [
  { name: "_id_", key: { _id: 1 } },
  { name: "displayName_1", key: { displayName: 1 }, unique: true },
];
const sampleRecords = [
  { _id: "router-a", displayName: "North Office" },
  { _id: "router-b", displayName: "South Office" },
];

test("Router display names use a non-unique lookup index and partial unique normalized index", () => {
  const displayNameIndex = Router.schema.indexes().find(([key]) =>
    Object.keys(key).length === 1 && key.displayName === 1
  );
  assert.ok(displayNameIndex);
  assert.equal(displayNameIndex[1].unique, undefined);
  assert.equal(displayNameIndex[1].name, "displayName_lookup");

  const normalizedNameIndex = Router.schema.indexes().find(([key]) =>
    Object.keys(key).length === 1 && key.normalizedDisplayName === 1
  );
  assert.ok(normalizedNameIndex);
  assert.equal(normalizedNameIndex[1].unique, true);
  assert.deepEqual(normalizedNameIndex[1].partialFilterExpression, {
    normalizedDisplayName: { $type: "string" },
  });
  assert.equal(normalizedNameIndex[1].name, "router_normalized_display_name_unique");
});

test("router name index dry-run detects duplicates and backfill needs without changing data or indexes", async () => {
  const { collection, state } = createCollection({
    records: [
      ...sampleRecords,
      { _id: "router-c", displayName: " NORTH OFFICE " },
    ],
    indexes: legacyIndexes,
  });

  const result = await migrateRouterDisplayNameIndex(collection, { dryRun: true });

  assert.equal(result.routerCount, 3);
  assert.equal(result.recordsNeedingBackfill, 3);
  assert.deepEqual(result.uniqueIndexesToDrop, ["displayName_1"]);
  assert.deepEqual(result.duplicateNames, [{
    displayName: "North Office",
    routerIds: ["router-a", "router-c"],
    count: 2,
  }]);
  assert.deepEqual(state.mutations, []);
  assert.equal(state.records[0].normalizedDisplayName, undefined);
});

test("migration refuses exact duplicate names without changing records or indexes", async () => {
  const records = [
    { _id: "router-a", displayName: "Same Name" },
    { _id: "router-b", displayName: "Same Name" },
  ];
  const { collection, state } = createCollection({ records, indexes: legacyIndexes });

  await assert.rejects(
    migrateRouterDisplayNameIndex(collection, { dryRun: false }),
    /Normalized duplicate router names were found/,
  );
  assert.deepEqual(state.mutations, []);
  assert.deepEqual(state.records, records);
  assert.ok(state.indexes.some((index) => index.name === "displayName_1"));
});

test("migration refuses case and whitespace variants without changing records", async () => {
  const records = [
    { _id: "router-a", displayName: "North Office" },
    { _id: "router-b", displayName: " north office " },
  ];
  const { collection, state } = createCollection({ records });

  await assert.rejects(
    migrateRouterDisplayNameIndex(collection, { dryRun: false }),
    /Normalized duplicate router names were found/,
  );
  assert.deepEqual(state.mutations, []);
  assert.deepEqual(state.records, records);
});

test("migration backfills, verifies the replacement index, then drops the legacy index and safely reruns", async () => {
  const { collection, state } = createCollection({
    records: [
      { _id: "router-a", displayName: "North Office" },
      { _id: "router-b", displayName: " Ｓｏｕｔｈ  Office " },
    ],
    indexes: legacyIndexes,
  });
  const originalRecords = structuredClone(state.records);

  const result = await migrateRouterDisplayNameIndex(collection, { dryRun: false });

  assert.equal(result.applied, true);
  assert.equal(result.recordsChanged, 2);
  assert.deepEqual(
    state.records.map((record) => record.normalizedDisplayName),
    ["north office", "south  office"],
  );
  assert.deepEqual(state.mutations, [
    "update:router-a",
    "update:router-b",
    "create:router_normalized_display_name_unique",
    "drop:displayName_1",
    "create:displayName_lookup",
  ]);
  assert.ok(state.indexes.some((index) =>
    index.name === "router_normalized_display_name_unique" && index.unique === true
  ));
  assert.equal(state.indexes.some((index) => index.name === "displayName_1"), false);
  assert.deepEqual(
    state.records.map(({ _id, displayName }) => ({ _id, displayName })),
    originalRecords,
  );

  const rerun = await migrateRouterDisplayNameIndex(collection, { dryRun: false });
  assert.equal(rerun.applied, true);
  assert.equal(rerun.recordsChanged, 0);
  assert.equal(state.mutations.filter((mutation) => mutation.startsWith("drop:")).length, 1);
});

test("migration resumes safely after interruption during backfill", async () => {
  const { collection, state } = createCollection({
    records: sampleRecords,
    indexes: legacyIndexes,
    failUpdateOnceAt: 2,
  });

  await assert.rejects(
    migrateRouterDisplayNameIndex(collection, { dryRun: false }),
    /simulated migration interruption/,
  );
  assert.equal(state.records[0].normalizedDisplayName, "north office");
  assert.equal(state.records[1].normalizedDisplayName, undefined);
  assert.ok(state.indexes.some((index) => index.name === "displayName_1"));
  assert.equal(
    state.indexes.some((index) => index.name === "router_normalized_display_name_unique"),
    false,
  );

  const resumed = await migrateRouterDisplayNameIndex(collection, { dryRun: false });
  assert.equal(resumed.applied, true);
  assert.equal(resumed.recordsChanged, 1);
  assert.deepEqual(
    state.records.map((record) => record.normalizedDisplayName),
    ["north office", "south office"],
  );
  assert.equal(state.indexes.some((index) => index.name === "displayName_1"), false);
});

test("index creation failure preserves the legacy unique index", async () => {
  const { collection, state } = createCollection({
    records: sampleRecords,
    indexes: legacyIndexes,
    failCreateIndex: true,
  });

  await assert.rejects(
    migrateRouterDisplayNameIndex(collection, { dryRun: false }),
    /index creation failed/,
  );
  assert.ok(state.indexes.some((index) => index.name === "displayName_1"));
  assert.equal(state.mutations.some((mutation) => mutation.startsWith("drop:")), false);
  assert.equal(state.records[0].normalizedDisplayName, "north office");
});

test("migration does not drop the legacy index unless the replacement can be verified", async () => {
  const { collection, state } = createCollection({
    records: sampleRecords,
    indexes: legacyIndexes,
    hideNormalizedIndex: true,
  });

  await assert.rejects(
    migrateRouterDisplayNameIndex(collection, { dryRun: false }),
    /verification failed/,
  );
  assert.ok(state.indexes.some((index) => index.name === "displayName_1"));
  assert.equal(state.mutations.some((mutation) => mutation.startsWith("drop:")), false);
});

test("migration preserves the legacy index if router data changes during index creation", async () => {
  const { collection, state } = createCollection({
    records: sampleRecords,
    indexes: legacyIndexes,
    insertRecordOnNormalizedIndex: true,
  });

  await assert.rejects(
    migrateRouterDisplayNameIndex(collection, { dryRun: false }),
    /data changed during index creation/,
  );
  assert.ok(state.indexes.some((index) => index.name === "displayName_1"));
  assert.equal(state.mutations.some((mutation) => mutation.startsWith("drop:")), false);
});

test("migration refuses blank display names before making changes", async () => {
  const { collection, state } = createCollection({
    records: [{ _id: "router-a", displayName: "  " }],
    indexes: legacyIndexes,
  });

  await assert.rejects(
    migrateRouterDisplayNameIndex(collection, { dryRun: false }),
    /missing or blank display names/,
  );
  assert.deepEqual(state.mutations, []);
});

test("router name migration options require exact environment and database matches", () => {
  const env = {
    NODE_ENV: "development",
    XLINK_MIGRATION_ENVIRONMENT: "development",
    MONGODB_URI: "mongodb://localhost:27017/xlink_dev",
  };

  assert.equal(
    parseMigrationOptions(["--dry-run", "--target-database", "xlink_dev", "--target-environment", "development"], env).dryRun,
    true,
  );
  assert.throws(
    () => parseMigrationOptions(
      ["--apply", "--target-database", "xlink_live", "--target-environment", "production", "--confirm-maintenance-window"],
      env,
    ),
    /must exactly match/,
  );
  assert.throws(
    () => parseMigrationOptions(
      ["--apply", "--target-database", "xlink_dev", "--target-environment", "development"],
      env,
    ),
    /maintenance-window/,
  );
  assert.throws(
    () => parseMigrationOptions(
      ["--apply", "--target-database", "xlink_dev", "--target-environment", "production", "--confirm-maintenance-window"],
      {
        ...env,
        NODE_ENV: "production",
        XLINK_MIGRATION_ENVIRONMENT: "production",
      },
    ),
    /Production targets are blocked/,
  );
});
