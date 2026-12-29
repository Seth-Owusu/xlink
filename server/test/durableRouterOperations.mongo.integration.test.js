import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { test } from "node:test";
import {
  createMongoDurableCommandRepository,
  encryptOperationPayload,
} from "../durableRouterOperations.js";
import { RouterCommand } from "../models/RouterCommand.js";

const integrationEnabled = process.env.XLINK_RUN_MONGO_DURABLE_OPS_INTEGRATION === "1";
const PAYLOAD_SECRET = "c7-mongo-durable-ops-test-payload-secret-32chars";

function buildDatabaseUri(baseUri, databaseName) {
  const parsed = new URL(baseUri);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

function makeEncryptedPayload({ siteId, routerId, commandId, operation, payload }) {
  return encryptOperationPayload(payload, PAYLOAD_SECRET, {
    siteId,
    routerId: routerId ? String(routerId) : "",
    commandId,
    operation,
  });
}

test("durable router operations repository against a disposable MongoDB test database", {
  skip: !integrationEnabled &&
    "Set XLINK_RUN_MONGO_DURABLE_OPS_INTEGRATION=1 to opt in.",
}, async () => {
  const databaseName = `xlink_durable_ops_test_${randomUUID().replace(/-/g, "")}`;
  const baseUri = process.env.XLINK_MONGO_TEST_URI || "mongodb://127.0.0.1:27017";
  const uri = buildDatabaseUri(baseUri, databaseName);

  const connection = mongoose.createConnection(uri, {
    autoIndex: false,
    autoCreate: false,
  });

  let validationSucceeded = false;
  let databaseCreated = false;

  try {
    await connection.asPromise();
    assert.equal(connection.name, databaseName);
    const database = connection.db;
    const existingCollections = await database.listCollections().toArray();
    assert.equal(
      existingCollections.length,
      0,
      "Durable operations test target must be a fresh, empty disposable database.",
    );

    const ScopedRouterCommand = connection.model("RouterCommand", RouterCommand.schema);
    await ScopedRouterCommand.createCollection();
    databaseCreated = true;
    await ScopedRouterCommand.createIndexes();

    const indexes = await ScopedRouterCommand.collection.indexes();
    assert.ok(
      indexes.some((index) => index.name === "unique_active_router_command_source" && index.unique === true),
      "Partial unique active source index must exist.",
    );
    assert.ok(
      indexes.some((index) => index.key?.status === 1 && index.key?.leaseExpiresAt === 1),
      "status+leaseExpiresAt index must exist.",
    );

    let currentMs = new Date("2026-12-23T18:00:00.000Z").getTime();
    const now = () => new Date(currentMs);
    const repo = createMongoDurableCommandRepository({
      commandModel: ScopedRouterCommand,
      now,
    });

    const routerId = new mongoose.Types.ObjectId();
    const otherRouterId = new mongoose.Types.ObjectId();
    const siteId = "mongo-test-site";
    const expiresAt = new Date(currentMs + 60_000);
    const purgeAt = new Date(currentMs + 86_400_000);

    // 1. Unique commandId conflict
    const first = await repo.createIntent({
      commandId: "mongo-op-1",
      siteId,
      operation: "createHotspotUser",
      encryptedPayload: makeEncryptedPayload({
        siteId,
        routerId,
        commandId: "mongo-op-1",
        operation: "createHotspotUser",
        payload: { username: "xl_mongo_1" },
      }),
      routerId,
      routerIdentity: "id-1",
      gatewayId: "gw-1",
      sourceType: "transaction",
      sourceId: "tx-mongo-1",
      expiresAt,
      purgeAt,
    });
    assert.equal(first.created, true);

    const duplicateId = await repo.createIntent({
      commandId: "mongo-op-1",
      siteId,
      operation: "createHotspotUser",
      encryptedPayload: makeEncryptedPayload({
        siteId,
        routerId,
        commandId: "mongo-op-1",
        operation: "createHotspotUser",
        payload: { username: "xl_mongo_1" },
      }),
      routerId,
      sourceType: "transaction",
      sourceId: "tx-mongo-1",
      expiresAt,
      purgeAt,
    });
    assert.equal(duplicateId.created, false);
    assert.equal(duplicateId.conflict, "command_id");

    // 2. Partial unique index conflict for same active (routerId, sourceType, sourceId, operation)
    const activeConflict = await repo.createIntent({
      commandId: "mongo-op-2",
      siteId,
      operation: "createHotspotUser",
      encryptedPayload: makeEncryptedPayload({
        siteId,
        routerId,
        commandId: "mongo-op-2",
        operation: "createHotspotUser",
        payload: { username: "xl_mongo_1" },
      }),
      routerId,
      sourceType: "transaction",
      sourceId: "tx-mongo-1",
      expiresAt,
      purgeAt,
    });
    assert.equal(activeConflict.created, false);
    assert.equal(activeConflict.conflict, "active_source");

    // 3. Legacy remote inserts with null routerId/sourceType/sourceId must coexist
    const legacyA = await repo.createIntent({
      commandId: "mongo-legacy-a",
      siteId: "legacy-site",
      transport: "remote",
      operation: "findHotspotUser",
      encryptedPayload: makeEncryptedPayload({
        siteId: "legacy-site",
        routerId: null,
        commandId: "mongo-legacy-a",
        operation: "findHotspotUser",
        payload: { username: "legacy_a" },
      }),
      routerId: null,
      sourceType: null,
      sourceId: null,
      expiresAt,
      purgeAt,
    });
    const legacyB = await repo.createIntent({
      commandId: "mongo-legacy-b",
      siteId: "legacy-site",
      transport: "remote",
      operation: "findHotspotUser",
      encryptedPayload: makeEncryptedPayload({
        siteId: "legacy-site",
        routerId: null,
        commandId: "mongo-legacy-b",
        operation: "findHotspotUser",
        payload: { username: "legacy_b" },
      }),
      routerId: null,
      sourceType: null,
      sourceId: null,
      expiresAt,
      purgeAt,
    });
    assert.equal(legacyA.created, true);
    assert.equal(legacyB.created, true);

    // 4. Atomic claim sets leaseExpiresAt; second claim returns null
    const claimed = await repo.claim("mongo-op-1", {
      routerId,
      siteId,
      nowDate: now(),
      leaseDurationMs: 20_000,
    });
    assert.ok(claimed);
    assert.equal(claimed.status, "running");
    assert.equal(claimed.attempts, 1);
    assert.equal(new Date(claimed.leaseExpiresAt).getTime(), currentMs + 20_000);

    const secondClaim = await repo.claim("mongo-op-1", {
      routerId,
      siteId,
      nowDate: now(),
      leaseDurationMs: 20_000,
    });
    assert.equal(secondClaim, null);

    // 5. Wrong-router complete() rejected
    const wrongRouterComplete = await repo.complete("mongo-op-1", {
      routerId: otherRouterId,
      siteId,
      status: "succeeded",
      nowDate: now(),
    });
    assert.equal(wrongRouterComplete.ok, false);
    assert.equal(wrongRouterComplete.reason, "router_mismatch");

    // 6. Sweep expired running lease -> uncertain + lease_expired + reconciliation pending
    currentMs += 25_000;
    const sweep = await repo.sweepExpiredLeases({ routerId, siteId, nowDate: now() });
    assert.equal(sweep.swept, 1);
    assert.deepEqual(sweep.commandIds, ["mongo-op-1"]);

    const afterSweep = await repo.get("mongo-op-1");
    assert.equal(afterSweep.status, "uncertain");
    assert.equal(afterSweep.uncertain, true);
    assert.equal(afterSweep.errorCode, "lease_expired");
    assert.equal(afterSweep.reconciliationStatus, "pending");
    assert.equal(afterSweep.leaseExpiresAt, null);

    // 7. Late complete() rejected after sweep
    const lateComplete = await repo.complete("mongo-op-1", {
      routerId,
      siteId,
      status: "succeeded",
      nowDate: now(),
    });
    assert.equal(lateComplete.ok, false);
    assert.equal(lateComplete.reason, "invalid_state");

    // 8. Wrong-router recordReconciliation() rejected; valid router succeeds
    const wrongRecon = await repo.recordReconciliation("mongo-op-1", {
      routerId: otherRouterId,
      siteId,
      status: "succeeded",
      uncertain: false,
      reconciliationStatus: "found_succeeded",
      nowDate: now(),
    });
    assert.equal(wrongRecon.ok, false);
    assert.equal(wrongRecon.reason, "router_mismatch");

    const okRecon = await repo.recordReconciliation("mongo-op-1", {
      routerId,
      siteId,
      status: "succeeded",
      uncertain: false,
      reconciliationStatus: "found_succeeded",
      reconciledByOperationId: "mongo-probe-1",
      nowDate: now(),
    });
    assert.equal(okRecon.ok, true);
    assert.equal(okRecon.record.status, "succeeded");
    assert.equal(okRecon.record.reconciliationStatus, "found_succeeded");

    validationSucceeded = true;
  } finally {
    if (validationSucceeded && databaseCreated) {
      await connection.dropDatabase();
    } else if (databaseCreated) {
      console.error("Disposable durable operations test database retained for inspection.", {
        databaseName,
      });
    }
    await connection.close();
  }
});
