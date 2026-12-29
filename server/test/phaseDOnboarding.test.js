import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import express from "express";
import request from "supertest";
import {
  createDurableOperationCoordinator,
  createMemoryDurableCommandRepository,
} from "../durableRouterOperations.js";
import { createSanitizedPeerSnapshotWriter } from "../gatewayAgent.js";
import {
  createGatewayProxyTransportRouter,
  createProxyHealthStore,
  createRawBodyJsonParser,
  signGatewayProxyRequest,
} from "../gatewayProxyTransport.js";
import {
  createRouterEnrollmentRouter,
  createRouterEnrollmentService,
} from "../routerEnrollment.js";
import { createFreshXlinkRouterConfiguration } from "../routerInstallationScript.js";
import {
  computeAdaptivePollDelayMs,
  createVpsManagementProxyAgent,
  loadRouterCredentialStore,
  loadSanitizedPeerSnapshot,
} from "../vpsManagementProxyAgent.js";

const ROUTER_ID = "607f1f77bcf86cd799439011";
const OTHER_ROUTER_ID = "607f1f77bcf86cd799439099";
const OWNER_ID = "507f1f77bcf86cd799439011";
const ROUTER_IDENTITY = "11111111-2222-4333-8444-555555555555";
const GATEWAY_ID = "edge-gw-d1";
const PROXY_SECRET = "phase-d-dedicated-proxy-hmac-secret-32chars-min";
const PAYLOAD_SECRET = "phase-d-payload-encryption-secret-32chars-min";
const GATEWAY_PUBLIC_KEY = Buffer.alloc(32, 9).toString("base64");
const DEVICE_PUBLIC_KEY = Buffer.alloc(32, 5).toString("base64");
const INSTALL_TOKEN = Buffer.alloc(32, 7).toString("base64url");
const VERIFY_TOKEN = Buffer.alloc(32, 11).toString("base64url");
const API_PASSWORD = "FreshBootstrapPass_2026_x";

const gatewaySettings = {
  gatewayId: GATEWAY_ID,
  tunnelCidr: "10.89.0.0/24",
  publicKey: GATEWAY_PUBLIC_KEY,
  gatewayTunnelAddress: "10.89.0.1",
  endpointAddress: "203.0.113.8",
  endpointPort: 51820,
};

function createClock(startIso = "2026-12-24T00:00:00.000Z") {
  let ms = new Date(startIso).getTime();
  return {
    now: () => new Date(ms),
    advanceMs(delta) {
      ms += delta;
      return new Date(ms);
    },
  };
}

function createInMemoryEnrollmentRepo(initialRouter) {
  let doc = structuredClone(initialRouter);
  return {
    getDoc: () => doc,
    async findRouterById(id) {
      return id.toLowerCase() === String(doc._id).toLowerCase() ? structuredClone(doc) : null;
    },
    async assignOwnerIfMissing({ ownerId }) {
      if (!doc.ownerId) doc.ownerId = ownerId;
      return structuredClone(doc);
    },
    async issueToken(input) {
      doc = {
        ...doc,
        registrationStatus: input.allowRegistered ? "registered" : "pending",
        enrollmentTokenHash: input.tokenHash,
        enrollmentCreatedAt: input.createdAt,
        enrollmentExpiresAt: input.expiresAt,
        enrollmentPurpose: input.purpose,
        enrollmentCreatedBy: input.actorId,
        enrollmentGatewayId: input.gatewayId ?? null,
      };
      return structuredClone(doc);
    },
    async issueInstallationAuthorization(input) {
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
    async issueVerificationToken({ routerId, tokenHash, expiresAt }) {
      if (routerId.toLowerCase() !== String(doc._id).toLowerCase()) return null;
      doc = {
        ...doc,
        verificationTokenHash: tokenHash,
        verificationTokenExpiresAt: expiresAt,
      };
      return structuredClone(doc);
    },
    async consumeVerificationToken({ routerId, tokenHash, verifiedAt, report }) {
      if (
        routerId.toLowerCase() !== String(doc._id).toLowerCase() ||
        doc.verificationTokenHash !== tokenHash ||
        !doc.verificationTokenExpiresAt ||
        new Date(doc.verificationTokenExpiresAt) <= verifiedAt
      ) {
        return null;
      }
      doc = {
        ...doc,
        bootstrapVerifiedAt: verifiedAt,
        bootstrapReport: report,
      };
      delete doc.verificationTokenHash;
      delete doc.verificationTokenExpiresAt;
      return structuredClone(doc);
    },
    async storeApiCredentialHandoff({ handoff }) {
      doc = { ...doc, pendingApiCredentialHandoff: structuredClone(handoff) };
      return structuredClone(doc);
    },
    async findByInstallationAuthorizationHash(tokenHash) {
      return doc.installationAuthorizationHash === tokenHash ? structuredClone(doc) : null;
    },
    async findByEnrollmentTokenHash(tokenHash) {
      return doc.enrollmentTokenHash === tokenHash ? structuredClone(doc) : null;
    },
    async redeem({ tokenHash, devicePublicKey, registeredAt }) {
      if (doc.enrollmentTokenHash !== tokenHash || doc.registrationStatus !== "pending") return null;
      doc = {
        ...doc,
        registrationStatus: "registered",
        registeredAt,
        devicePublicKey,
      };
      return structuredClone(doc);
    },
    async findByDevicePublicKey(key) {
      return doc.devicePublicKey === key ? { _id: doc._id } : null;
    },
    async revokeInstallationAuthorization() {
      delete doc.installationAuthorizationHash;
      delete doc.installationAuthorizationExpiresAt;
      return structuredClone(doc);
    },
    async revokeToken() {
      delete doc.enrollmentTokenHash;
      return structuredClone(doc);
    },
    async revokePendingForDisabledRouter() {
      return [];
    },
  };
}

test("Phase D script: fresh XLINK-only RouterOS 7.25.2 script configures WireGuard, least-privilege API, www-ssl:8443, firewall rule, and Stage 6 verify callback", () => {
  const script = createFreshXlinkRouterConfiguration({
    apiUrl: "https://api.xlink.test",
    routerId: ROUTER_ID,
    token: INSTALL_TOKEN,
    verificationToken: VERIFY_TOKEN,
    gatewaySettings,
    apiPassword: API_PASSWORD,
    setupProfile: { wifiVouchers: true },
  });

  assert.match(script, /RouterOS 7\.25\.2 FRESH Onboarding Script/);
  assert.match(script, /\/interface\/wireguard\/add name=\$xlinkInterfaceName/);
  assert.match(script, /persistent-keepalive=25s/);
  assert.match(script, /\/api\/router-enrollment\/redeem/);
  assert.match(script, /\/api\/router-enrollment\/verify/);
  assert.match(script, /check-certificate=yes/);
  assert.match(script, /xlink-api-group/);
  assert.match(script, /policy=rest-api,read,write,test,!sensitive/);
  assert.match(script, /\/ip\/service\/set www-ssl port=\$xlinkApiPort address=\(\$xlinkExpectedGatewayAddress \. "\/32"\)/);
  assert.match(script, /\/ip\/firewall\/filter\/add chain=input action=accept protocol=tcp in-interface=\$xlinkInterfaceName src-address=\(\$xlinkExpectedGatewayAddress \. "\/32"\) dst-port=\$xlinkApiPort/);
  assert.match(script, /\/ip\/service\/disable telnet/);
  assert.match(script, /\/ip\/service\/disable www/);
  assert.match(script, /\/ip\/hotspot\/walled-garden\/add/);
  assert.match(script, /will NOT mark this router online or manageable/i);
  assert.doesNotMatch(script, /private-key\s*=/i);
  assert.doesNotMatch(script, /check-certificate=no/i);

  assert.throws(
    () =>
      createFreshXlinkRouterConfiguration({
        apiUrl: "https://api.xlink.test",
        routerId: ROUTER_ID,
        token: INSTALL_TOKEN,
        verificationToken: VERIFY_TOKEN,
        gatewaySettings,
        apiPassword: 'bad"password$1234',
      }),
    /bootstrap password is invalid/i,
  );
});

test("Phase D onboarding: verify callback consumes token once and status stays unverified until BOTH handshake and proxy auth succeed", async () => {
  const clock = createClock();
  const repo = createInMemoryEnrollmentRepo({
    _id: ROUTER_ID,
    ownerId: OWNER_ID,
    displayName: "Lab hEX S",
    vendor: "mikrotik",
    deviceModel: "RB760iGS",
    firmwareVersion: "7.25.2",
    enabled: true,
    registrationStatus: "unregistered",
    setupProfile: { wifiVouchers: true },
  });

  let gatewayAgentStatus = "unavailable";
  let registrationState = null;
  const proxyHealthStore = createProxyHealthStore({ now: clock.now });
  const routerGatewayService = {
    async getProvisioningStatus() {
      return { status: gatewayAgentStatus, reason: gatewayAgentStatus === "available" ? "OK" : "No heartbeat", lastAgentHeartbeatAt: null };
    },
    async getInstallationConfiguration() {
      return gatewaySettings;
    },
    async getRouterRegistration() {
      return { registration: registrationState };
    },
    async registerRouter() {
      registrationState = {
        active: true,
        status: "pending",
        provisioningStatus: "not_requested",
        routerIdentity: ROUTER_IDENTITY,
        tunnelAddress: "10.89.0.10",
        lastHandshakeAt: null,
      };
      return { registration: registrationState };
    },
    async requestProvisioning() {
      registrationState = { ...registrationState, provisioningStatus: "queued" };
      return { registration: registrationState };
    },
  };

  let tokenCounter = 0;
  const issuedTokens = [];
  const service = createRouterEnrollmentService({
    repository: repo,
    userRepository: { async findBusinessOwner() { return { _id: OWNER_ID }; } },
    auditRepository: { async create() {} },
    routerGatewayService,
    proxyHealthStore,
    credentialEncryptionKey: "phase-d-onboarding-encryption-key-32chars",
    installationApiUrl: "https://api.xlink.test",
    now: clock.now,
    generateToken: () => {
      const value = Buffer.alloc(32, 20 + tokenCounter++).toString("base64url");
      issuedTokens.push(value);
      return value;
    },
  });
  const actor = { id: OWNER_ID, role: "owner" };

  // 1. Gateway offline -> truthful awaiting_gateway_agent state
  const initialStatus = await service.getOnboardingStatus({ routerId: ROUTER_ID, actor });
  assert.equal(initialStatus.overallState, "awaiting_gateway_agent");
  assert.equal(initialStatus.manageable, false);
  assert.equal(initialStatus.hardwareVerified, false);

  // 2. Gateway online -> generate fresh-xlink script -> download .rsc
  gatewayAgentStatus = "available";
  const generated = await service.createInstallationScript({
    routerId: ROUTER_ID,
    actor,
    ipAddress: "127.0.0.1",
    mode: "fresh-xlink",
  });
  assert.equal(generated.mode, "fresh-xlink");
  const authToken = issuedTokens[0];
  const rsc = await service.createInstallationConfiguration({
    routerId: ROUTER_ID,
    authorization: authToken,
    ipAddress: "127.0.0.1",
  });
  assert.match(rsc, /FRESH Onboarding Script/);
  const enrollToken = issuedTokens[1];
  const verifyToken = issuedTokens[2];

  // Ensure generated API password is NOT persisted in DB record
  assert.equal("apiPassword" in repo.getDoc(), false);

  // 3. Redeem enrollment
  const redeemed = await service.redeem({
    token: enrollToken,
    devicePublicKey: DEVICE_PUBLIC_KEY,
    ipAddress: "127.0.0.1",
  });
  assert.equal(redeemed.registrationStatus, "registered");
  assert.equal(redeemed.gateway.tunnelAddress, "10.89.0.10");

  // 4. Mount /api/router-enrollment/verify route and test one-time verification callback
  const app = express();
  app.use(express.json());
  app.use("/api/router-enrollment", createRouterEnrollmentRouter({ service }));

  const verifyPayload = {
    routerId: ROUTER_ID,
    token: verifyToken,
    boardName: "RB760iGS",
    architecture: "mmips",
    routerOsVersion: "7.25.2 (stable)",
    tunnelAddress: "10.89.0.10",
    apiPort: 8443,
    apiServiceEnabled: true,
    firewallRuleInstalled: true,
  };

  // Wrong routerId rejected
  await request(app)
    .post("/api/router-enrollment/verify")
    .send({ ...verifyPayload, routerId: OTHER_ROUTER_ID })
    .expect(401);

  // Valid verify accepted but manageable MUST remain false
  const verifyRes = await request(app)
    .post("/api/router-enrollment/verify")
    .send(verifyPayload)
    .expect(200);
  assert.equal(verifyRes.body.ok, true);
  assert.equal(verifyRes.body.manageable, false);

  // Replay rejected
  await request(app)
    .post("/api/router-enrollment/verify")
    .send(verifyPayload)
    .expect(401);

  // 5. Handshake verified, proxy still offline -> awaiting_management_proxy (manageable: false!)
  registrationState = {
    ...registrationState,
    provisioningStatus: "provisioned",
    status: "connected",
    lastHandshakeAt: clock.now().toISOString(),
  };
  const handshakeOnly = await service.getOnboardingStatus({ routerId: ROUTER_ID, actor });
  assert.equal(handshakeOnly.stages.routerBootstrap.reported, true);
  assert.equal(handshakeOnly.stages.routerBootstrap.report.boardName, "RB760iGS");
  assert.equal(handshakeOnly.overallState, "awaiting_management_proxy");
  assert.equal(handshakeOnly.manageable, false);
  assert.equal(handshakeOnly.hardwareVerified, false);

  // 6. Proxy online + RouterOS REST authenticated -> manageable: true, hardwareVerified: true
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
  const fullyVerified = await service.getOnboardingStatus({ routerId: ROUTER_ID, actor });
  assert.equal(fullyVerified.overallState, "manageable");
  assert.equal(fullyVerified.manageable, true);
  assert.equal(fullyVerified.hardwareVerified, true);
});

test("Phase D snapshot & credentials: sanitized peer snapshot omits keys and credential loader enforces 0600", async () => {
  const dir = await mkdtemp(join(tmpdir(), "xlink-phase-d-"));
  try {
    const snapshotPath = join(dir, "peers-snapshot.json");
    const writer = createSanitizedPeerSnapshotWriter({ filePath: snapshotPath, mode: 0o644 });
    await writer.write({
      gatewayId: GATEWAY_ID,
      interfaceName: "wg0",
      peers: [
        {
          routerIdentity: ROUTER_IDENTITY,
          tunnelAddress: "10.89.0.10",
          publicKey: DEVICE_PUBLIC_KEY, // Must be stripped!
          latestHandshakeSeconds: 1_760_000_000,
        },
      ],
      peerDirectory: [
        {
          routerId: ROUTER_ID,
          routerIdentity: ROUTER_IDENTITY,
          tunnelAddress: "10.89.0.10",
          status: "connected",
        },
      ],
    });
    const raw = await readFile(snapshotPath, "utf8");
    assert.equal(raw.includes(DEVICE_PUBLIC_KEY), false, "Snapshot must never expose WireGuard public keys.");
    const loaded = await loadSanitizedPeerSnapshot(snapshotPath);
    assert.equal(loaded.peers.length, 1);
    assert.equal(loaded.peers[0].routerId, ROUTER_ID);

    const credPath = join(dir, "router-credentials.json");
    await writeFile(
      credPath,
      JSON.stringify({
        routers: {
          [ROUTER_ID]: { username: "xlink-api", password: API_PASSWORD, port: 8443 },
        },
      }),
      "utf8",
    );
    await chmod(credPath, 0o644);
    await assert.rejects(
      () => loadRouterCredentialStore(credPath, { enforcePermissions: true }),
      /0600/,
    );
    await chmod(credPath, 0o600);
    const creds = await loadRouterCredentialStore(credPath, { enforcePermissions: true });
    assert.equal(creds.get(ROUTER_ID).username, "xlink-api");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Phase D proxy transport: adaptive 15s jittered backoff, HMAC replay protection, claimForGateway, and late-result rejection", async () => {
  assert.equal(computeAdaptivePollDelayMs({ consecutiveFailures: 0 }), 15_000);
  const b1 = computeAdaptivePollDelayMs({ consecutiveFailures: 1, randomFn: () => 0.5 });
  const b5 = computeAdaptivePollDelayMs({ consecutiveFailures: 10, randomFn: () => 0.5 });
  assert.equal(b1, 22_500);
  assert.equal(b5, 60_000);

  const clock = createClock();
  const cmdRepo = createMemoryDurableCommandRepository({ now: clock.now });
  const nonces = new Set();
  const nonceRepository = {
    async consume(scope, nonce) {
      const key = `${scope}:${nonce}`;
      if (nonces.has(key)) {
        const err = new Error("duplicate");
        err.code = 11000;
        throw err;
      }
      nonces.add(key);
    },
  };
  const healthStore = createProxyHealthStore({ now: clock.now });
  const app = express();
  app.use(
    "/api/router-gateway/management",
    createRawBodyJsonParser(),
    createGatewayProxyTransportRouter({
      gatewayId: GATEWAY_ID,
      sharedSecret: PROXY_SECRET,
      commandRepository: cmdRepo,
      nonceRepository,
      proxyHealthStore: healthStore,
      leaseDurationMs: 30_000,
      now: clock.now,
    }),
  );

  // Queue one vps-proxy command
  const coordinator = createDurableOperationCoordinator({
    repository: cmdRepo,
    proxy: { handleRequest: async () => ({ ok: true }) },
    payloadSecret: PAYLOAD_SECRET,
    gatewayId: GATEWAY_ID,
    transport: "vps-proxy",
    now: clock.now,
    generateCommandId: () => "d-cmd-1",
  });
  await coordinator.enqueueIntent({
    operation: "findHotspotUser",
    payload: { username: "xl_phase_d" },
    routerId: ROUTER_ID,
    routerIdentity: ROUTER_IDENTITY,
    tunnelAddress: "10.89.0.10",
    gatewayId: GATEWAY_ID,
  });

  // Invalid signature rejected
  await request(app)
    .post("/api/router-gateway/management/poll")
    .send({ gatewayId: GATEWAY_ID })
    .expect(401);

  // Valid signed poll claims command & updates health
  const pollBody = {
    gatewayId: GATEWAY_ID,
    pollIntervalMs: 15_000,
    routerHealth: [
      {
        routerId: ROUTER_ID,
        tunnelAddress: "10.89.0.10",
        managementConnectionStatus: "connected",
        routerOsStatus: "authenticated",
        lastCheckedAt: clock.now().toISOString(),
      },
    ],
  };
  const signedPoll = signGatewayProxyRequest({
    secret: PROXY_SECRET,
    gatewayId: GATEWAY_ID,
    method: "POST",
    path: "/api/router-gateway/management/poll",
    body: pollBody,
    timestamp: clock.now().getTime(),
  });
  const pollRes = await request(app)
    .post("/api/router-gateway/management/poll")
    .set(signedPoll.headers)
    .send(signedPoll.body)
    .expect(200);
  assert.equal(pollRes.body.commands.length, 1);
  assert.equal(pollRes.body.commands[0].commandId, "d-cmd-1");
  assert.equal(healthStore.getRouterHealth(ROUTER_ID).routerOsStatus, "authenticated");

  // Replay of exact signed poll rejected
  await request(app)
    .post("/api/router-gateway/management/poll")
    .set(signedPoll.headers)
    .send(signedPoll.body)
    .expect(401);

  // Wrong routerId on result submission rejected (403)
  const wrongBody = {
    gatewayId: GATEWAY_ID,
    routerId: OTHER_ROUTER_ID,
    routerIdentity: ROUTER_IDENTITY,
    status: "succeeded",
    result: null,
  };
  const signedWrong = signGatewayProxyRequest({
    secret: PROXY_SECRET,
    gatewayId: GATEWAY_ID,
    method: "POST",
    path: "/api/router-gateway/management/commands/d-cmd-1/result",
    body: wrongBody,
    timestamp: clock.now().getTime(),
  });
  await request(app)
    .post("/api/router-gateway/management/commands/d-cmd-1/result")
    .set(signedWrong.headers)
    .send(signedWrong.body)
    .expect(403);

  // Expire lease -> late result rejected (409)
  clock.advanceMs(35_000);
  const swept = await cmdRepo.sweepExpiredLeases({ nowDate: clock.now() });
  assert.equal(swept.swept, 1);
  const lateBody = {
    gatewayId: GATEWAY_ID,
    routerId: ROUTER_ID,
    routerIdentity: ROUTER_IDENTITY,
    status: "succeeded",
    result: null,
  };
  const signedLate = signGatewayProxyRequest({
    secret: PROXY_SECRET,
    gatewayId: GATEWAY_ID,
    method: "POST",
    path: "/api/router-gateway/management/commands/d-cmd-1/result",
    body: lateBody,
    timestamp: clock.now().getTime(),
  });
  await request(app)
    .post("/api/router-gateway/management/commands/d-cmd-1/result")
    .set(signedLate.headers)
    .send(signedLate.body)
    .expect(409);

  // VPS proxy daemon fail-closed when peer is missing from snapshot
  const calledIps = [];
  const daemon = createVpsManagementProxyAgent({
    backendUrl: "https://api.xlink.test",
    gatewayId: GATEWAY_ID,
    proxySharedSecret: PROXY_SECRET,
    loadSnapshotImpl: async () => ({ gatewayId: GATEWAY_ID, updatedAt: clock.now().toISOString(), peers: [] }),
    loadCredentialsImpl: async () => new Map([[ROUTER_ID, { username: "xlink-api", password: API_PASSWORD, port: 8443 }]]),
    createServiceImpl: (opts) => {
      calledIps.push(opts.host);
      return { getRouterStatus: async () => ({ connected: true }) };
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith("/poll")) {
        return new Response(JSON.stringify({
          nextPollMs: 15_000,
          commands: [{
            commandId: "d-unowned-1",
            routerId: ROUTER_ID,
            routerIdentity: ROUTER_IDENTITY,
            tunnelAddress: "10.89.0.10",
            operation: "findHotspotUser",
            payload: { username: "u1" },
          }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    now: clock.now,
  });
  const run = await daemon.pollOnce();
  assert.equal(calledIps.length, 0, "Proxy daemon must never dial an unverified peer.");
  assert.equal(run.results[0].status, "failed");
});
