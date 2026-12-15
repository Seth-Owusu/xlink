import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { test } from "node:test";
import { resolveMigrationTestTarget } from "../test-support/gatewayMigrationTestTarget.js";

const integrationEnabled = process.env.XLINK_RUN_MONGO_MIGRATION_INTEGRATION === "1";

function sortIndexes(indexes) {
  return indexes.sort((left, right) => left.name.localeCompare(right.name));
}

test("gateway address migration against a disposable MongoDB test database", {
  skip: !integrationEnabled &&
    "Set XLINK_RUN_MONGO_MIGRATION_INTEGRATION=1 to opt in.",
}, async () => {
  const generatedLocalDatabase = `xlink_migration_test_${randomUUID().replace(/-/g, "")}`;
  const target = resolveMigrationTestTarget(process.env, generatedLocalDatabase);
  console.log("MongoDB migration integration target", {
    hostnames: target.hostnames,
    databaseName: target.databaseName,
    mode: target.atlasMode ? "atlas" : "local",
  });
  const { migrateGatewayAddressReservations } = await import(
    "../migrateGatewayAddressReservations.js"
  );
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
    const existingCollections = await database.listCollections().toArray();
    assert.equal(
      existingCollections.length,
      0,
      "Migration test target must be a fresh, empty disposable database.",
    );
    const registrations = database.collection("routergatewayregistrations");
    await database.createCollection(registrations.collectionName);
    databaseCreated = true;
    // Keep legacy assignments to verify this migration changes reservation metadata only.
    await registrations.insertMany([
      {
        routerId: "active-router",
        tunnelAddress: "10.88.0.2",
        active: true,
        status: "connected",
        provisioningStatus: "provisioned",
      },
      {
        routerId: "pending-router",
        tunnelAddress: "10.88.0.3",
        active: true,
        status: "pending",
        provisioningStatus: "queued",
      },
      {
        routerId: "revoked-router",
        tunnelAddress: "10.88.0.4",
        active: false,
        status: "revoked",
        provisioningStatus: "revoked",
      },
      {
        routerId: "failed-router",
        tunnelAddress: "10.88.0.5",
        active: false,
        status: "offline",
        provisioningStatus: "revocation_failed",
      },
      {
        routerId: "conflicted-router",
        tunnelAddress: "10.88.0.6",
        active: false,
        status: "revoked",
        provisioningStatus: "revocation_failed",
      },
      {
        routerId: "legacy-missing-provisioning-status",
        tunnelAddress: "10.88.0.7",
        active: false,
        status: "revoked",
      },
      {
        routerId: "missing-generic-status",
        tunnelAddress: "10.88.0.8",
        active: false,
        provisioningStatus: "revoked",
      },
    ]);
    await registrations.createIndex(
      { tunnelAddress: 1 },
      { name: "tunnelAddress_1", unique: true },
    );
    await registrations.createIndex({ routerId: 1 }, { name: "routerId_1" });

    const documentsBeforeDryRun = await registrations.find({}).sort({ routerId: 1 }).toArray();
    const indexesBeforeDryRun = sortIndexes(await registrations.indexes());
    const collectionsBeforeDryRun = (await database.listCollections().toArray())
      .map((item) => item.name)
      .sort();
    const dryRun = await migrateGatewayAddressReservations(registrations, { dryRun: true });

    assert.equal(dryRun.documentCount, 7);
    assert.equal(dryRun.reservedRegistrations, 6);
    assert.equal(dryRun.releasedRegistrations, 1);
    assert.deepEqual(await registrations.find({}).sort({ routerId: 1 }).toArray(), documentsBeforeDryRun);
    assert.deepEqual(sortIndexes(await registrations.indexes()), indexesBeforeDryRun);
    assert.deepEqual(
      (await database.listCollections().toArray()).map((item) => item.name).sort(),
      collectionsBeforeDryRun,
    );

    const absentCollectionName = "dry_run_must_not_create_this_collection";
    const absentCollectionsBefore = (await database.listCollections().toArray())
      .map((item) => item.name)
      .sort();
    const absentDryRun = await migrateGatewayAddressReservations(
      database.collection(absentCollectionName),
      { dryRun: true },
    );
    assert.equal(absentDryRun.documentCount, 0);
    assert.equal(absentDryRun.createDesiredIndex, true);
    assert.deepEqual(
      (await database.listCollections().toArray()).map((item) => item.name).sort(),
      absentCollectionsBefore,
    );

    await migrateGatewayAddressReservations(registrations);
    const migrated = await registrations.find({}).sort({ routerId: 1 }).toArray();
    const reservedByRouter = new Map(migrated.map((record) => [
      record.routerId,
      record.tunnelAddressReserved,
    ]));
    assert.equal(reservedByRouter.get("active-router"), true);
    assert.equal(reservedByRouter.get("pending-router"), true);
    assert.equal(reservedByRouter.get("revoked-router"), false);
    assert.equal(reservedByRouter.get("failed-router"), true);
    assert.equal(reservedByRouter.get("conflicted-router"), true);
    assert.equal(reservedByRouter.get("legacy-missing-provisioning-status"), true);
    assert.equal(reservedByRouter.get("missing-generic-status"), true);

    const migratedIndexes = await registrations.indexes();
    assert.equal(migratedIndexes.some((index) => index.name === "tunnelAddress_1" && !index.partialFilterExpression), false);
    assert.ok(migratedIndexes.some((index) =>
      index.name === "tunnelAddress_1" &&
      index.unique === true &&
      index.partialFilterExpression?.tunnelAddressReserved === true
    ));
    assert.ok(migratedIndexes.some((index) => index.name === "routerId_1"));

    await registrations.dropIndex("tunnelAddress_1");
    const resumed = await migrateGatewayAddressReservations(registrations);
    assert.equal(resumed.createDesiredIndex, true);
    assert.ok((await registrations.indexes()).some((index) =>
      index.name === "tunnelAddress_1" &&
      index.unique === true &&
      index.partialFilterExpression?.tunnelAddressReserved === true
    ));

    const duplicateCollection = database.collection("duplicate_reserved_address_probe");
    await database.createCollection(duplicateCollection.collectionName);
    await duplicateCollection.insertMany([
      {
        routerId: "duplicate-a",
        tunnelAddress: "10.88.0.20",
        active: true,
        status: "pending",
        provisioningStatus: "queued",
      },
      {
        routerId: "duplicate-b",
        tunnelAddress: "10.88.0.20",
        active: true,
        status: "pending",
        provisioningStatus: "queued",
      },
    ]);
    await duplicateCollection.createIndex({ routerId: 1 }, { name: "unrelated_probe_index" });
    await duplicateCollection.createIndex(
      { tunnelAddress: 1 },
      { name: "tunnelAddress_1" },
    );
    const duplicateDocumentsBefore = await duplicateCollection.find({}).sort({ routerId: 1 }).toArray();
    const duplicateIndexesBefore = sortIndexes(await duplicateCollection.indexes());
    await assert.rejects(
      migrateGatewayAddressReservations(duplicateCollection),
      /reserved addresses are duplicated/,
    );
    assert.deepEqual(await duplicateCollection.find({}).sort({ routerId: 1 }).toArray(), duplicateDocumentsBefore);
    assert.deepEqual(sortIndexes(await duplicateCollection.indexes()), duplicateIndexesBefore);
    validationSucceeded = true;
  } finally {
    if (validationSucceeded && databaseCreated) {
      await connection.dropDatabase();
    } else {
      console.error("Disposable gateway migration test database retained for inspection.", {
        databaseName: target.databaseName,
      });
    }
    await connection.close();
  }
});
