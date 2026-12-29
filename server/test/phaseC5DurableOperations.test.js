import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import express from "express";
import request from "supertest";
import {
  createDurableOperationCoordinator,
  createMemoryDurableCommandRepository,
  decryptOperationPayload,
  encryptOperationPayload,
  sanitizeOperationSummary,
} from "../durableRouterOperations.js";
import {
  createGatewayManagementProxy,
  createGatewayProxyRouterConnector,
  createSimulatedGatewayProxyConnector,
} from "../gatewayManagementProxy.js";
import { createMikroTikService } from "../mikrotikService.js";
import { RouterCommand } from "../models/RouterCommand.js";
import { Transaction } from "../models/Transaction.js";
import { createPaymentRouter } from "../payments.js";
import {
  createMemoryRouterCommandRepository,
  createRemoteMikroTikService,
} from "../remoteRouter.js";
import { createSingleRouterManager } from "../routerManagement.js";
import { createSimulatedRouterConnector } from "../simulatedRouterConnector.js";

const ROUTER_ID = "607f1f77bcf86cd799439012";
const OTHER_ROUTER_ID = "607f1f77bcf86cd799439099";
const PACKAGE_ID = "607f1f77bcf86cd799439013";
const CUSTOMER_ID = "507f1f77bcf86cd799439011";
const TX_ID = "607f1f77bcf86cd799439051";
const ACCOUNT_ID = "707f1f77bcf86cd799439061";
const ROUTER_IDENTITY = "11111111-2222-4333-8444-555555555555";
const TUNNEL_ADDRESS = "10.89.0.10";
const GATEWAY_ID = "gw-vps-c5-01";
const SITE_ID = "site-c5-test-01";
const PAYLOAD_SECRET = "c5-dedicated-proxy-payload-secret-32chars-min";
const CONNECTOR_SECRET = "c5-legacy-remote-connector-secret-32chars-min";
const PAYSTACK_SECRET = "c5-test-paystack-secret-key";
const ENCRYPTION_KEY = "c5-test-credential-encryption-key-32";

function createDeterministicClock(startIso = "2026-12-23T14:00:00.000Z") {
  let currentMs = new Date(startIso).getTime();
  return {
    now: () => new Date(currentMs),
    advanceMs(ms) {
      currentMs += ms;
      return new Date(currentMs);
    },
  };
}

function createSignedWebhookBody(reference) {
  const body = JSON.stringify({ event: "charge.success", data: { reference } });
  const signature = createHmac("sha512", PAYSTACK_SECRET).update(body).digest("hex");
  return { body, signature };
}

function createC5Harness({
  initialScenario = "success",
  timeoutMs = 50,
  commandTtlMs = 30_000,
  connectorWrapper = null,
} = {}) {
  const clock = createDeterministicClock();
  const repository = createMemoryDurableCommandRepository({ now: clock.now });
  const hotspotAccounts = new Map();
  const transactionLastCommandIds = new Map();
  const loggerEntries = [];
  let seq = 0;

  const { connector: baseConnector, controls } = createSimulatedGatewayProxyConnector({
    identity: "XLINK-C5-HEX",
    managementAddress: TUNNEL_ADDRESS,
    boardName: "RB760iGS",
    routerOsVersion: "7.25.2",
    initialScenario,
    now: clock.now,
  });

  const activeConnector = connectorWrapper
    ? connectorWrapper(baseConnector, controls)
    : baseConnector;

  const logger = {
    info: (entry) => loggerEntries.push(entry),
    warn: (entry) => loggerEntries.push(entry),
  };

  function makeProxy() {
    return createGatewayManagementProxy({
      connector: activeConnector,
      routerId: ROUTER_ID,
      routerIdentity: ROUTER_IDENTITY,
      tunnelAddress: TUNNEL_ADDRESS,
      gatewayId: GATEWAY_ID,
      timeoutMs,
      now: clock.now,
      logger,
    });
  }

  let proxy = makeProxy();
  const hotspotAccountRepository = {
    async findById(id) {
      return hotspotAccounts.get(String(id)) ?? null;
    },
    async findByTransactionId(transactionId) {
      for (const account of hotspotAccounts.values()) {
        if (String(account.transactionId) === String(transactionId)) return account;
      }
      return null;
    },
  };
  const transactionRepository = {
    async setLastCommandId(txId, commandId) {
      transactionLastCommandIds.set(String(txId), commandId);
    },
  };

  function makeCoordinator(proxyInstance = proxy) {
    return createDurableOperationCoordinator({
      repository,
      proxy: proxyInstance,
      hotspotAccountRepository,
      transactionRepository,
      payloadSecret: PAYLOAD_SECRET,
      siteId: SITE_ID,
      gatewayId: GATEWAY_ID,
      commandTtlMs,
      now: clock.now,
      generateCommandId: () => `c5-op-${++seq}`,
    });
  }

  let coordinator = makeCoordinator(proxy);

  return {
    clock,
    repository,
    controls,
    hotspotAccounts,
    transactionLastCommandIds,
    loggerEntries,
    getProxy: () => proxy,
    getCoordinator: () => coordinator,
    restartCoordinatorAndProxy() {
      // Simulate process restart with empty in-memory proxy caches while preserving durable repo
      proxy = makeProxy();
      coordinator = makeCoordinator(proxy);
      return { proxy, coordinator };
    },
  };
}

test("C5 lifecycle: intent persisted before execution, atomic claim, completion, and admin-visible summary", async () => {
  const h = createC5Harness();
  const seenStatusDuringExec = [];

  const wrappedHarness = createC5Harness({
    connectorWrapper: (base) => ({
      ...base,
      async execute(req) {
        const persisted = await wrappedHarness.repository.get(req.operationId);
        seenStatusDuringExec.push(persisted?.status);
        return base.execute(req);
      },
    }),
  });

  // Step 1-2: Explicit intent persistence before execution
  const queued = await wrappedHarness.getCoordinator().enqueueIntent({
    commandId: "c5-life-001",
    operation: "createHotspotUser",
    payload: {
      username: "LIFEUSER1",
      password: "super-secret-hotspot-password",
      profile: "xlink-daily",
      limitUptime: "24h",
    },
    sourceType: "transaction",
    sourceId: TX_ID,
  });
  assert.equal(queued.created, true);
  assert.equal(queued.status, "queued");
  assert.equal(wrappedHarness.transactionLastCommandIds.get(TX_ID), "c5-life-001");

  const storedQueued = await wrappedHarness.repository.get("c5-life-001");
  assert.equal(storedQueued.status, "queued");
  assert.equal(storedQueued.attempts, 0);
  assert.equal(storedQueued.encryptedPayload.iv.length > 0, true);
  assert.ok(!JSON.stringify(storedQueued).includes("super-secret-hotspot-password"));

  // Step 3-5: Atomic claim -> simulated execution -> result persistence
  const executed = await wrappedHarness.getCoordinator().executePending("c5-life-001");
  assert.equal(executed.ok, true);
  assert.equal(executed.status, "succeeded");
  assert.deepEqual(seenStatusDuringExec, ["running"]);
  assert.equal(wrappedHarness.controls.getUser("LIFEUSER1").profile, "xlink-daily");

  // Step 9: Admin-visible redacted summary omits encryptedPayload and passwords
  const summary = await wrappedHarness.getCoordinator().getOperationSummary("c5-life-001");
  assert.equal(summary.commandId, "c5-life-001");
  assert.equal(summary.status, "succeeded");
  assert.equal(summary.attempts, 1);
  assert.equal(summary.uncertain, false);
  assert.equal(summary.reconciliationStatus, "not_needed");
  assert.equal("encryptedPayload" in summary, false);
  assert.ok(!JSON.stringify(summary).includes("super-secret-hotspot-password"));

  // Ensure unused harness stays clean
  assert.equal((await h.getCoordinator().listOperations()).length, 0);
});

test("C5 idempotency: duplicate operationId returns existing persisted result across restarts without re-executing", async () => {
  const h = createC5Harness();
  const first = await h.getCoordinator().submitOperation({
    commandId: "c5-dup-stable-1",
    operation: "createHotspotUser",
    payload: { username: "DUPUSER1", password: "pw-dup-001", profile: "default" },
    sourceType: "transaction",
    sourceId: TX_ID,
  });
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);
  assert.equal(h.controls.getExecuteCount(), 1);

  // Same coordinator duplicate
  const dupSame = await h.getCoordinator().submitOperation({
    commandId: "c5-dup-stable-1",
    operation: "createHotspotUser",
    payload: { username: "DUPUSER1", password: "pw-dup-001", profile: "default" },
    sourceType: "transaction",
    sourceId: TX_ID,
  });
  assert.equal(dupSame.ok, true);
  assert.equal(dupSame.duplicate, true);
  assert.equal(dupSame.status, "succeeded");
  assert.equal(dupSame.operationId, "c5-dup-stable-1");
  assert.equal(h.controls.getExecuteCount(), 1);

  // Simulate full process restart -> proxy in-memory cache is wiped, durable repo remains
  const restarted = h.restartCoordinatorAndProxy();
  assert.equal(restarted.proxy.getOperationLog().length, 0);

  const dupAfterRestart = await restarted.coordinator.submitOperation({
    commandId: "c5-dup-stable-1",
    operation: "createHotspotUser",
    payload: { username: "DUPUSER1", password: "pw-dup-001", profile: "default" },
    sourceType: "transaction",
    sourceId: TX_ID,
  });
  assert.equal(dupAfterRestart.ok, true);
  assert.equal(dupAfterRestart.duplicate, true);
  assert.equal(dupAfterRestart.status, "succeeded");
  assert.equal(h.controls.getExecuteCount(), 1);
});

test("C5 concurrency: concurrent claims with same commandId or active source execute only once", async () => {
  const h = createC5Harness({
    connectorWrapper: (base) => ({
      ...base,
      async execute(req) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return base.execute(req);
      },
    }),
  });

  // 1. Concurrent submissions with the exact same commandId
  const sameIdResults = await Promise.all([
    h.getCoordinator().submitOperation({
      commandId: "c5-race-same-id",
      operation: "createHotspotUser",
      payload: { username: "RACEUSER1", password: "pw-race-1", profile: "default" },
      sourceType: "transaction",
      sourceId: "607f1f77bcf86cd799439101",
    }),
    h.getCoordinator().submitOperation({
      commandId: "c5-race-same-id",
      operation: "createHotspotUser",
      payload: { username: "RACEUSER1", password: "pw-race-1", profile: "default" },
      sourceType: "transaction",
      sourceId: "607f1f77bcf86cd799439101",
    }),
    h.getCoordinator().submitOperation({
      commandId: "c5-race-same-id",
      operation: "createHotspotUser",
      payload: { username: "RACEUSER1", password: "pw-race-1", profile: "default" },
      sourceType: "transaction",
      sourceId: "607f1f77bcf86cd799439101",
    }),
  ]);
  assert.equal(h.controls.getExecuteCount(), 1);
  assert.equal(sameIdResults.filter((r) => !r.duplicate && r.ok).length, 1);
  assert.equal(sameIdResults.filter((r) => r.duplicate).length, 2);

  // 2. Concurrent submissions with different commandIds targeting the same (routerId, sourceType, sourceId, operation)
  const sameSourceResults = await Promise.all([
    h.getCoordinator().submitOperation({
      commandId: "c5-race-src-a",
      operation: "activateHotspotUser",
      payload: { username: "RACEUSER2", password: "pw-race-2", profile: "default" },
      sourceType: "transaction",
      sourceId: "607f1f77bcf86cd799439102",
    }),
    h.getCoordinator().submitOperation({
      commandId: "c5-race-src-b",
      operation: "activateHotspotUser",
      payload: { username: "RACEUSER2", password: "pw-race-2", profile: "default" },
      sourceType: "transaction",
      sourceId: "607f1f77bcf86cd799439102",
    }),
  ]);
  assert.equal(h.controls.getExecuteCount(), 2);
  assert.equal(sameSourceResults.filter((r) => r.ok && !r.duplicate).length, 1);
  assert.equal(
    sameSourceResults.filter((r) => r.duplicate && r.errorCode === "operation_in_progress").length,
    1,
  );
});

test("C5 failures: confirmed router failures remain distinct from uncertain timeouts", async () => {
  const h = createC5Harness({ initialScenario: "authentication_failed", timeoutMs: 35 });

  const authFail = await h.getCoordinator().submitOperation({
    commandId: "c5-fail-auth",
    operation: "createHotspotUser",
    payload: { username: "FAILAUTH1", password: "pw-fail-auth", profile: "default" },
    sourceType: "transaction",
    sourceId: "607f1f77bcf86cd799439201",
  });
  assert.equal(authFail.ok, false);
  assert.equal(authFail.status, "failed");
  assert.equal(authFail.errorCode, "authentication_failed");
  assert.equal(authFail.uncertain, false);
  assert.equal(authFail.reconciliationStatus, "not_needed");

  // Confirmed failure CAN be retried after recovery with explicit lineage
  h.controls.setScenario("success");
  const recovered = await h.getCoordinator().retryOperation("c5-fail-auth", {
    commandId: "c5-fail-auth-retry",
  });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.status, "succeeded");
  assert.equal(recovered.summary.retryOfCommandId, "c5-fail-auth");

  // Already-succeeded command cannot be retried again
  const blockedAgain = await h.getCoordinator().retryOperation("c5-fail-auth-retry", {
    commandId: "c5-fail-auth-retry-2",
  });
  assert.equal(blockedAgain.ok, false);
  assert.equal(blockedAgain.errorCode, "already_succeeded");

  // Timeout creates uncertain state (distinct from confirmed failure) and blocks blind retry
  h.controls.setScenario("timeout");
  const timedOut = await h.getCoordinator().submitOperation({
    commandId: "c5-timeout-1",
    operation: "createHotspotUser",
    payload: { username: "TIMEOUTUSER1", password: "pw-timeout-1", profile: "default" },
    sourceType: "transaction",
    sourceId: "607f1f77bcf86cd799439202",
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.status, "uncertain");
  assert.equal(timedOut.uncertain, true);
  assert.equal(timedOut.errorCode, "timeout");
  assert.equal(timedOut.reconciliationStatus, "pending");

  h.controls.setScenario("success");
  const blindRetry = await h.getCoordinator().retryOperation("c5-timeout-1", {
    commandId: "c5-timeout-blind-retry",
  });
  assert.equal(blindRetry.ok, false);
  assert.equal(blindRetry.errorCode, "unsafe_retry_blocked");
});

test("C5 reconciliation: user already exists reconciles as succeeded without creating duplicate", async () => {
  let applyBeforeTimeout = true;
  const h = createC5Harness({
    timeoutMs: 35,
    connectorWrapper: (base) => ({
      ...base,
      async execute(req) {
        if (req.operation === "createHotspotUser" && applyBeforeTimeout) {
          applyBeforeTimeout = false;
          // Apply user on simulated router, then hang until proxy times out
          await base.execute(req);
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, 5000);
            req.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                const err = new Error("aborted");
                err.name = "AbortError";
                reject(err);
              },
              { once: true },
            );
          });
        }
        return base.execute(req);
      },
    }),
  });

  const timedOut = await h.getCoordinator().submitOperation({
    commandId: "c5-reconcile-hit-1",
    operation: "createHotspotUser",
    payload: { username: "RECUSER1", password: "pw-rec-1", profile: "xlink-daily" },
    sourceType: "transaction",
    sourceId: "607f1f77bcf86cd799439301",
  });
  assert.equal(timedOut.status, "uncertain");
  assert.equal(timedOut.uncertain, true);
  assert.ok(h.controls.getUser("RECUSER1")); // Side effect actually happened on router!

  const callsBeforeReconcile = h.controls.getExecuteCount();
  const reconciled = await h.getCoordinator().reconcileOperation("c5-reconcile-hit-1");
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.outcome, "found_succeeded");
  assert.equal(reconciled.status, "succeeded");
  assert.equal(reconciled.uncertain, false);
  assert.equal(reconciled.reconciliationStatus, "found_succeeded");
  assert.ok(reconciled.summary.reconciledAt);
  assert.ok(reconciled.summary.reconciledByOperationId);
  assert.equal(h.controls.getExecuteCount(), callsBeforeReconcile + 1); // Only findHotspotUser ran

  // Attempt to retry reconciled command must be refused
  const retryAfterFound = await h.getCoordinator().retryOperation("c5-reconcile-hit-1", {
    commandId: "c5-reconcile-hit-retry",
  });
  assert.equal(retryAfterFound.ok, false);
  assert.equal(retryAfterFound.errorCode, "already_succeeded");
});

test("C5 reconciliation: absent user permits controlled retry; failed probe retains uncertain state", async () => {
  const h = createC5Harness({ initialScenario: "timeout", timeoutMs: 35 });

  // 1. Non-idempotent op times out without creating user
  const first = await h.getCoordinator().submitOperation({
    commandId: "c5-reconcile-miss-1",
    operation: "createHotspotUser",
    payload: { username: "RECMISS1", password: "pw-miss-1", profile: "xlink-daily" },
    sourceType: "transaction",
    sourceId: "607f1f77bcf86cd799439302",
  });
  assert.equal(first.status, "uncertain");
  assert.equal(h.controls.getUser("RECMISS1"), null);

  // 2. Reconciliation probe fails/times out -> MUST retain uncertain state
  const failedProbe = await h.getCoordinator().reconcileOperation("c5-reconcile-miss-1");
  assert.equal(failedProbe.ok, false);
  assert.equal(failedProbe.outcome, "reconciliation_failed");
  assert.equal(failedProbe.status, "uncertain");
  assert.equal(failedProbe.uncertain, true);
  assert.equal(failedProbe.reconciliationStatus, "failed");

  const stillBlocked = await h.getCoordinator().retryOperation("c5-reconcile-miss-1", {
    commandId: "c5-reconcile-miss-blocked",
  });
  assert.equal(stillBlocked.ok, false);
  assert.equal(stillBlocked.errorCode, "unsafe_retry_blocked");

  // 3. Router recovers -> reconciliation confirms user absent -> controlled retry succeeds once
  h.controls.setScenario("success");
  const missProbe = await h.getCoordinator().reconcileOperation("c5-reconcile-miss-1");
  assert.equal(missProbe.ok, true);
  assert.equal(missProbe.outcome, "not_found_retryable");
  assert.equal(missProbe.status, "uncertain"); // Original record stays honest
  assert.equal(missProbe.reconciliationStatus, "not_found_retryable");

  const controlledRetry = await h.getCoordinator().retryOperation("c5-reconcile-miss-1", {
    commandId: "c5-reconcile-miss-retry",
  });
  assert.equal(controlledRetry.ok, true);
  assert.equal(controlledRetry.status, "succeeded");
  assert.equal(controlledRetry.summary.retryOfCommandId, "c5-reconcile-miss-1");
  assert.ok(h.controls.getUser("RECMISS1"));
});

test("C5 idempotent retry policy: idempotent operations retry cleanly after timeout", async () => {
  const h = createC5Harness({ initialScenario: "timeout", timeoutMs: 35 });

  const timedOutRead = await h.getCoordinator().submitOperation({
    commandId: "c5-idem-1",
    operation: "getRouterStatus",
    payload: {},
    sourceType: "monitor",
    sourceId: "health-check-1",
  });
  assert.equal(timedOutRead.status, "uncertain");

  h.controls.setScenario("success");
  const retryRead = await h.getCoordinator().retryOperation("c5-idem-1", {
    commandId: "c5-idem-2",
  });
  assert.equal(retryRead.ok, true);
  assert.equal(retryRead.status, "succeeded");
  assert.equal(retryRead.summary.retryOfCommandId, "c5-idem-1");
  assert.equal(retryRead.data.identity, "XLINK-C5-HEX");
});

test("C5 isolation: wrong router cannot execute, complete, or reconcile another router's command", async () => {
  const h = createC5Harness();

  await h.getCoordinator().enqueueIntent({
    commandId: "c5-iso-cmd-1",
    operation: "getRouterStatus",
    payload: {},
    sourceType: "monitor",
    sourceId: "mon-1",
  });

  // Wrong routerId cannot execute or claim
  const wrongExec = await h.getCoordinator().executePending("c5-iso-cmd-1", {
    routerId: OTHER_ROUTER_ID,
  });
  assert.equal(wrongExec.ok, false);
  assert.equal(wrongExec.errorCode, "router_mismatch");
  assert.equal((await h.repository.get("c5-iso-cmd-1")).status, "queued");

  // Direct repository claim/complete with wrong routerId also rejected
  const wrongClaim = await h.repository.claim("c5-iso-cmd-1", { routerId: OTHER_ROUTER_ID, siteId: SITE_ID });
  assert.equal(wrongClaim, null);

  const realClaim = await h.repository.claim("c5-iso-cmd-1", { routerId: ROUTER_ID, siteId: SITE_ID });
  assert.ok(realClaim);
  const wrongComplete = await h.repository.complete("c5-iso-cmd-1", {
    routerId: OTHER_ROUTER_ID,
    siteId: SITE_ID,
    status: "succeeded",
    result: { connected: true },
  });
  assert.equal(wrongComplete.ok, false);
  assert.equal(wrongComplete.reason, "router_mismatch");
  assert.equal((await h.repository.get("c5-iso-cmd-1")).status, "running");

  // Spoofed proxy response with mismatched routerId MUST NOT mark command succeeded
  const spoofRepo = createMemoryDurableCommandRepository({ now: h.clock.now });
  const spoofCoordinator = createDurableOperationCoordinator({
    repository: spoofRepo,
    proxy: {
      getBoundRouterId: () => ROUTER_ID,
      async handleRequest() {
        return {
          ok: true,
          operationId: "c5-spoof-1",
          routerId: OTHER_ROUTER_ID,
          status: "succeeded",
          data: { connected: true },
        };
      },
    },
    payloadSecret: PAYLOAD_SECRET,
    siteId: SITE_ID,
    now: h.clock.now,
  });
  const spoofResult = await spoofCoordinator.submitOperation({
    commandId: "c5-spoof-1",
    operation: "getRouterStatus",
    payload: {},
  });
  assert.equal(spoofResult.ok, false);
  assert.equal(spoofResult.status, "uncertain");
  assert.equal(spoofResult.errorCode, "router_mismatch");

  // Wrong routerId cannot reconcile an uncertain command
  const wrongReconcile = await spoofCoordinator.reconcileOperation("c5-spoof-1", {
    routerId: OTHER_ROUTER_ID,
    username: "ANYUSER",
  });
  assert.equal(wrongReconcile.ok, false);
  assert.equal(wrongReconcile.errorCode, "router_mismatch");
});

test("C5 lifecycle safety: stale retry cannot reactivate expired or revoked hotspot accounts", async () => {
  const h = createC5Harness({ initialScenario: "router_unavailable" });

  // Expired account bound by hotspot-account sourceId
  h.hotspotAccounts.set(ACCOUNT_ID, {
    _id: ACCOUNT_ID,
    routerId: ROUTER_ID,
    transactionId: TX_ID,
    accessStatus: "active",
  });
  const failedAct = await h.getCoordinator().submitOperation({
    commandId: "c5-exp-act-1",
    operation: "activateHotspotUser",
    payload: { username: "EXPUSER1", password: "pw-exp-1", profile: "default" },
    sourceType: "hotspot-account",
    sourceId: ACCOUNT_ID,
  });
  assert.equal(failedAct.status, "failed");

  // Account expires before retry arrives
  h.controls.setScenario("success");
  h.hotspotAccounts.set(ACCOUNT_ID, {
    _id: ACCOUNT_ID,
    routerId: ROUTER_ID,
    transactionId: TX_ID,
    accessStatus: "expired",
  });
  const expiredRetry = await h.getCoordinator().retryOperation("c5-exp-act-1", {
    commandId: "c5-exp-act-retry",
  });
  assert.equal(expiredRetry.ok, false);
  assert.equal(expiredRetry.errorCode, "account_terminal_state");
  assert.equal(h.controls.getUser("EXPUSER1"), null);

  // Revoked account bound by transaction sourceId
  h.hotspotAccounts.set(ACCOUNT_ID, {
    _id: ACCOUNT_ID,
    routerId: ROUTER_ID,
    transactionId: TX_ID,
    accessStatus: "revoked",
  });
  const revokedAttempt = await h.getCoordinator().submitOperation({
    commandId: "c5-rev-act-1",
    operation: "activateHotspotUser",
    payload: { username: "REVUSER1", password: "pw-rev-1", profile: "default" },
    sourceType: "transaction",
    sourceId: TX_ID,
  });
  assert.equal(revokedAttempt.ok, false);
  assert.equal(revokedAttempt.errorCode, "account_terminal_state");
  assert.equal(h.controls.getUser("REVUSER1"), null);
});

test("C5 webhook idempotency: repeated Paystack webhooks create only one account and one router user", async () => {
  const clock = createDeterministicClock();
  const commandRepo = createMemoryDurableCommandRepository({ now: clock.now });
  const { connector: simConn, controls } = createSimulatedGatewayProxyConnector({
    identity: "XLINK-C5-PAY",
    managementAddress: TUNNEL_ADDRESS,
    initialScenario: "success",
    now: clock.now,
  });
  const proxy = createGatewayManagementProxy({
    connector: simConn,
    routerId: ROUTER_ID,
    routerIdentity: ROUTER_IDENTITY,
    tunnelAddress: TUNNEL_ADDRESS,
    gatewayId: GATEWAY_ID,
    now: clock.now,
  });
  const coordinator = createDurableOperationCoordinator({
    repository: commandRepo,
    proxy,
    payloadSecret: PAYLOAD_SECRET,
    siteId: SITE_ID,
    gatewayId: GATEWAY_ID,
    now: clock.now,
  });
  const baseAdapter = createGatewayProxyRouterConnector({
    proxy,
    routerId: ROUTER_ID,
    routerIdentity: ROUTER_IDENTITY,
    tunnelAddress: TUNNEL_ADDRESS,
    gatewayId: GATEWAY_ID,
  });
  const durableAdapter = {
    ...baseAdapter,
    async activateHotspotUser(args) {
      const res = await coordinator.submitOperation({
        commandId: `pay-${args.username}`,
        operation: "activateHotspotUser",
        payload: args,
        sourceType: "hotspot-account",
        sourceId: args.username,
      });
      if (!res.ok) {
        const err = new Error(res.error ?? "Activation failed");
        err.errorCode = res.errorCode;
        throw err;
      }
      return res.data;
    },
  };
  const routerRecord = {
    _id: ROUTER_ID,
    enabled: true,
    vendor: "mikrotik",
    hotspotSettings: {
      portalProfile: "default",
      packageMappings: [{ packageId: PACKAGE_ID, profileName: "xlink-c5-daily" }],
    },
  };
  const accessProvisioning = createSingleRouterManager({
    connector: durableAdapter,
    routerId: ROUTER_ID,
    mode: "vps-proxy",
    resolveRouter: async (id) => (String(id) === ROUTER_ID ? routerRecord : null),
  });

  const transactions = new Map();
  const hotspotAccounts = [];
  const app = express();
  const jsonParser = express.json();
  app.use((req, res, next) => {
    if (req.path === "/api/payments/webhook") {
      next();
      return;
    }
    jsonParser(req, res, next);
  });
  app.use(
    "/api/payments",
    createPaymentRouter({
      paymentRepository: {
        async create(input) {
          const tx = { _id: TX_ID, activationAttempts: 0, errorCode: null, ...input };
          transactions.set(tx.reference, tx);
          return tx;
        },
        async findByReference(reference) {
          return transactions.get(reference) ?? null;
        },
        async updatePending(reference, update) {
          const tx = transactions.get(reference);
          if (!tx || tx.status !== "pending") return null;
          Object.assign(tx, update);
          return tx;
        },
        async markPaid(reference, verifiedAt, credentialData) {
          const tx = transactions.get(reference);
          if (!tx || tx.status !== "pending") return null;
          Object.assign(tx, { status: "success", verifiedAt, ...credentialData });
          return tx;
        },
        async markActivation(id, status, errorCode = null) {
          const tx = [...transactions.values()].find((item) => String(item._id) === String(id));
          if (tx) {
            tx.activationStatus = status;
            tx.errorCode = errorCode;
            tx.activationAttempts += 1;
          }
          return tx;
        },
        async markSms(id, status, errorCode = null) {
          const tx = [...transactions.values()].find((item) => String(item._id) === String(id));
          if (tx) {
            tx.smsStatus = status;
            tx.smsErrorCode = errorCode;
          }
          return tx;
        },
      },
      packageRepository: {
        async findEnabledById(id) {
          if (id !== PACKAGE_ID) return null;
          return {
            _id: PACKAGE_ID,
            name: "Daily Pass",
            pricePesewas: 700,
            currency: "GHS",
            durationSeconds: 86400,
            enabled: true,
          };
        },
      },
      paymentRouterId: ROUTER_ID,
      paymentRouterRepository: {
        async findEnabledMikroTikById(id) {
          return String(id) === ROUTER_ID ? routerRecord : null;
        },
      },
      customerRepository: {
        async findOrCreate(phoneNumber) {
          return { _id: CUSTOMER_ID, phoneNumber, status: "active" };
        },
      },
      hotspotAccountRepository: {
        async findForTransaction({ transactionId, routerId, usernameReference }) {
          return (
            hotspotAccounts.find(
              (a) =>
                (transactionId && String(a.transactionId) === String(transactionId)) ||
                (routerId &&
                  usernameReference &&
                  String(a.routerId) === String(routerId) &&
                  a.usernameReference === usernameReference),
            ) ?? null
          );
        },
        async create(input) {
          const rec = { _id: ACCOUNT_ID, sessionReference: null, ...input };
          hotspotAccounts.push(rec);
          return { ...rec };
        },
        async updateIfStatusIn(id, allowed, update) {
          const idx = hotspotAccounts.findIndex(
            (a) => String(a._id) === String(id) && allowed.includes(a.accessStatus),
          );
          if (idx === -1) return null;
          hotspotAccounts[idx] = { ...hotspotAccounts[idx], ...update };
          return { ...hotspotAccounts[idx] };
        },
        async backfillTransactionId(id, txId) {
          const idx = hotspotAccounts.findIndex((a) => String(a._id) === String(id) && !a.transactionId);
          if (idx === -1) return null;
          hotspotAccounts[idx] = { ...hotspotAccounts[idx], transactionId: txId };
          return { ...hotspotAccounts[idx] };
        },
      },
      compensationSettingsRepository: {
        async getCustomerCompensationRatePercent() { return 0; },
      },
      accessProvisioning,
      smsSender: { async send() { return { sent: true }; } },
      paystackSecretKey: PAYSTACK_SECRET,
      credentialEncryptionKey: ENCRYPTION_KEY,
      callbackUrl: "https://portal.example/payment/return",
      fetchImpl: async (url, options = {}) => {
        if (String(url).includes("/transaction/initialize")) {
          const payload = JSON.parse(options.body);
          return new Response(
            JSON.stringify({
              status: true,
              data: {
                authorization_url: "https://checkout.paystack.com/c5-sim",
                reference: payload.reference,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        const reference = decodeURIComponent(String(url).split("/").pop());
        return new Response(
          JSON.stringify({
            status: true,
            data: { status: "success", amount: 700, currency: "GHS", reference },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    }),
  );

  const initRes = await request(app)
    .post("/api/payments/initialize")
    .send({
      packageId: PACKAGE_ID,
      phone: "0245559500",
      buyingForSomeoneElse: false,
      email: "c5@example.com",
    });
  assert.equal(initRes.status, 201);
  const hook = createSignedWebhookBody(initRes.body.reference);

  const [hook1, hook2] = await Promise.all([
    request(app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("x-paystack-signature", hook.signature)
      .send(hook.body),
    request(app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("x-paystack-signature", hook.signature)
      .send(hook.body),
  ]);
  assert.equal(hook1.status, 200);
  assert.equal(hook2.status, 200);
  assert.equal(hotspotAccounts.length, 1);
  const tx = transactions.get(initRes.body.reference);
  assert.ok(controls.getUser(tx.accessUsername));
  assert.equal((await coordinator.listOperations({ operation: "activateHotspotUser" })).length, 1);
});

test("C5 security: sensitive secrets and payment details are redacted and payload stays encrypted with AAD", async () => {
  const secretPw = "UltraSecretHotspotPw99!";
  const secretToken = "tok_live_should_never_leak";
  const secretKey = "PRIVATE_KEY_MATERIAL_DO_NOT_STORE";
  const secretCard = "4111-2222-3333-4444";

  const h = createC5Harness({
    connectorWrapper: (base) => ({
      ...base,
      async execute(req) {
        const res = await base.execute(req);
        if (req.operation === "createHotspotUser" && res.ok) {
          return {
            ok: true,
            result: {
              ...res.result,
              apiToken: secretToken,
              privateKey: secretKey,
              paymentDetails: { cardNumber: secretCard },
            },
          };
        }
        return res;
      },
    }),
  });

  const result = await h.getCoordinator().submitOperation({
    commandId: "c5-redact-1",
    operation: "createHotspotUser",
    payload: { username: "REDACTUSER1", password: secretPw, profile: "default" },
    sourceType: "transaction",
    sourceId: TX_ID,
  });
  assert.equal(result.ok, true);

  const persisted = await h.repository.get("c5-redact-1");
  const serializedPersisted = JSON.stringify(persisted);
  const serializedSummary = JSON.stringify(sanitizeOperationSummary(persisted));
  const serializedLogs = JSON.stringify(h.loggerEntries);

  for (const needle of [secretPw, secretToken, secretKey, secretCard]) {
    assert.ok(!serializedPersisted.includes(needle), `persisted leaked ${needle}`);
    assert.ok(!serializedSummary.includes(needle), `summary leaked ${needle}`);
    assert.ok(!serializedLogs.includes(needle), `logs leaked ${needle}`);
  }

  // Verify AAD binding prevents cross-router/cross-command decryption
  const encrypted = encryptOperationPayload(
    { username: "AADUSER", password: secretPw, profile: "default" },
    PAYLOAD_SECRET,
    { siteId: SITE_ID, routerId: ROUTER_ID, commandId: "aad-1", operation: "createHotspotUser" },
  );
  const roundTrip = decryptOperationPayload(encrypted, PAYLOAD_SECRET, {
    siteId: SITE_ID,
    routerId: ROUTER_ID,
    commandId: "aad-1",
    operation: "createHotspotUser",
  });
  assert.equal(roundTrip.username, "AADUSER");
  assert.throws(() =>
    decryptOperationPayload(encrypted, PAYLOAD_SECRET, {
      siteId: SITE_ID,
      routerId: OTHER_ROUTER_ID,
      commandId: "aad-1",
      operation: "createHotspotUser",
    }),
  );
});

test("C5 compatibility: RouterCommand and Transaction schemas stay backwards-compatible; remote/direct/simulated connectors work", async () => {
  const now = new Date("2026-12-23T14:00:00.000Z");
  const expiresAt = new Date(now.getTime() + 30_000);
  const purgeAt = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);

  // Legacy remote RouterCommand remains valid under strict: "throw"
  const legacyDoc = new RouterCommand({
    commandId: "11111111-1111-4111-8111-111111111111",
    siteId: SITE_ID,
    operation: "getRouterStatus",
    encryptedPayload: { iv: "iv", authTag: "tag", ciphertext: "cipher" },
    status: "queued",
    expiresAt,
    purgeAt,
  });
  await legacyDoc.validate();
  assert.equal(legacyDoc.transport, "remote");
  assert.equal(legacyDoc.attempts, 0);
  assert.equal(legacyDoc.uncertain, false);

  // Extended C5 RouterCommand with uncertain state validates cleanly
  const c5Doc = new RouterCommand({
    commandId: "c5-schema-doc-1",
    siteId: SITE_ID,
    transport: "vps-proxy",
    routerId: ROUTER_ID,
    routerIdentity: ROUTER_IDENTITY,
    gatewayId: GATEWAY_ID,
    tunnelAddress: TUNNEL_ADDRESS,
    sourceType: "transaction",
    sourceId: TX_ID,
    operation: "createHotspotUser",
    encryptedPayload: { iv: "iv", authTag: "tag", ciphertext: "cipher" },
    status: "uncertain",
    attempts: 1,
    errorCode: "timeout",
    uncertain: true,
    reconciliationStatus: "pending",
    expiresAt,
    purgeAt,
  });
  await c5Doc.validate();

  // Partial unique index is registered on RouterCommand schema
  const indexes = RouterCommand.schema.indexes();
  assert.ok(
    indexes.some(([, options]) => options?.name === "unique_active_router_command_source" && options?.unique === true),
  );

  // Transaction optional lastCommandId validates cleanly
  const txDoc = new Transaction({
    reference: "XL-C5-SCHEMA-001",
    buyerPhone: "+233245559501",
    recipientPhone: "+233245559501",
    buyingForSomeoneElse: false,
    packageId: PACKAGE_ID,
    routerId: ROUTER_ID,
    packageSnapshot: { name: "Daily Pass", durationSeconds: 86400 },
    amountPesewas: 700,
    currency: "GHS",
    provider: "paystack",
    lastCommandId: "c5-schema-doc-1",
  });
  await txDoc.validate();
  assert.equal(txDoc.lastCommandId, "c5-schema-doc-1");

  // Existing remote, direct, and simulated connectors remain constructible and usable
  const remoteRepo = createMemoryRouterCommandRepository();
  const remoteSvc = createRemoteMikroTikService({
    siteId: SITE_ID,
    sharedSecret: CONNECTOR_SECRET,
    repository: remoteRepo,
  });
  assert.equal(typeof remoteSvc.getRouterStatus, "function");

  const directSvc = createMikroTikService({
    host: "192.168.10.1",
    port: "8443",
    username: "xlink-agent",
    password: "mock-password",
    useTls: false,
    fetchImpl: async () => new Response(JSON.stringify({ name: "DIRECT" }), { status: 200 }),
  });
  assert.equal(typeof directSvc.getRouterStatus, "function");

  const { connector: simConn } = createSimulatedRouterConnector();
  const simMgr = createSingleRouterManager({
    connector: simConn,
    routerId: ROUTER_ID,
    mode: "simulated",
    resolveRouter: async () => ({
      _id: ROUTER_ID,
      enabled: true,
      vendor: "mikrotik",
      hotspotSettings: { portalProfile: "default", packageMappings: [] },
    }),
  });
  assert.equal((await simMgr.status()).connected, true);
});
