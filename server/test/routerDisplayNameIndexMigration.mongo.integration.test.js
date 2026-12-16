import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { test } from "node:test";
import { resolveMigrationTestTarget } from "../test-support/gatewayMigrationTestTarget.js";
import { migrateRouterDisplayNameIndex } from "../migrateRouterDisplayNameIndex.js";

const integrationEnabled = process.env.XLINK_RUN_ROUTER_NAME_MONGO_INTEGRATION === "1";

test("router display-name migration against a disposable MongoDB test database", {
  skip: !integrationEnabled &&
    "Set XLINK_RUN_ROUTER_NAME_MONGO_INTEGRATION=1 to opt in.",
}, async () => {
  const generatedLocalDatabase = `xlink_migration_test_${randomUUID().replace(/-/g, "")}`;
  const target = resolveMigrationTestTarget(process.env, generatedLocalDatabase);
  console.log("MongoDB router-name migration integration target", {
    hostnames: target.hostnames,
    databaseName: target.databaseName,
    mode: target.atlasMode ? "atlas" : "local",
  });
  const connection = mongoose.createConnection(target.uri, {
    autoIndex: false,
    autoCreate: false,
  });
  let validationSucceeded = false;
  let databaseCreated = false;

  try {
    try {
      await connection.asPromise();
    } catch {
      throw new Error("Unable to connect to the validated MongoDB migration test target.");
    }
    assert.equal(connection.name, target.databaseName);
    const database = connection.db;
    assert.equal((await database.listCollections().toArray()).length, 0);
    databaseCreated = true;

    const backfill = database.collection("router_name_backfill");
    await backfill.insertMany([
      { _id: "legacy-a", displayName: "  Ｎｏｒｔｈ Office " },
      { _id: "legacy-b", displayName: "South Office" },
    ]);
    await backfill.createIndex(
      { displayName: 1 },
      { name: "displayName_1", unique: true },
    );
    const originals = await backfill.find({}).sort({ _id: 1 }).toArray();
    const migrated = await migrateRouterDisplayNameIndex(backfill, { dryRun: false });
    assert.equal(migrated.recordsChanged, 2);
    assert.deepEqual(
      (await backfill.find({}).sort({ _id: 1 }).toArray()).map((record) =>
        record.normalizedDisplayName
      ),
      ["north office", "south office"],
    );
    assert.deepEqual(
      (await backfill.find({}).sort({ _id: 1 }).toArray()).map(({ _id, displayName }) => ({
        _id,
        displayName,
      })),
      originals.map(({ _id, displayName }) => ({ _id, displayName })),
    );
    let indexes = await backfill.indexes();
    assert.ok(indexes.some((index) =>
      index.name === "router_normalized_display_name_unique" &&
      index.unique === true &&
      index.partialFilterExpression?.normalizedDisplayName?.$type === "string"
    ));
    assert.equal(indexes.some((index) => index.name === "displayName_1"), false);

    const rerun = await migrateRouterDisplayNameIndex(backfill, { dryRun: false });
    assert.equal(rerun.applied, true);
    assert.equal(rerun.recordsChanged, 0);
    indexes = await backfill.indexes();
    assert.ok(indexes.some((index) => index.name === "router_normalized_display_name_unique"));
    assert.ok(indexes.some((index) => index.name === "displayName_lookup" && !index.unique));

    for (const [collectionName, names] of [
      ["router_name_exact_duplicates", ["Duplicate", "Duplicate"]],
      ["router_name_case_space_duplicates", ["North Office", " north office "]],
    ]) {
      const duplicates = database.collection(collectionName);
      await duplicates.insertMany(names.map((displayName, index) => ({
        _id: `${collectionName}-${index}`,
        displayName,
      })));
      const recordsBefore = await duplicates.find({}).sort({ _id: 1 }).toArray();
      const indexesBefore = await duplicates.indexes();
      await assert.rejects(
        migrateRouterDisplayNameIndex(duplicates, { dryRun: false }),
        /Normalized duplicate router names were found/,
      );
      assert.deepEqual(await duplicates.find({}).sort({ _id: 1 }).toArray(), recordsBefore);
      assert.deepEqual(await duplicates.indexes(), indexesBefore);
    }

    const failedIndex = database.collection("router_name_index_failure");
    await failedIndex.insertOne({ _id: "legacy-c", displayName: "Legacy Router" });
    await failedIndex.createIndex(
      { displayName: 1 },
      { name: "displayName_1", unique: true },
    );
    await failedIndex.createIndex(
      { collisionProbe: 1 },
      { name: "router_normalized_display_name_unique" },
    );
    await assert.rejects(
      migrateRouterDisplayNameIndex(failedIndex, { dryRun: false }),
    );
    assert.ok((await failedIndex.indexes()).some((index) =>
      index.name === "displayName_1" && index.unique === true
    ));
    assert.ok((await failedIndex.indexes()).some((index) =>
      index.name === "router_normalized_display_name_unique" &&
      index.key.collisionProbe === 1
    ));
    await failedIndex.dropIndex("router_normalized_display_name_unique");
    const resumedMigration = await migrateRouterDisplayNameIndex(failedIndex, { dryRun: false });
    assert.equal(resumedMigration.applied, true);
    assert.equal(resumedMigration.recordsChanged, 0);
    assert.ok((await failedIndex.indexes()).some((index) =>
      index.name === "router_normalized_display_name_unique" &&
      index.unique === true
    ));
    assert.equal((await failedIndex.indexes()).some((index) =>
      index.name === "displayName_1"
    ), false);

    validationSucceeded = true;
  } finally {
    if (validationSucceeded && databaseCreated) {
      await connection.dropDatabase();
    } else {
      console.error("Disposable router-name migration test database retained for inspection.", {
        databaseName: target.databaseName,
      });
    }
    await connection.close();
  }
});
