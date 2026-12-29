import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createDurableOperationCoordinator,
  createLeaseRecoveryWorker,
  createMemoryDurableCommandRepository,
} from "../durableRouterOperations.js";
import {
  createGatewayManagementProxy,
  createSimulatedGatewayProxyConnector,
} from "../gatewayManagementProxy.js";
import { RouterCommand } from "../models/RouterCommand.js";

const ROUTER_ID = "607f1f77bcf86cd799439012";
const OTHER_ROUTER_ID = "607f1f77bcf86cd799439099";
const ROUTER_IDENTITY = "11111111-2222-4333-8444-555555555555";
const TUNNEL_ADDRESS = "10.89.0.10";
const GATEWAY_ID = "gw-vps-c7-01";
const SITE_ID = "site-c7-test-01";
const PAYLOAD_SECRET = "c7-dedicated-proxy-payload-secret-32chars-min";

function createDeterministicClock(startIso = "2026-12-23T18:00:00.000Z") {
  let currentMs = new Date(startIso).getTime();
  return {
    now: () => new Date(currentMs),
    advanceMs(ms) {
      currentMs += ms;
      return new Date(currentMs);
    },
  };
}

function createC7Harness({ leaseDurationMs = 30_000, commandTtlMs = 60_000 } = {}) {
  const clock = createDeterministicClock();
  const repository = createMemoryDurableCommandRepository({ now: clock.now });
  const { connector, controls } = createSimulatedGatewayProxyConnector({
    identity: "XLINK-C7-HEX",
    managementAddress: TUNNEL_ADDRESS,
    boardName: "RB760iGS",
    routerOsVersion: "7.25.2",
    initialScenario: "success",
    now: clock.now,
  });
  const proxy = createGatewayManagementProxy({
    connector,
    routerId: ROUTER_ID,
    routerIdentity: ROUTER_IDENTITY,
    tunnelAddress: TUNNEL_ADDRESS,
    gatewayId: GATEWAY_ID,
    timeoutMs: 10_000,
    now: clock.now,
  });
  let seq = 0;
  const coordinator = createDurableOperationCoordinator({
    repository,
    proxy,
    payloadSecret: PAYLOAD_SECRET,
    siteId: SITE_ID,
    gatewayId: GATEWAY_ID,
    commandTtlMs,
    leaseDurationMs,
    now: clock.now,
    generateCommandId: () => `c7-op-${++seq}`,
  });
  return { clock, repository, controls, proxy, coordinator };
}

test("C7 schema: RouterCommand defines leaseExpiresAt and status+leaseExpiresAt index", () => {
  const leasePath = RouterCommand.schema.path("leaseExpiresAt");
  assert.ok(leasePath, "RouterCommand schema must define leaseExpiresAt.");
  assert.equal(leasePath.instance, "Date");
  assert.equal(leasePath.options.default, null);

  const indexes = RouterCommand.schema.indexes();
  assert.ok(
    indexes.some(([fields]) => fields.status === 1 && fields.leaseExpiresAt === 1),
    "RouterCommand schema must register { status: 1, leaseExpiresAt: 1 } index.",
  );
});

test("C7 lease sweep: keeps active running commands within lease and sweeps only expired ones", async () => {
  const h = createC7Harness({ leaseDurationMs: 30_000 });

  const enqueued = await h.coordinator.enqueueIntent({
    commandId: "c7-active-1",
    operation: "createHotspotUser",
    payload: { username: "xl_lease_active", password: "pw-secret-1", profile: "default" },
    sourceType: "transaction",
    sourceId: "tx-lease-1",
  });
  assert.equal(enqueued.created, true);

  const claimed = await h.repository.claim("c7-active-1", {
    routerId: ROUTER_ID,
    siteId: SITE_ID,
    nowDate: h.clock.now(),
    leaseDurationMs: 30_000,
  });
  assert.equal(claimed.status, "running");
  assert.equal(claimed.leaseExpiresAt.getTime(), h.clock.now().getTime() + 30_000);

  // Advance to 1ms before lease expiry — must NOT be swept.
  h.clock.advanceMs(29_999);
  const earlySweep = await h.coordinator.sweepExpiredLeases();
  assert.equal(earlySweep.swept, 0);
  assert.deepEqual(earlySweep.commandIds, []);
  const stillRunning = await h.repository.get("c7-active-1");
  assert.equal(stillRunning.status, "running");
  assert.equal(stillRunning.uncertain, false);

  // Advance 1ms to exact expiry — MUST be swept to uncertain.
  h.clock.advanceMs(1);
  const expiredSweep = await h.coordinator.sweepExpiredLeases();
  assert.equal(expiredSweep.swept, 1);
  assert.deepEqual(expiredSweep.commandIds, ["c7-active-1"]);

  const swept = await h.repository.get("c7-active-1");
  assert.equal(swept.status, "uncertain");
  assert.equal(swept.uncertain, true);
  assert.equal(swept.errorCode, "lease_expired");
  assert.equal(swept.reconciliationStatus, "pending");
  assert.equal(swept.leaseExpiresAt, null);
  assert.ok(swept.completedAt instanceof Date);

  // Summary exposes leaseExpiresAt as null after sweep.
  const summary = await h.coordinator.getOperationSummary("c7-active-1");
  assert.equal(summary.leaseExpiresAt, null);
  assert.equal(summary.errorCode, "lease_expired");
});

test("C7 lease sweep: rejects late complete() after expiry sweep so uncertain state cannot be overwritten", async () => {
  const h = createC7Harness({ leaseDurationMs: 15_000 });

  await h.coordinator.enqueueIntent({
    commandId: "c7-late-complete",
    operation: "createHotspotUser",
    payload: { username: "xl_late_user", password: "pw-secret-2", profile: "default" },
    sourceType: "transaction",
    sourceId: "tx-late-1",
  });
  await h.repository.claim("c7-late-complete", {
    routerId: ROUTER_ID,
    siteId: SITE_ID,
    nowDate: h.clock.now(),
    leaseDurationMs: 15_000,
  });

  h.clock.advanceMs(20_000);
  const sweep = await h.coordinator.sweepExpiredLeases();
  assert.equal(sweep.swept, 1);

  const lateComplete = await h.repository.complete("c7-late-complete", {
    routerId: ROUTER_ID,
    routerIdentity: ROUTER_IDENTITY,
    gatewayId: GATEWAY_ID,
    siteId: SITE_ID,
    status: "succeeded",
    result: { username: "xl_late_user" },
    error: null,
    errorCode: null,
    uncertain: false,
    reconciliationStatus: "not_needed",
    nowDate: h.clock.now(),
  });
  assert.equal(lateComplete.ok, false);
  assert.equal(lateComplete.reason, "invalid_state");
  assert.equal(lateComplete.currentStatus, "uncertain");

  const stored = await h.repository.get("c7-late-complete");
  assert.equal(stored.status, "uncertain");
  assert.equal(stored.uncertain, true);
  assert.equal(stored.errorCode, "lease_expired");
  assert.equal(stored.reconciliationStatus, "pending");
  assert.equal(stored.result, null);
});

test("C7 lease sweep: routerId scoping prevents sweeping commands owned by another router", async () => {
  const h = createC7Harness({ leaseDurationMs: 10_000 });

  await h.coordinator.enqueueIntent({
    commandId: "c7-scoped-r1",
    operation: "findHotspotUser",
    payload: { username: "xl_scoped_user" },
    routerId: ROUTER_ID,
  });
  await h.repository.claim("c7-scoped-r1", {
    routerId: ROUTER_ID,
    siteId: SITE_ID,
    nowDate: h.clock.now(),
    leaseDurationMs: 10_000,
  });

  h.clock.advanceMs(15_000);
  const wrongRouterSweep = await h.coordinator.sweepExpiredLeases({ routerId: OTHER_ROUTER_ID });
  assert.equal(wrongRouterSweep.swept, 0);

  const rightRouterSweep = await h.coordinator.sweepExpiredLeases({ routerId: ROUTER_ID });
  assert.equal(rightRouterSweep.swept, 1);
  assert.deepEqual(rightRouterSweep.commandIds, ["c7-scoped-r1"]);
});

test("C7 lease recovery + reconciliation: swept non-idempotent command blocks blind retry until reconciled", async () => {
  // Case A: user was NOT created on router -> not_found_retryable -> controlled retry succeeds
  const hAbsent = createC7Harness({ leaseDurationMs: 10_000 });
  await hAbsent.coordinator.enqueueIntent({
    commandId: "c7-absent-1",
    operation: "createHotspotUser",
    payload: { username: "xl_absent_user", password: "pw-secret-3", profile: "default" },
    sourceType: "transaction",
    sourceId: "tx-absent-1",
  });
  await hAbsent.repository.claim("c7-absent-1", {
    routerId: ROUTER_ID,
    siteId: SITE_ID,
    nowDate: hAbsent.clock.now(),
    leaseDurationMs: 10_000,
  });
  hAbsent.clock.advanceMs(12_000);
  await hAbsent.coordinator.sweepExpiredLeases();

  const blindRetry = await hAbsent.coordinator.retryOperation("c7-absent-1", {
    commandId: "c7-absent-blind",
  });
  assert.equal(blindRetry.ok, false);
  assert.equal(blindRetry.errorCode, "unsafe_retry_blocked");

  const reconAbsent = await hAbsent.coordinator.reconcileOperation("c7-absent-1");
  assert.equal(reconAbsent.ok, true);
  assert.equal(reconAbsent.outcome, "not_found_retryable");
  assert.equal(reconAbsent.reconciliationStatus, "not_found_retryable");

  const controlledRetry = await hAbsent.coordinator.retryOperation("c7-absent-1", {
    commandId: "c7-absent-retry-2",
  });
  assert.equal(controlledRetry.ok, true);
  assert.equal(controlledRetry.status, "succeeded");
  assert.equal(controlledRetry.summary.retryOfCommandId, "c7-absent-1");

  // Case B: user WAS created on router before crash -> found_succeeded -> retry blocked as already_succeeded
  const hPresent = createC7Harness({ leaseDurationMs: 10_000 });
  await hPresent.proxy.handleRequest({
    operationId: "c7-seed-present-1",
    routerId: ROUTER_ID,
    operation: "createHotspotUser",
    payload: { username: "xl_present_user", password: "pw-secret-4", profile: "default" },
  });
  await hPresent.coordinator.enqueueIntent({
    commandId: "c7-present-1",
    operation: "createHotspotUser",
    payload: { username: "xl_present_user", password: "pw-secret-4", profile: "default" },
    sourceType: "transaction",
    sourceId: "tx-present-1",
  });
  await hPresent.repository.claim("c7-present-1", {
    routerId: ROUTER_ID,
    siteId: SITE_ID,
    nowDate: hPresent.clock.now(),
    leaseDurationMs: 10_000,
  });
  hPresent.clock.advanceMs(12_000);
  await hPresent.coordinator.sweepExpiredLeases();

  const reconPresent = await hPresent.coordinator.reconcileOperation("c7-present-1");
  assert.equal(reconPresent.ok, true);
  assert.equal(reconPresent.outcome, "found_succeeded");
  assert.equal(reconPresent.status, "succeeded");
  assert.equal(reconPresent.uncertain, false);

  const retryAfterFound = await hPresent.coordinator.retryOperation("c7-present-1", {
    commandId: "c7-present-retry-2",
  });
  assert.equal(retryAfterFound.ok, false);
  assert.equal(retryAfterFound.errorCode, "already_succeeded");
});

test("C7 lease recovery worker: runOnce logs sweeps/errors and start/stop tears down cleanly", async () => {
  const h = createC7Harness({ leaseDurationMs: 5_000 });
  const logs = [];
  const logger = {
    warn: (entry) => logs.push({ level: "warn", entry }),
    error: (entry) => logs.push({ level: "error", entry }),
  };

  await h.coordinator.enqueueIntent({
    commandId: "c7-worker-1",
    operation: "createHotspotUser",
    payload: { username: "xl_worker_user", password: "pw-secret-5", profile: "default" },
    sourceType: "transaction",
    sourceId: "tx-worker-1",
  });
  await h.repository.claim("c7-worker-1", {
    routerId: ROUTER_ID,
    siteId: SITE_ID,
    nowDate: h.clock.now(),
    leaseDurationMs: 5_000,
  });

  const worker = createLeaseRecoveryWorker({
    coordinator: h.coordinator,
    intervalMs: 10,
    logger,
  });

  // Not expired yet -> no warning logged.
  const first = await worker.runOnce();
  assert.equal(first.swept, 0);
  assert.equal(logs.length, 0);

  // Expire and verify start() triggers periodic sweep and stop() halts it.
  h.clock.advanceMs(6_000);
  worker.start();
  await new Promise((resolve) => setTimeout(resolve, 40));
  worker.stop();

  const swept = await h.repository.get("c7-worker-1");
  assert.equal(swept.status, "uncertain");
  assert.equal(swept.errorCode, "lease_expired");
  assert.ok(logs.some((log) => log.level === "warn" && log.entry.event === "durable_operations.leases_swept"));

  // Error path never throws out of runOnce.
  const failingWorker = createLeaseRecoveryWorker({
    coordinator: {
      async sweepExpiredLeases() {
        throw new Error("Simulated transient database outage");
      },
    },
    logger,
  });
  const errResult = await failingWorker.runOnce();
  assert.deepEqual(errResult, { swept: 0, commandIds: [] });
  assert.ok(logs.some((log) => log.level === "error" && log.entry.event === "durable_operations.lease_sweep_failed"));
});
