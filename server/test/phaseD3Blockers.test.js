import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import express from "express";
import request from "supertest";
import {
  createMemoryDurableCommandRepository,
  encryptOperationPayload,
} from "../durableRouterOperations.js";
import {
  createGatewayProxyTransportRouter,
  createProxyHealthStore,
  createRawBodyJsonParser,
  DEFAULT_PROXY_BATCH_LIMIT,
  DEFAULT_PROXY_COMMAND_TTL_MS,
  DEFAULT_PROXY_LEASE_DURATION_MS,
  DEFAULT_PROXY_WAIT_TIMEOUT_MS,
  signGatewayProxyRequest,
} from "../gatewayProxyTransport.js";
import { createMikroTikService } from "../mikrotikService.js";
import { createRouterEnrollmentService } from "../routerEnrollment.js";
import {
  createFreshXlinkRouterConfiguration,
  formatRouterTlsActivationInstructions,
} from "../routerInstallationScript.js";
import { createSingleRouterManager } from "../routerManagement.js";
import { createVpsManagementProxyAgent } from "../vpsManagementProxyAgent.js";
import { createVpsProxyConnector } from "../vpsProxyConnector.js";

const ROUTER_ID = "607f1f77bcf86cd799439022";
const OWNER_ID = "507f1f77bcf86cd799439022";
const ROUTER_IDENTITY = "22222222-3333-4444-8555-666666666666";
const GATEWAY_ID = "edge-gw-d3";
const PROXY_SECRET = "d3-dedicated-proxy-hmac-secret-32chars-ok";
const ENC_KEY = "d3-access-credential-encryption-32chars-ok";
const GATEWAY_PUBLIC_KEY = Buffer.alloc(32, 19).toString("base64");
const INSTALL_TOKEN = Buffer.alloc(32, 17).toString("base64url");
const VERIFY_TOKEN = Buffer.alloc(32, 21).toString("base64url");

const gatewaySettings = {
  gatewayId: GATEWAY_ID,
  tunnelCidr: "10.89.0.0/24",
  publicKey: GATEWAY_PUBLIC_KEY,
  gatewayTunnelAddress: "10.89.0.1",
  endpointAddress: "203.0.113.10",
  endpointPort: 51820,
};

function createClock(startIso = "2026-12-24T01:00:00.000Z") {
  let ms = new Date(startIso).getTime();
  return {
    now: () => new Date(ms),
    advanceMs(delta) {
      ms += delta;
      return new Date(ms);
    },
  };
}

function createMemoryEnrollmentRepo(initialDoc) {
  let doc = structuredClone(initialDoc);
  const clearedExpired = [];
  return {
    getDoc: () => structuredClone(doc),
    getClearedExpired: () => clearedExpired,
    findRouterById: async (id) => (id.toLowerCase() === String(doc._id).toLowerCase() ? structuredClone(doc) : null),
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
    issueInstallationAuthorization: async (input) => {
      doc = {
        ...doc,
        installationAuthorizationHash: input.tokenHash,
        installationAuthorizationExpiresAt: input.expiresAt,
        installationAuthorizationCreatedBy: input.actorId,
        installationAuthorizationGatewayId: input.gatewayId,
        onboardingMode: input.onboardingMode,
      };
      return structuredClone(doc);
    },
    issueVerificationToken: async ({ tokenHash, expiresAt }) => {
      doc = { ...doc, verificationTokenHash: tokenHash, verificationTokenExpiresAt: expiresAt };
      return structuredClone(doc);
    },
    storeApiCredentialHandoff: async ({ handoff }) => {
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
    clearExpiredApiCredentialHandoff: async ({ routerId, nowDate }) => {
      if (
        doc.pendingApiCredentialHandoff &&
        new Date(doc.pendingApiCredentialHandoff.expiresAt) <= nowDate
      ) {
        clearedExpired.push(routerId);
        delete doc.pendingApiCredentialHandoff;
      }
    },
    findByInstallationAuthorizationHash: async (hash) =>
      doc.installationAuthorizationHash === hash ? structuredClone(doc) : null,
    findByEnrollmentTokenHash: async (hash) =>
      doc.enrollmentTokenHash === hash ? structuredClone(doc) : null,
    revokeInstallationAuthorization: async () => structuredClone(doc),
    revokeToken: async () => structuredClone(doc),
  };
}

function makeRouterDoc(overrides = {}) {
  return {
    _id: ROUTER_ID,
    ownerId: OWNER_ID,
    displayName: "D3 hEX S",
    vendor: "mikrotik",
    deviceModel: "RB760iGS",
    firmwareVersion: "7.25.2",
    enabled: true,
    registrationStatus: "registered",
    enrollmentPurpose: "routeros-installation",
    onboardingMode: "fresh-xlink",
    bootstrapVerifiedAt: new Date("2026-12-24T01:00:00.000Z"),
    bootstrapReport: {
      boardName: "RB760iGS",
      architecture: "mmips",
      routerOsVersion: "7.25.2",
      tunnelAddress: "10.89.0.10",
      apiPort: 8443,
      apiServiceEnabled: false,
      tlsCertificatePresent: false,
      firewallRuleInstalled: true,
    },
    setupProfile: { wifiVouchers: true },
    ...overrides,
  };
}

test("D3 Fix 1: fresh-xlink fails closed without credentialEncryptionKey, uses 60m handoff TTL, and clears expired handoffs", async () => {
  const clock = createClock();
  const baseDeps = {
    userRepository: { findBusinessOwner: async () => ({ _id: OWNER_ID }) },
    auditRepository: { create: async () => {} },
    routerGatewayService: {
      getProvisioningStatus: async () => ({ status: "available", lastAgentHeartbeatAt: clock.now().toISOString() }),
      getInstallationConfiguration: async () => gatewaySettings,
      getRouterRegistration: async () => ({
        registration: {
          active: true,
          status: "offline",
          provisioningStatus: "provisioned",
          routerIdentity: ROUTER_IDENTITY,
          tunnelAddress: "10.89.0.10",
        },
      }),
    },
    installationApiUrl: "https://api.xlink.test",
    now: clock.now,
  };
  const actor = { id: OWNER_ID, role: "owner" };

  // Missing encryption key -> rejected on script creation
  const missingKeyRepo = createMemoryEnrollmentRepo(makeRouterDoc({ registrationStatus: "unregistered" }));
  const missingKeySvc = createRouterEnrollmentService({
    ...baseDeps,
    repository: missingKeyRepo,
    credentialEncryptionKey: "too-short",
  });
  await assert.rejects(
    () => missingKeySvc.createInstallationScript({ routerId: ROUTER_ID, actor, ipAddress: "127.0.0.1", mode: "fresh-xlink" }),
    (err) => err.status === 503 && /ACCESS_CREDENTIAL_ENCRYPTION_KEY/i.test(err.message),
  );

  // Missing key on config download also fails closed
  const cfgRepo = createMemoryEnrollmentRepo(
    makeRouterDoc({
      registrationStatus: "unregistered",
      installationAuthorizationHash: (await import("node:crypto"))
        .createHash("sha256")
        .update(INSTALL_TOKEN)
        .digest("hex"),
      installationAuthorizationExpiresAt: new Date(clock.now().getTime() + 600_000),
      installationAuthorizationCreatedBy: OWNER_ID,
      installationAuthorizationGatewayId: GATEWAY_ID,
    }),
  );
  const cfgMissingKeySvc = createRouterEnrollmentService({
    ...baseDeps,
    repository: cfgRepo,
    credentialEncryptionKey: null,
  });
  await assert.rejects(
    () => cfgMissingKeySvc.createInstallationConfiguration({
      routerId: ROUTER_ID,
      authorization: INSTALL_TOKEN,
      ipAddress: "127.0.0.1",
    }),
    (err) => err.status === 503 && /ACCESS_CREDENTIAL_ENCRYPTION_KEY/i.test(err.message),
  );

  // Valid key -> 60-minute handoff TTL (not 15 minutes), cleared automatically once expired
  const okRepo = createMemoryEnrollmentRepo(makeRouterDoc({ registrationStatus: "unregistered" }));
  let seq = 0;
  const issued = [];
  const okSvc = createRouterEnrollmentService({
    ...baseDeps,
    repository: okRepo,
    credentialEncryptionKey: ENC_KEY,
    generateToken: () => {
      const tok = Buffer.alloc(32, 40 + seq++).toString("base64url");
      issued.push(tok);
      return tok;
    },
  });
  await okSvc.createInstallationScript({ routerId: ROUTER_ID, actor, ipAddress: "127.0.0.1", mode: "fresh-xlink" });
  await okSvc.createInstallationConfiguration({
    routerId: ROUTER_ID,
    authorization: issued[0],
    ipAddress: "127.0.0.1",
  });
  const storedExpiryMs = new Date(okRepo.getDoc().pendingApiCredentialHandoff.expiresAt).getTime();
  assert.equal(storedExpiryMs - clock.now().getTime(), 60 * 60 * 1000);

  // Still claimable at +30m (would have been lost under old 15m TTL)
  clock.advanceMs(30 * 60 * 1000);
  const midStatus = await okSvc.getOnboardingStatus({ routerId: ROUTER_ID, actor });
  assert.equal(midStatus.apiCredentialHandoff.available, true);

  // After +61m -> unavailable AND expired encrypted payload cleared
  clock.advanceMs(31 * 60 * 1000);
  const expiredStatus = await okSvc.getOnboardingStatus({ routerId: ROUTER_ID, actor });
  assert.equal(expiredStatus.apiCredentialHandoff.available, false);
  assert.deepEqual(okRepo.getClearedExpired(), [ROUTER_ID]);
  assert.equal(okRepo.getDoc().pendingApiCredentialHandoff, undefined);
});

test("D3 Fix 2: stale proxy health clears manageable/hardwareVerified, and fresh proxy auth clears stale TLS warning", async () => {
  const clock = createClock();
  const proxyHealthStore = createProxyHealthStore({ now: clock.now });
  const repo = createMemoryEnrollmentRepo(makeRouterDoc());
  const svc = createRouterEnrollmentService({
    repository: repo,
    userRepository: { findBusinessOwner: async () => ({ _id: OWNER_ID }) },
    auditRepository: { create: async () => {} },
    routerGatewayService: {
      getProvisioningStatus: async () => ({ status: "available", lastAgentHeartbeatAt: clock.now().toISOString() }),
      getInstallationConfiguration: async () => gatewaySettings,
      getRouterRegistration: async () => ({
        registration: {
          active: true,
          status: "connected",
          provisioningStatus: "provisioned",
          routerIdentity: ROUTER_IDENTITY,
          tunnelAddress: "10.89.0.10",
          lastHandshakeAt: clock.now().toISOString(),
        },
      }),
    },
    proxyHealthStore,
    credentialEncryptionKey: ENC_KEY,
    installationApiUrl: "https://api.xlink.test",
    now: clock.now,
  });
  const actor = { id: OWNER_ID, role: "owner" };

  proxyHealthStore.recordPoll({
    gatewayId: GATEWAY_ID,
    routerHealth: [
      {
        routerId: ROUTER_ID,
        tunnelAddress: "10.89.0.10",
        managementConnectionStatus: "connected",
        routerOsStatus: "authenticated",
        lastCheckedAt: clock.now().toISOString(),
      },
    ],
  });

  // Fresh poll + authenticated -> manageable: true AND stale TLS warning cleared
  const live = await svc.getOnboardingStatus({ routerId: ROUTER_ID, actor });
  assert.equal(live.overallState, "manageable");
  assert.equal(live.manageable, true);
  assert.equal(live.hardwareVerified, true);
  assert.equal(live.stages.managementProxy.routerHealthFresh, true);
  assert.equal(live.stages.routerBootstrap.tlsActivation, null);

  // Proxy stops polling for 2 minutes while WireGuard handshake stays up -> NOT manageable!
  clock.advanceMs(120_000);
  const deadProxy = await svc.getOnboardingStatus({ routerId: ROUTER_ID, actor });
  assert.equal(deadProxy.overallState, "awaiting_management_proxy");
  assert.equal(deadProxy.manageable, false);
  assert.equal(deadProxy.hardwareVerified, false);
  assert.equal(deadProxy.stages.managementProxy.proxyOnline, false);
  assert.equal(deadProxy.stages.managementProxy.routerHealthFresh, false);

  // Proxy comes back online, omitting this router in routerHealth -> still NOT manageable (stale routerHealth)
  proxyHealthStore.recordPoll({ gatewayId: GATEWAY_ID, routerHealth: [] });
  const staleRouter = await svc.getOnboardingStatus({ routerId: ROUTER_ID, actor });
  assert.equal(staleRouter.overallState, "awaiting_router_auth");
  assert.equal(staleRouter.manageable, false);
  assert.equal(staleRouter.hardwareVerified, false);
  assert.equal(staleRouter.stages.managementProxy.proxyOnline, true);
  assert.equal(staleRouter.stages.managementProxy.routerHealthFresh, false);

  // Proxy reports certificate_error -> TLS warning reappears
  proxyHealthStore.recordPoll({
    gatewayId: GATEWAY_ID,
    routerHealth: [
      {
        routerId: ROUTER_ID,
        tunnelAddress: "10.89.0.10",
        managementConnectionStatus: "connected",
        routerOsStatus: "certificate_error",
        lastCheckedAt: clock.now().toISOString(),
      },
    ],
  });
  const certBroken = await svc.getOnboardingStatus({ routerId: ROUTER_ID, actor });
  assert.equal(certBroken.manageable, false);
  assert.ok(certBroken.stages.routerBootstrap.tlsActivation);

  // vpsProxyConnector also rejects stale routerHealth even when proxyStatus.online is true
  const connector = createVpsProxyConnector({
    gatewayId: GATEWAY_ID,
    routerId: ROUTER_ID,
    payloadSecret: ENC_KEY,
    commandRepository: createMemoryDurableCommandRepository({ now: clock.now }),
    proxyHealthStore: {
      getProxyStatus: async () => ({ online: true }),
      getRouterHealth: async () => ({
        managementConnectionStatus: "connected",
        routerOsStatus: "authenticated",
        reportedAt: new Date(clock.now().getTime() - 120_000).toISOString(),
      }),
    },
    resolveGatewayRegistration: async () => ({
      active: true,
      status: "connected",
      provisioningStatus: "provisioned",
      routerIdentity: ROUTER_IDENTITY,
      tunnelAddress: "10.89.0.10",
    }),
    now: clock.now,
  });
  const readiness = await connector.testConnection();
  assert.equal(readiness.connected, false);
  assert.equal(readiness.diagnosticCode, "ROUTER_HEALTH_STALE");
});

test("D3 Fix 3 & 8: proxy validates payloadSecret at startup, handles bad AAD/siteId without stalling pollOnce, and uses probeHealth()", async () => {
  // Startup secret validation
  assert.throws(
    () =>
      createVpsManagementProxyAgent({
        backendUrl: "https://api.xlink.test",
        gatewayId: GATEWAY_ID,
        proxySharedSecret: PROXY_SECRET,
        caFile: "/etc/xlink/ca/ca.crt",
        enforceStrictTls: true,
        payloadSecret: "short",
      }),
    /ACCESS_CREDENTIAL_ENCRYPTION_KEY/i,
  );

  const reported = [];
  let probeCalled = 0;
  let statusCalled = 0;
  const badCommand = {
    commandId: "cmd-bad-site",
    routerId: ROUTER_ID,
    routerIdentity: ROUTER_IDENTITY,
    tunnelAddress: "10.89.0.10",
    operation: "disableHotspotUser",
    encryptedPayload: encryptOperationPayload(
      { username: "alice" },
      ENC_KEY,
      { siteId: "wrong-site", routerId: ROUTER_ID, commandId: "cmd-bad-site", operation: "disableHotspotUser" },
    ),
  };
  const goodCommand = {
    commandId: "cmd-good-site",
    routerId: ROUTER_ID,
    routerIdentity: ROUTER_IDENTITY,
    tunnelAddress: "10.89.0.10",
    operation: "disableHotspotUser",
    encryptedPayload: encryptOperationPayload(
      { username: "bob" },
      ENC_KEY,
      { siteId: "d3-site", routerId: ROUTER_ID, commandId: "cmd-good-site", operation: "disableHotspotUser" },
    ),
  };

  const agent = createVpsManagementProxyAgent({
    backendUrl: "https://api.xlink.test",
    gatewayId: GATEWAY_ID,
    proxySharedSecret: PROXY_SECRET,
    payloadSecret: ENC_KEY,
    siteId: "d3-site",
    loadSnapshotImpl: async () => ({
      gatewayId: GATEWAY_ID,
      updatedAt: new Date().toISOString(),
      peers: [
        {
          routerId: ROUTER_ID,
          routerIdentity: ROUTER_IDENTITY,
          tunnelAddress: "10.89.0.10",
          status: "connected",
          lastHandshakeSeconds: 100,
        },
      ],
    }),
    loadCredentialsImpl: async () =>
      new Map([[ROUTER_ID, { username: "xlink-api", password: "pw", port: 8443, wanInterface: "ether1", lanInterface: "bridgeLocal", hotspotServer: "hotspot1" }]]),
    createServiceImpl: () => ({
      probeHealth: async () => {
        probeCalled += 1;
        return { connected: true };
      },
      getRouterStatus: async () => {
        statusCalled += 1;
        return { connected: true };
      },
      disableHotspotUser: async (username) => ({ disabled: true, username }),
    }),
    fetchImpl: async (url, init) => {
      const pathname = new URL(url).pathname;
      if (pathname.endsWith("/poll")) {
        return new Response(JSON.stringify({ commands: [badCommand, goodCommand] }), { status: 200 });
      }
      reported.push({ pathname, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  const pollSummary = await agent.pollOnce();
  assert.equal(probeCalled, 1, "Proxy must prefer lightweight probeHealth().");
  assert.equal(statusCalled, 0);
  assert.equal(pollSummary.commandsProcessed, 2);
  assert.equal(reported[0].body.status, "failed");
  assert.equal(reported[0].body.errorCode, "payload_decryption_failed");
  assert.equal(reported[1].body.status, "succeeded");
  assert.equal(reported[1].body.result.username, "bob");

  // Blank router: probeHealth() skips /rest/ip/hotspot, getRouterStatus() tolerates 404 on /rest/ip/hotspot
  const requestedPaths = [];
  const blankService = createMikroTikService({
    host: "10.89.0.10",
    port: "8443",
    username: "xlink-api",
    password: "pw",
    useTls: true,
    fetchImpl: async (url) => {
      const p = new URL(url).pathname;
      requestedPaths.push(p);
      if (p === "/rest/system/resource") return new Response(JSON.stringify({ version: "7.25.2", "board-name": "RB760iGS" }), { status: 200 });
      if (p === "/rest/system/identity") return new Response(JSON.stringify({ name: "XLINK-HEX" }), { status: 200 });
      if (p === "/rest/interface") return new Response(JSON.stringify([{ name: "ether1", running: "true" }]), { status: 200 });
      if (p === "/rest/ip/hotspot") return new Response("not found", { status: 404 });
      return new Response("{}", { status: 200 });
    },
  });
  const probed = await blankService.probeHealth();
  assert.equal(probed.connected, true);
  assert.equal(requestedPaths.includes("/rest/ip/hotspot"), false);
  const fullStatus = await blankService.getRouterStatus();
  assert.equal(fullStatus.connected, true);
  assert.equal(fullStatus.hotspotServerStatus, "not-configured");
});

test("D3 Fix 5 & 6: aligned leases/batch=2 and real queued executePending, reconcileOperation, and retryOperation (no 503 placeholder)", async () => {
  assert.equal(DEFAULT_PROXY_BATCH_LIMIT, 2);
  assert.equal(DEFAULT_PROXY_LEASE_DURATION_MS, 75_000);
  assert.equal(DEFAULT_PROXY_COMMAND_TTL_MS, 90_000);
  assert.equal(DEFAULT_PROXY_WAIT_TIMEOUT_MS, 90_000);

  const clock = createClock();
  const cmdRepo = createMemoryDurableCommandRepository({ now: clock.now });
  const nonces = new Set();
  const nonceRepository = {
    async consume(scope, nonce) {
      const key = `${scope}:${nonce}`;
      if (nonces.has(key)) {
        const err = new Error("dup");
        err.code = 11000;
        throw err;
      }
      nonces.add(key);
    },
  };
  const app = express();
  app.use(
    "/api/router-gateway/management",
    createRawBodyJsonParser({ limit: "64kb" }),
    createGatewayProxyTransportRouter({
      gatewayId: GATEWAY_ID,
      sharedSecret: PROXY_SECRET,
      commandRepository: cmdRepo,
      nonceRepository,
      now: clock.now,
    }),
  );

  // Batch limit check: enqueue 4 commands, poll claims only 2 with 75s lease
  for (let i = 1; i <= 4; i += 1) {
    await cmdRepo.createIntent({
      commandId: `batch-${i}`,
      siteId: "d3-site",
      operation: "getRouterStatus",
      encryptedPayload: { iv: "a", authTag: "b", ciphertext: "c" },
      status: "queued",
      transport: "vps-proxy",
      routerId: ROUTER_ID,
      routerIdentity: ROUTER_IDENTITY,
      gatewayId: GATEWAY_ID,
      tunnelAddress: "10.89.0.10",
      expiresAt: new Date(clock.now().getTime() + DEFAULT_PROXY_COMMAND_TTL_MS),
      purgeAt: new Date(clock.now().getTime() + 86_400_000),
    });
  }
  const signedPoll = signGatewayProxyRequest({
    secret: PROXY_SECRET,
    gatewayId: GATEWAY_ID,
    method: "POST",
    path: "/api/router-gateway/management/poll",
    body: { gatewayId: GATEWAY_ID, routerHealth: [] },
    timestamp: clock.now().getTime(),
  });
  const pollRes = await request(app)
    .post("/api/router-gateway/management/poll")
    .set(signedPoll.headers)
    .send(signedPoll.body)
    .expect(200);
  assert.equal(pollRes.body.commands.length, 2);
  assert.equal(
    new Date(pollRes.body.commands[0].leaseExpiresAt).getTime() - clock.now().getTime(),
    DEFAULT_PROXY_LEASE_DURATION_MS,
  );

  // Real queued coordinator end-to-end: activate -> uncertain -> reconcile (not_found_retryable) -> retry (succeeded)
  const queueRepo = createMemoryDurableCommandRepository({ now: clock.now });
  const connector = createVpsProxyConnector({
    gatewayId: GATEWAY_ID,
    routerId: ROUTER_ID,
    siteId: "d3-site",
    payloadSecret: ENC_KEY,
    commandRepository: queueRepo,
    proxyHealthStore: createProxyHealthStore({ now: clock.now }),
    resolveGatewayRegistration: async () => ({
      active: true,
      status: "connected",
      provisioningStatus: "provisioned",
      routerIdentity: ROUTER_IDENTITY,
      tunnelAddress: "10.89.0.10",
    }),
    waitTimeoutMs: 400,
    pollIntervalMs: 10,
    now: clock.now,
  });
  const coordinator = connector.getOperationCoordinator();
  const manager = createSingleRouterManager({
    connector,
    routerId: ROUTER_ID,
    mode: "vps-proxy",
    operationCoordinator: coordinator,
    resolveRouter: async () => makeRouterDoc(),
  });

  // 1) Enqueue an uncertain non-idempotent activation and verify unsafe retry is blocked
  const uncertainEnqueue = await coordinator.enqueueIntent({
    commandId: "act-uncertain-1",
    operation: "activateHotspotUser",
    payload: { username: "cust1", password: "secret", profile: "default", limitUptime: "1h" },
    routerId: ROUTER_ID,
    sourceType: "transaction",
    sourceId: "tx-1",
  });
  assert.equal(uncertainEnqueue.created, true);
  await queueRepo.claim("act-uncertain-1", { routerId: ROUTER_ID, nowDate: clock.now() });
  await queueRepo.complete("act-uncertain-1", {
    routerId: ROUTER_ID,
    status: "uncertain",
    uncertain: true,
    errorCode: "timeout",
    reconciliationStatus: "pending",
    nowDate: clock.now(),
  });
  const blockedRetry = await coordinator.retryOperation("act-uncertain-1");
  assert.equal(blockedRetry.ok, false);
  assert.equal(blockedRetry.errorCode, "unsafe_retry_blocked");

  // Helper that simulates the VPS proxy claiming and completing the next queued command asynchronously
  async function simulateProxyCompletion(responder) {
    for (let i = 0; i < 40; i += 1) {
      const claimed = await queueRepo.claimForGateway({ gatewayId: GATEWAY_ID, nowDate: clock.now(), limit: 1 });
      if (claimed.length > 0) {
        const cmd = claimed[0];
        const outcome = responder(cmd);
        await queueRepo.complete(cmd.commandId, {
          routerId: cmd.routerId,
          routerIdentity: cmd.routerIdentity,
          gatewayId: GATEWAY_ID,
          ...outcome,
          nowDate: clock.now(),
        });
        return cmd;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("Proxy simulator never observed a queued command.");
  }

  // 2) Reconcile via real queued findHotspotUser returning null -> not_found_retryable
  const [reconciledNotFound, probeCmd1] = await Promise.all([
    coordinator.reconcileOperation("act-uncertain-1", { routerId: ROUTER_ID }),
    simulateProxyCompletion(() => ({ status: "succeeded", result: null })),
  ]);
  assert.equal(probeCmd1.operation, "findHotspotUser");
  assert.equal(reconciledNotFound.ok, true);
  assert.equal(reconciledNotFound.outcome, "not_found_retryable");

  // 3) Retry now succeeds through manager.activate / coordinator.retryOperation
  const [retried, retryCmd] = await Promise.all([
    coordinator.retryOperation("act-uncertain-1"),
    simulateProxyCompletion(() => ({ status: "succeeded", result: { id: "*1", username: "cust1", active: true } })),
  ]);
  assert.equal(retryCmd.operation, "activateHotspotUser");
  assert.equal(retryCmd.retryOfCommandId, "act-uncertain-1");
  assert.equal(retried.ok, true);
  assert.equal(retried.status, "succeeded");

  // 4) Full reconcile finding user already active -> found_succeeded
  await coordinator.enqueueIntent({
    commandId: "act-uncertain-2",
    operation: "activateHotspotUser",
    payload: { username: "cust2", password: "secret", profile: "default", limitUptime: "1h" },
    routerId: ROUTER_ID,
    sourceType: "transaction",
    sourceId: "tx-2",
  });
  await queueRepo.claim("act-uncertain-2", { routerId: ROUTER_ID, nowDate: clock.now() });
  await queueRepo.complete("act-uncertain-2", {
    routerId: ROUTER_ID,
    status: "uncertain",
    uncertain: true,
    errorCode: "timeout",
    reconciliationStatus: "pending",
    nowDate: clock.now(),
  });
  const [foundReconcile] = await Promise.all([
    manager.activate(
      { _id: "tx-2", routerId: ROUTER_ID, packageId: "p1", packageSnapshot: { durationSeconds: 3600 } },
      { username: "cust2", password: "secret" },
    ),
    simulateProxyCompletion(() => ({ status: "succeeded", result: { ".id": "*2", name: "cust2" } })),
  ]);
  assert.equal(foundReconcile.active, true);
  assert.equal(foundReconcile.reconciled, true);

  // Confirm server/index.js wires operationCoordinator in vps-proxy mode
  const indexSrc = await readFile("server/index.js", "utf8");
  assert.match(indexSrc, /operationCoordinator:\s*effectiveVpsProxyModeEnabled\s*\?\s*mikroTik\.getOperationCoordinator\(\)\s*:\s*undefined/);
  assert.match(indexSrc, /siteId:\s*config\.routerGatewayProxySiteId/);
});

test("D3 Fix 4, 7, 9 & 10: systemd units, unified TLS instructions, env config, and Stage 6 JSON escaping", async () => {
  const gwUnit = await readFile("deploy/systemd/xlink-gateway-agent.service", "utf8");
  const proxyUnit = await readFile("deploy/systemd/xlink-management-proxy.service", "utf8");
  assert.match(gwUnit, /StateDirectory=xlink-gateway xlink-gateway-public/);
  assert.match(gwUnit, /StateDirectoryMode=0750/);
  assert.match(gwUnit, /ROUTER_GATEWAY_WG_BINARY:-?\/usr\/bin\/wg/);
  assert.match(gwUnit, /ExecStartPre=\/usr\/bin\/chmod 0700 \/var\/lib\/xlink-gateway/);
  assert.match(proxyUnit, /StateDirectory=xlink-proxy/);
  assert.match(proxyUnit, /StateDirectoryMode=0700/);
  assert.match(proxyUnit, /AssertPathIsDirectory=\/var\/lib\/xlink-gateway-public/);
  assert.match(proxyUnit, /AssertPathIsDirectory=\/etc\/xlink\/ca/);
  assert.match(proxyUnit, /ReadOnlyPaths=-\/var\/lib\/xlink-gateway-public -\/etc\/xlink\/ca/);
  assert.match(proxyUnit, /InaccessiblePaths=-\/var\/lib\/xlink-gateway/);

  const script = createFreshXlinkRouterConfiguration({
    apiUrl: "https://api.xlink.test",
    routerId: ROUTER_ID,
    token: INSTALL_TOKEN,
    verificationToken: VERIFY_TOKEN,
    gatewaySettings,
    apiPassword: "TestBootstrapPassword123",
  });
  const tlsInfo = formatRouterTlsActivationInstructions({
    routerId: ROUTER_ID,
    tunnelAddress: "10.89.0.10",
    gatewayTunnelAddress: "10.89.0.1",
  });
  // Unified .crt/.key instructions (no stale .pem mismatch)
  assert.equal(script.includes(".pem"), false);
  assert.match(script, /\.crt/);
  assert.match(script, /\.key/);
  assert.match(script, /CN=/);
  assert.match(script, /\/file\/remove/);
  assert.equal(tlsInfo.commonName, "10.89.0.10");
  assert.deepEqual(tlsInfo.certificateFiles, ["xlink-router-tls.crt", "xlink-router-tls.key"]);
  assert.ok(tlsInfo.routerOsCommands.some((line) => line.includes("/file/remove xlink-router-tls.key")));

  // Stage 6 JSON control-character escaping
  assert.match(script, /\\r/);
  assert.match(script, /\\n/);
  assert.match(script, /\\t/);
  assert.match(script, /\\b/);
  assert.match(script, /\\f/);

  // Env & config consistency
  const configSrc = await readFile("server/config.js", "utf8");
  const envExample = await readFile(".env.example", "utf8");
  assert.match(configSrc, /routerGatewayProxySiteId/);
  assert.equal(configSrc.includes("routerGatewayPeerSnapshotPath"), false);
  assert.match(envExample, /^ROUTER_GATEWAY_PROXY_SITE_ID=/m);
  assert.match(envExample, /^ROUTER_GATEWAY_WG_BINARY=/m);
});
