import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  createDurableOperationCoordinator,
  createMemoryDurableCommandRepository,
  createMongoDurableCommandRepository,
} from "../durableRouterOperations.js";
import { createJsonPeerStateStore } from "../gatewayAgent.js";
import { createRouterEnrollmentService } from "../routerEnrollment.js";
import {
  createVpsProxyConnector,
  createVpsProxyOperationCoordinator,
} from "../vpsProxyConnector.js";

const ROUTER_ID = "607f1f77bcf86cd799439031";
const OWNER_ID = "507f1f77bcf86cd799439031";
const ROUTER_IDENTITY = "33333333-4444-4555-8666-777777777777";
const GATEWAY_ID = "edge-gw-d31";
const SITE_ID = "site-d31";
const ENC_KEY = "d31-access-credential-encryption-32chars-ok";
const WRONG_ENC_KEY = "d31-rotated-wrong-encryption-key-32chars-ok";
const GATEWAY_PUBLIC_KEY = Buffer.alloc(32, 31).toString("base64");
const INSTALL_TOKEN = Buffer.alloc(32, 33).toString("base64url");
const TX_ID = "707f1f77bcf86cd799439031";
const ACCOUNT_ID = "807f1f77bcf86cd799439031";

const gatewaySettings = {
  gatewayId: GATEWAY_ID,
  tunnelCidr: "10.89.0.0/24",
  publicKey: GATEWAY_PUBLIC_KEY,
  gatewayTunnelAddress: "10.89.0.1",
  endpointAddress: "203.0.113.20",
  endpointPort: 51820,
};

function createClock(startIso = "2026-12-24T02:00:00.000Z") {
  let ms = new Date(startIso).getTime();
  return {
    now: () => new Date(ms),
    wallNow: () => ms,
    advanceMs(delta) {
      ms += delta;
      return new Date(ms);
    },
  };
}

function makeRouterDoc(overrides = {}) {
  return {
    _id: ROUTER_ID,
    ownerId: OWNER_ID,
    displayName: "D3.1 hEX S",
    vendor: "mikrotik",
    deviceModel: "RB760iGS",
    firmwareVersion: "7.25.2",
    enabled: true,
    registrationStatus: "unregistered",
    onboardingMode: "fresh-xlink",
    installationAuthorizationHash: createHash("sha256").update(INSTALL_TOKEN).digest("hex"),
    installationAuthorizationExpiresAt: new Date("2026-12-24T02:15:00.000Z"),
    installationAuthorizationCreatedBy: OWNER_ID,
    installationAuthorizationGatewayId: GATEWAY_ID,
    ...overrides,
  };
}

function createEnrollmentRepo(initialDoc, { storeBehavior = "ok" } = {}) {
  let doc = structuredClone(initialDoc);
  return {
    getDoc: () => structuredClone(doc),
    findRouterById: async (id) =>
      id.toLowerCase() === String(doc._id).toLowerCase() ? structuredClone(doc) : null,
    assignOwnerIfMissing: async () => structuredClone(doc),
    issueToken: async (input) => {
      doc = {
        ...doc,
        registrationStatus: "pending",
        enrollmentTokenHash: input.tokenHash,
        enrollmentCreatedAt: input.createdAt,
        enrollmentExpiresAt: input.expiresAt,
        enrollmentPurpose: input.purpose,
        enrollmentCreatedBy: input.actorId,
        enrollmentGatewayId: input.gatewayId,
      };
      return structuredClone(doc);
    },
    issueVerificationToken: async ({ tokenHash, expiresAt }) => {
      doc = { ...doc, verificationTokenHash: tokenHash, verificationTokenExpiresAt: expiresAt };
      return structuredClone(doc);
    },
    storeApiCredentialHandoff: async ({ handoff }) => {
      if (storeBehavior === "null") return null;
      if (storeBehavior === "throw") throw new Error("Simulated Mongo write error with secret");
      doc = { ...doc, pendingApiCredentialHandoff: structuredClone(handoff) };
      return structuredClone(doc);
    },
    consumeApiCredentialHandoff: async ({ nowDate }) => {
      const h = doc.pendingApiCredentialHandoff;
      if (!h || new Date(h.expiresAt) <= nowDate) return null;
      const before = structuredClone(doc);
      delete doc.pendingApiCredentialHandoff;
      return before;
    },
    findByInstallationAuthorizationHash: async (hash) =>
      doc.installationAuthorizationHash === hash ? structuredClone(doc) : null,
    findByEnrollmentTokenHash: async (hash) =>
      doc.enrollmentTokenHash === hash ? structuredClone(doc) : null,
    revokeToken: async () => structuredClone(doc),
  };
}

function makeGatewayService(clock) {
  return {
    getProvisioningStatus: async () => ({ status: "available", lastAgentHeartbeatAt: clock.now().toISOString() }),
    getInstallationConfiguration: async () => gatewaySettings,
    getRouterRegistration: async () => ({
      registration: {
        active: true,
        status: "connected",
        provisioningStatus: "provisioned",
        routerIdentity: ROUTER_IDENTITY,
        tunnelAddress: "10.89.0.10",
      },
    }),
  };
}

test("D3.1 Issue 1: createInstallationConfiguration fails closed when handoff storage returns null or throws", async () => {
  const clock = createClock();
  const baseDeps = {
    userRepository: { findBusinessOwner: async () => ({ _id: OWNER_ID }) },
    auditRepository: { create: async () => {} },
    routerGatewayService: makeGatewayService(clock),
    installationApiUrl: "https://api.xlink.test",
    credentialEncryptionKey: ENC_KEY,
    now: clock.now,
  };

  // Returns null (e.g. router disabled concurrently) -> 409, no script returned
  const nullRepo = createEnrollmentRepo(makeRouterDoc(), { storeBehavior: "null" });
  const nullSvc = createRouterEnrollmentService({ ...baseDeps, repository: nullRepo });
  await assert.rejects(
    () =>
      nullSvc.createInstallationConfiguration({
        routerId: ROUTER_ID,
        authorization: INSTALL_TOKEN,
        ipAddress: "127.0.0.1",
      }),
    (err) => err.status === 409 && /one-time API credentials/i.test(err.message),
  );
  assert.equal(nullRepo.getDoc().pendingApiCredentialHandoff, undefined);

  // Storage throws -> 503 sanitized error, no raw DB error leaked
  const throwRepo = createEnrollmentRepo(makeRouterDoc(), { storeBehavior: "throw" });
  const throwSvc = createRouterEnrollmentService({ ...baseDeps, repository: throwRepo });
  await assert.rejects(
    () =>
      throwSvc.createInstallationConfiguration({
        routerId: ROUTER_ID,
        authorization: INSTALL_TOKEN,
        ipAddress: "127.0.0.1",
      }),
    (err) => err.status === 503 && !/Simulated Mongo|secret/i.test(err.message),
  );
  assert.equal(throwRepo.getDoc().pendingApiCredentialHandoff, undefined);
});

test("D3.1 Issue 1: claimApiCredentialHandoff handles decryption failures safely while preserving atomic one-time claim", async () => {
  const clock = createClock();
  const auditEntries = [];
  const repo = createEnrollmentRepo(makeRouterDoc());
  const sharedDeps = {
    repository: repo,
    userRepository: { findBusinessOwner: async () => ({ _id: OWNER_ID }) },
    auditRepository: { create: async (entry) => auditEntries.push(entry) },
    routerGatewayService: makeGatewayService(clock),
    installationApiUrl: "https://api.xlink.test",
    now: clock.now,
  };
  const issuerSvc = createRouterEnrollmentService({ ...sharedDeps, credentialEncryptionKey: ENC_KEY });
  const rsc = await issuerSvc.createInstallationConfiguration({
    routerId: ROUTER_ID,
    authorization: INSTALL_TOKEN,
    ipAddress: "127.0.0.1",
  });
  assert.match(rsc, /xlink-api/);

  const storedCiphertext = repo.getDoc().pendingApiCredentialHandoff.encryptedPayload.ciphertext;
  assert.ok(storedCiphertext);

  // Claim with rotated/wrong encryption key -> sanitized 500, no secrets leaked, handoff consumed
  const wrongKeySvc = createRouterEnrollmentService({ ...sharedDeps, credentialEncryptionKey: WRONG_ENC_KEY });
  const actor = { id: OWNER_ID, role: "owner" };
  await assert.rejects(
    () => wrongKeySvc.claimApiCredentialHandoff({ routerId: ROUTER_ID, actor, ipAddress: "127.0.0.1" }),
    (err) =>
      err.status === 500 &&
      err.errorCode === "payload_decryption_failed" &&
      !err.message.includes(storedCiphertext) &&
      !err.message.includes(WRONG_ENC_KEY) &&
      !err.message.includes(ENC_KEY),
  );

  // Atomic consumption & replay protection preserved -> second attempt returns 404
  assert.equal(repo.getDoc().pendingApiCredentialHandoff, undefined);
  await assert.rejects(
    () => issuerSvc.claimApiCredentialHandoff({ routerId: ROUTER_ID, actor, ipAddress: "127.0.0.1" }),
    (err) => err.status === 404,
  );
  assert.ok(auditEntries.some((e) => e.action === "router.api-credential-handoff.claim-failed"));
  assert.equal(JSON.stringify(auditEntries).includes(storedCiphertext), false);
});

test("D3.1 Issue 2: expired queued commands transition to terminal 'expired', running to 'uncertain', and late completion is rejected", async () => {
  const clock = createClock();
  const repo = createMemoryDurableCommandRepository({ now: clock.now });
  const coordinator = createVpsProxyOperationCoordinator({
    repository: repo,
    payloadSecret: ENC_KEY,
    siteId: SITE_ID,
    gatewayId: GATEWAY_ID,
    commandTtlMs: 30_000,
    leaseDurationMs: 20_000,
    waitTimeoutMs: 200,
    pollIntervalMs: 10,
    now: clock.now,
    wallNow: clock.wallNow,
    sleepImpl: async (ms) => {
      clock.advanceMs(ms);
    },
  });

  // 1) Stale queued command is expired by sweepExpiredLeases() AND does not block re-enqueue
  const q1 = await coordinator.enqueueIntent({
    commandId: "stale-queued-1",
    operation: "activateHotspotUser",
    payload: { username: "staleu1", password: "pw", profile: "default", limitUptime: "1h" },
    routerId: ROUTER_ID,
    sourceType: "transaction",
    sourceId: TX_ID,
  });
  assert.equal(q1.created, true);

  clock.advanceMs(31_000);
  const sweep = await repo.sweepExpiredLeases({ nowDate: clock.now() });
  assert.equal(sweep.swept, 0);
  assert.equal(sweep.expired, 1);
  assert.deepEqual(sweep.expiredCommandIds, ["stale-queued-1"]);
  const afterSweep = await repo.get("stale-queued-1");
  assert.equal(afterSweep.status, "expired");
  assert.equal(afterSweep.uncertain, false);
  assert.equal(afterSweep.reconciliationStatus, "not_needed");

  // Same source can now enqueue immediately
  const q2 = await coordinator.enqueueIntent({
    commandId: "fresh-queued-2",
    operation: "activateHotspotUser",
    payload: { username: "staleu1", password: "pw", profile: "default", limitUptime: "1h" },
    routerId: ROUTER_ID,
    sourceType: "transaction",
    sourceId: TX_ID,
  });
  assert.equal(q2.created, true);

  // 2) claimForGateway() expires stale queued commands instead of leaving them stuck
  clock.advanceMs(31_000);
  const claimed = await repo.claimForGateway({ gatewayId: GATEWAY_ID, nowDate: clock.now(), limit: 2 });
  assert.equal(claimed.length, 0);
  const q2Expired = await repo.get("fresh-queued-2");
  assert.equal(q2Expired.status, "expired");
  assert.equal(q2Expired.errorCode, "command_expired");

  // Late completion against expired queued command is rejected
  const lateAfterExpire = await repo.complete("fresh-queued-2", {
    routerId: ROUTER_ID,
    gatewayId: GATEWAY_ID,
    status: "succeeded",
    result: { active: true },
    nowDate: clock.now(),
  });
  assert.equal(lateAfterExpire.ok, false);
  assert.equal(lateAfterExpire.reason, "invalid_state");
  assert.equal(lateAfterExpire.currentStatus, "expired");

  // 3) Enqueue conflict with an un-swept expired queued command auto-sweeps and unblocks
  const q3 = await coordinator.enqueueIntent({
    commandId: "auto-sweep-old",
    operation: "activateHotspotUser",
    payload: { username: "u3", password: "pw", profile: "default", limitUptime: "1h" },
    routerId: ROUTER_ID,
    sourceType: "transaction",
    sourceId: TX_ID,
  });
  assert.equal(q3.created, true);
  clock.advanceMs(31_000);
  const q4 = await coordinator.enqueueIntent({
    commandId: "auto-sweep-new",
    operation: "activateHotspotUser",
    payload: { username: "u3", password: "pw", profile: "default", limitUptime: "1h" },
    routerId: ROUTER_ID,
    sourceType: "transaction",
    sourceId: TX_ID,
  });
  assert.equal(q4.created, true);
  assert.equal((await repo.get("auto-sweep-old")).status, "expired");

  // 4) executePending() timeout on unclaimed queued command expires it (cannot be claimed late)
  const q4Wait = await coordinator.executePending("auto-sweep-new", { routerId: ROUTER_ID, timeoutMs: 50 });
  assert.equal(q4Wait.ok, false);
  assert.equal(q4Wait.status, "expired");
  assert.equal(q4Wait.uncertain, false);
  assert.equal((await repo.get("auto-sweep-new")).status, "expired");
  const lateClaim = await repo.claimForGateway({ gatewayId: GATEWAY_ID, nowDate: clock.now(), limit: 2 });
  assert.equal(lateClaim.length, 0);

  // 5) executePending() timeout on running command transitions atomically to 'uncertain';
  //    late proxy completion cannot overwrite it
  const r1 = await coordinator.enqueueIntent({
    commandId: "run-timeout-1",
    operation: "activateHotspotUser",
    payload: { username: "u5", password: "pw", profile: "default", limitUptime: "1h" },
    routerId: ROUTER_ID,
    sourceType: "transaction",
    sourceId: "tx-run-1",
  });
  assert.equal(r1.created, true);
  await repo.claim("run-timeout-1", { routerId: ROUTER_ID, siteId: SITE_ID, nowDate: clock.now() });
  const r1Wait = await coordinator.executePending("run-timeout-1", { routerId: ROUTER_ID, timeoutMs: 50 });
  assert.equal(r1Wait.ok, false);
  assert.equal(r1Wait.status, "uncertain");
  assert.equal(r1Wait.uncertain, true);
  assert.equal(r1Wait.reconciliationStatus, "pending");

  const lateRunComplete = await repo.complete("run-timeout-1", {
    routerId: ROUTER_ID,
    gatewayId: GATEWAY_ID,
    siteId: SITE_ID,
    status: "succeeded",
    result: { active: true },
    nowDate: clock.now(),
  });
  assert.equal(lateRunComplete.ok, false);
  assert.equal(lateRunComplete.reason, "invalid_state");
  assert.equal((await repo.get("run-timeout-1")).status, "uncertain");

  // 6) Verify Mongo repository calls updateMany to expire stale queued commands in claimForGateway()
  //    and sweeps both running leases and expired queued commands in sweepExpiredLeases()
  const calls = [];
  const fakeModel = {
    updateMany: async (filter, update) => {
      calls.push({ op: "updateMany", filter, update });
      return { modifiedCount: 1 };
    },
    findOneAndUpdate: (filter, update) => {
      calls.push({ op: "findOneAndUpdate", filter, update });
      return { lean: async () => null };
    },
  };
  const mongoRepo = createMongoDurableCommandRepository({ commandModel: fakeModel, now: clock.now });
  await mongoRepo.claimForGateway({ gatewayId: GATEWAY_ID, nowDate: clock.now(), limit: 2 });
  assert.equal(calls[0].op, "updateMany");
  assert.equal(calls[0].filter.status, "queued");
  assert.equal(calls[0].update.$set.status, "expired");

  calls.length = 0;
  await mongoRepo.sweepExpiredLeases({ siteId: SITE_ID, nowDate: clock.now() });
  assert.ok(calls.some((c) => c.filter.status === "running" && c.update.$set.status === "uncertain"));
  assert.ok(calls.some((c) => c.filter.status === "queued" && c.update.$set.status === "expired"));
});

test("D3.1 Issue 3: duplicate reconciliation probe returns 409 operation_in_progress without overwriting status or lineage", async () => {
  const clock = createClock();
  const repo = createMemoryDurableCommandRepository({ now: clock.now });
  const coordinator = createVpsProxyOperationCoordinator({
    repository: repo,
    payloadSecret: ENC_KEY,
    siteId: SITE_ID,
    gatewayId: GATEWAY_ID,
    waitTimeoutMs: 50,
    pollIntervalMs: 10,
    now: clock.now,
    wallNow: clock.wallNow,
    sleepImpl: async (ms) => {
      clock.advanceMs(ms);
    },
  });

  await coordinator.enqueueIntent({
    commandId: "unc-recon-1",
    operation: "activateHotspotUser",
    payload: { username: "reconuser", password: "pw", profile: "default", limitUptime: "1h" },
    routerId: ROUTER_ID,
    sourceType: "transaction",
    sourceId: "tx-recon-1",
  });
  await repo.claim("unc-recon-1", { routerId: ROUTER_ID, siteId: SITE_ID, nowDate: clock.now() });
  await repo.complete("unc-recon-1", {
    routerId: ROUTER_ID,
    siteId: SITE_ID,
    status: "uncertain",
    uncertain: true,
    errorCode: "timeout",
    reconciliationStatus: "not_found_retryable",
    nowDate: clock.now(),
  });
  // Seed an existing active findHotspotUser probe for the same source
  await coordinator.enqueueIntent({
    commandId: "existing-probe-1",
    operation: "findHotspotUser",
    payload: { username: "reconuser" },
    routerId: ROUTER_ID,
    sourceType: "transaction",
    sourceId: "tx-recon-1",
  });

  const duplicate = await coordinator.reconcileOperation("unc-recon-1", { routerId: ROUTER_ID });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.httpStatus, 409);
  assert.equal(duplicate.errorCode, "operation_in_progress");
  assert.equal(duplicate.outcome, "reconciliation_in_progress");
  assert.equal(duplicate.probeCommandId, "existing-probe-1");
  assert.equal(duplicate.reconciliationStatus, "not_found_retryable");

  // Original record was NOT overwritten with 'failed' or an unpersisted probe ID
  const afterDup = await repo.get("unc-recon-1");
  assert.equal(afterDup.reconciliationStatus, "not_found_retryable");
  assert.equal(afterDup.reconciledByOperationId, null);

  // Also verify createDurableOperationCoordinator protects against duplicate operation_in_progress
  const c5Repo = createMemoryDurableCommandRepository({ now: clock.now });
  const c5Coord = createDurableOperationCoordinator({
    repository: c5Repo,
    proxy: {
      getBoundRouterId: () => ROUTER_ID,
      handleRequest: async () => ({ ok: true, routerId: ROUTER_ID, data: null }),
    },
    payloadSecret: ENC_KEY,
    siteId: SITE_ID,
    gatewayId: GATEWAY_ID,
    now: clock.now,
    allowInProduction: true,
  });
  await c5Coord.enqueueIntent({
    commandId: "c5-unc-1",
    operation: "activateHotspotUser",
    payload: { username: "reconuser", password: "pw", profile: "default", limitUptime: "1h" },
    routerId: ROUTER_ID,
    sourceType: "transaction",
    sourceId: "tx-c5-1",
  });
  await c5Repo.claim("c5-unc-1", { routerId: ROUTER_ID, siteId: SITE_ID, nowDate: clock.now() });
  await c5Repo.complete("c5-unc-1", {
    routerId: ROUTER_ID,
    siteId: SITE_ID,
    status: "uncertain",
    uncertain: true,
    errorCode: "timeout",
    reconciliationStatus: "pending",
    nowDate: clock.now(),
  });
  await c5Coord.enqueueIntent({
    commandId: "c5-existing-probe",
    operation: "findHotspotUser",
    payload: { username: "reconuser" },
    routerId: ROUTER_ID,
    sourceType: "transaction",
    sourceId: "tx-c5-1",
  });
  const c5Dup = await c5Coord.reconcileOperation("c5-unc-1", { routerId: ROUTER_ID });
  assert.equal(c5Dup.errorCode, "operation_in_progress");
  assert.equal(c5Dup.probeCommandId, "c5-existing-probe");
  assert.equal((await c5Repo.get("c5-unc-1")).reconciliationStatus, "pending");
  assert.equal((await c5Repo.get("c5-unc-1")).reconciledByOperationId, null);
});

test("D3.1 Issue 4: VPS proxy coordinator enforces terminal hotspot-account guard and records transaction lastCommandId", async () => {
  const clock = createClock();
  const repo = createMemoryDurableCommandRepository({ now: clock.now });
  const txLinks = [];
  let accountStatus = "expired";

  const connector = createVpsProxyConnector({
    gatewayId: GATEWAY_ID,
    routerId: ROUTER_ID,
    siteId: SITE_ID,
    payloadSecret: ENC_KEY,
    commandRepository: repo,
    hotspotAccountRepository: {
      findById: async (id) => (id === ACCOUNT_ID ? { _id: ACCOUNT_ID, routerId: ROUTER_ID, accessStatus: accountStatus } : null),
      findByTransactionId: async (txId) => (txId === TX_ID ? { _id: ACCOUNT_ID, routerId: ROUTER_ID, accessStatus: accountStatus } : null),
    },
    transactionRepository: {
      setLastCommandId: async (txId, commandId) => {
        txLinks.push({ txId, commandId });
      },
    },
    resolveGatewayRegistration: async () => ({
      active: true,
      status: "connected",
      provisioningStatus: "provisioned",
      routerIdentity: ROUTER_IDENTITY,
      tunnelAddress: "10.89.0.10",
    }),
    now: clock.now,
    wallNow: clock.wallNow,
  });
  const coordinator = connector.getOperationCoordinator();

  // Expired account blocks enqueueIntent (and does NOT call setLastCommandId)
  const blockedExpired = await coordinator.enqueueIntent({
    commandId: "blocked-exp-1",
    operation: "activateHotspotUser",
    payload: { username: "expu1", password: "pw", profile: "default", limitUptime: "1h" },
    routerId: ROUTER_ID,
    sourceType: "transaction",
    sourceId: TX_ID,
  });
  assert.equal(blockedExpired.ok, false);
  assert.equal(blockedExpired.httpStatus, 409);
  assert.equal(blockedExpired.errorCode, "account_terminal_state");
  assert.equal(txLinks.length, 0);

  // Revoked account blocks hotspot-account source
  accountStatus = "revoked";
  const blockedRevoked = await coordinator.enqueueIntent({
    commandId: "blocked-rev-1",
    operation: "createHotspotUser",
    payload: { username: "revu1", password: "pw", profile: "default", limitUptime: "1h" },
    routerId: ROUTER_ID,
    sourceType: "hotspot-account",
    sourceId: ACCOUNT_ID,
  });
  assert.equal(blockedRevoked.ok, false);
  assert.equal(blockedRevoked.errorCode, "account_terminal_state");

  // Pending account succeeds on enqueue and links lastCommandId on transaction
  accountStatus = "pending";
  const allowed = await coordinator.enqueueIntent({
    commandId: "allowed-tx-1",
    operation: "activateHotspotUser",
    payload: { username: "okuser", password: "pw", profile: "default", limitUptime: "1h" },
    routerId: ROUTER_ID,
    sourceType: "transaction",
    sourceId: TX_ID,
  });
  assert.equal(allowed.created, true);
  assert.deepEqual(txLinks, [{ txId: TX_ID, commandId: "allowed-tx-1" }]);

  // Account becomes revoked while queued -> executePending() cancels command atomically to 'expired'
  accountStatus = "revoked";
  const cancelled = await coordinator.executePending("allowed-tx-1", { routerId: ROUTER_ID, timeoutMs: 100 });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.errorCode, "account_terminal_state");
  const persisted = await repo.get("allowed-tx-1");
  assert.equal(persisted.status, "expired");
  assert.equal(persisted.errorCode, "account_terminal_state");

  // Confirm server/index.js wires both repositories into createVpsProxyConnector
  const indexSrc = await readFile("server/index.js", "utf8");
  assert.match(indexSrc, /hotspotAccountRepository:/);
  assert.match(indexSrc, /transactionRepository:/);
  assert.match(indexSrc, /setLastCommandId:/);
});

test("D3.1 Issue 5 & 6: systemd hardening, peer-state dir chmod 0700 on ENOENT, and production.env.example alignment", async () => {
  const gwUnit = await readFile("deploy/systemd/xlink-gateway-agent.service", "utf8");
  const proxyUnit = await readFile("deploy/systemd/xlink-management-proxy.service", "utf8");
  assert.match(gwUnit, /ExecStartPre=\/bin\/sh -c 'wg="\$\{ROUTER_GATEWAY_WG_BINARY:-\/usr\/bin\/wg\}"; exec \/usr\/bin\/test -x "\$wg"'/);
  assert.match(gwUnit, /ExecStartPre=\/usr\/bin\/chmod 0700 \/var\/lib\/xlink-gateway/);
  assert.match(gwUnit, /ExecStartPre=\/usr\/bin\/chmod 0750 \/var\/lib\/xlink-gateway-public/);
  assert.match(gwUnit, /StateDirectory=xlink-gateway xlink-gateway-public/);
  assert.match(proxyUnit, /StateDirectory=xlink-proxy/);
  assert.match(proxyUnit, /ReadOnlyPaths=-\/var\/lib\/xlink-gateway-public -\/etc\/xlink\/ca/);
  assert.match(proxyUnit, /InaccessiblePaths=-\/var\/lib\/xlink-gateway/);

  // Behavioral check: createJsonPeerStateStore.list() tightens 0750 dir to 0700 before peers.json exists
  const tempDir = await mkdtemp(join(tmpdir(), "xlink-d31-peerdir-"));
  try {
    await chmod(tempDir, 0o750);
    const store = createJsonPeerStateStore({ filePath: join(tempDir, "peers.json") });
    assert.deepEqual(await store.list(), []);
    const mode = (await stat(tempDir)).mode & 0o777;
    assert.equal(mode, 0o700);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }

  // Env example parity & hEX S ether1
  const prodEnv = await readFile("deploy/production.env.example", "utf8");
  const expectedVars = [
    "ROUTER_GATEWAY_ENABLED=true",
    "ROUTER_GATEWAY_ID=",
    "ROUTER_GATEWAY_INTERFACE=",
    "ROUTER_GATEWAY_PUBLIC_KEY=",
    "ROUTER_GATEWAY_SHARED_SECRET=",
    "ROUTER_GATEWAY_TUNNEL_CIDR=",
    "ROUTER_GATEWAY_TUNNEL_ADDRESS=",
    "ROUTER_GATEWAY_HANDSHAKE_TTL_SECONDS=",
    "ROUTER_GATEWAY_PROXY_MODE_ENABLED=false",
    "ROUTER_GATEWAY_PROXY_SHARED_SECRET=",
    "ROUTER_GATEWAY_PROXY_SITE_ID=",
    "ROUTER_GATEWAY_WG_BINARY=",
    "ROUTER_GATEWAY_PEER_SNAPSHOT_PATH=",
    "ROUTER_GATEWAY_PROXY_CREDENTIALS_FILE=",
    "ROUTER_GATEWAY_PROXY_CA_FILE=",
    "MIKROTIK_WAN_INTERFACE=ether1",
  ];
  for (const snippet of expectedVars) {
    assert.ok(prodEnv.includes(snippet), `deploy/production.env.example missing ${snippet}`);
  }
  assert.equal(/MIKROTIK_WAN_INTERFACE=lte1/.test(prodEnv), false);
});
