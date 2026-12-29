import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import express from "express";
import request from "supertest";
import {
  createGatewayProxyTransportRouter,
  createMongoProxyHealthStore,
  createRawBodyJsonParser,
  signGatewayProxyRequest,
} from "../gatewayProxyTransport.js";
import {
  createSanitizedPeerSnapshotWriter,
  DEFAULT_PRIVATE_PEER_STATE_PATH,
  DEFAULT_SANITIZED_PEER_SNAPSHOT_PATH,
} from "../gatewayAgent.js";
import { createMemoryDurableCommandRepository } from "../durableRouterOperations.js";
import { createRouterEnrollmentService } from "../routerEnrollment.js";
import {
  createFreshXlinkRouterConfiguration,
  formatRouterTlsActivationInstructions,
} from "../routerInstallationScript.js";
import { createSingleRouterManager } from "../routerManagement.js";
import {
  createVpsManagementProxyAgent,
  loadSanitizedPeerSnapshot,
} from "../vpsManagementProxyAgent.js";
import { createVpsProxyConnector } from "../vpsProxyConnector.js";

const ROUTER_ID = "607f1f77bcf86cd799439011";
const OWNER_ID = "507f1f77bcf86cd799439011";
const ROUTER_IDENTITY = "11111111-2222-4333-8444-555555555555";
const GATEWAY_ID = "edge-gw-hardening";
const PROXY_SECRET = "hardening-dedicated-proxy-hmac-secret-32chars";
const ENC_KEY = "hardening-access-credential-encryption-32chars";
const GATEWAY_PUBLIC_KEY = Buffer.alloc(32, 9).toString("base64");
const DEVICE_PUBLIC_KEY = Buffer.alloc(32, 5).toString("base64");
const INSTALL_TOKEN = Buffer.alloc(32, 7).toString("base64url");
const VERIFY_TOKEN = Buffer.alloc(32, 11).toString("base64url");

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

function createFakeMongoModel() {
  const docs = new Map();
  const keyFor = (query) => {
    if (query.gatewayId !== undefined) return `gw:${query.gatewayId}`;
    if (query.routerId !== undefined) return `r:${String(query.routerId).toLowerCase()}`;
    return JSON.stringify(query);
  };
  return {
    docs,
    async findOneAndUpdate(query, update) {
      const key = keyFor(query);
      const current = docs.get(key) ?? { ...query };
      const next = { ...current, ...(update.$set ?? {}) };
      docs.set(key, next);
      return structuredClone(next);
    },
    findOne(query = {}) {
      const matches = [...docs.values()].filter((d) =>
        Object.entries(query).every(([k, v]) => String(d[k]).toLowerCase() === String(v).toLowerCase()),
      );
      let result = matches[0] ?? null;
      return {
        sort() {
          if (matches.length > 1) {
            matches.sort((a, b) => new Date(b.lastPollAt).getTime() - new Date(a.lastPollAt).getTime());
            result = matches[0];
          }
          return this;
        },
        lean: async () => (result ? structuredClone(result) : null),
      };
    },
  };
}

test("Blocker 1: sanitized snapshot uses separate directory, enforces 0750/0640, and blocks shared 0700 private dir or symlinks/world-writable", async () => {
  assert.notEqual(DEFAULT_PRIVATE_PEER_STATE_PATH, DEFAULT_SANITIZED_PEER_SNAPSHOT_PATH);
  assert.match(DEFAULT_SANITIZED_PEER_SNAPSHOT_PATH, /xlink-gateway-public/);

  assert.throws(
    () =>
      createSanitizedPeerSnapshotWriter({
        filePath: "/var/lib/xlink-gateway/peers-snapshot.json",
        privateStatePath: "/var/lib/xlink-gateway/peers.json",
      }),
    /must NOT share a directory/i,
  );

  const root = await mkdtemp(join(tmpdir(), "xlink-snap-"));
  try {
    const publicDir = join(root, "public");
    const snapPath = join(publicDir, "peers-snapshot.json");
    const writer = createSanitizedPeerSnapshotWriter({
      filePath: snapPath,
      privateStatePath: join(root, "private", "peers.json"),
    });
    await writer.write({
      gatewayId: GATEWAY_ID,
      interfaceName: "wg0",
      peers: [{ routerIdentity: ROUTER_IDENTITY, tunnelAddress: "10.89.0.10", latestHandshakeSeconds: 100 }],
      peerDirectory: [{ routerId: ROUTER_ID, routerIdentity: ROUTER_IDENTITY, status: "connected" }],
    });

    if (process.platform === "linux") {
      const dirMode = (await stat(publicDir)).mode & 0o777;
      const fileMode = (await stat(snapPath)).mode & 0o777;
      assert.equal(dirMode, 0o750);
      assert.equal(fileMode, 0o640);
    }

    const linkPath = join(root, "link.json");
    await symlink(snapPath, linkPath);
    await assert.rejects(() => loadSanitizedPeerSnapshot(linkPath), /regular file/i);

    await chmod(snapPath, 0o666);
    await assert.rejects(
      () => loadSanitizedPeerSnapshot(snapPath, { enforcePermissions: true }),
      /world-writable/i,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Blocker 2 & 3: one-time encrypted API credential handoff, zero plaintext in DB/status/audit, TLS activation commands, and strict CA guard", async () => {
  const clock = createClock();
  const auditEntries = [];
  let doc = {
    _id: ROUTER_ID,
    ownerId: OWNER_ID,
    displayName: "Lab hEX S",
    vendor: "mikrotik",
    deviceModel: "RB760iGS",
    firmwareVersion: "7.25.2",
    enabled: true,
    registrationStatus: "unregistered",
    setupProfile: { wifiVouchers: true },
  };
  const repo = {
    findRouterById: async (id) => (id.toLowerCase() === ROUTER_ID ? structuredClone(doc) : null),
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
    consumeVerificationToken: async ({ tokenHash, verifiedAt, report }) => {
      if (doc.verificationTokenHash !== tokenHash) return null;
      doc = { ...doc, bootstrapVerifiedAt: verifiedAt, bootstrapReport: report };
      delete doc.verificationTokenHash;
      delete doc.verificationTokenExpiresAt;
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
    findByInstallationAuthorizationHash: async (hash) =>
      doc.installationAuthorizationHash === hash ? structuredClone(doc) : null,
    findByEnrollmentTokenHash: async (hash) =>
      doc.enrollmentTokenHash === hash ? structuredClone(doc) : null,
    redeem: async ({ devicePublicKey, registeredAt }) => {
      doc = { ...doc, registrationStatus: "registered", devicePublicKey, registeredAt };
      return structuredClone(doc);
    },
    findByDevicePublicKey: async () => null,
    revokeInstallationAuthorization: async () => structuredClone(doc),
    revokeToken: async () => structuredClone(doc),
  };

  let tokenSeq = 0;
  const tokens = [];
  const service = createRouterEnrollmentService({
    repository: repo,
    userRepository: { findBusinessOwner: async () => ({ _id: OWNER_ID }) },
    auditRepository: { create: async (entry) => auditEntries.push(entry) },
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
    credentialEncryptionKey: ENC_KEY,
    installationApiUrl: "https://api.xlink.test",
    now: clock.now,
    generateToken: () => {
      const value = Buffer.alloc(32, 30 + tokenSeq++).toString("base64url");
      tokens.push(value);
      return value;
    },
  });
  const actor = { id: OWNER_ID, role: "owner" };

  await service.createInstallationScript({ routerId: ROUTER_ID, actor, ipAddress: "127.0.0.1", mode: "fresh-xlink" });
  const rsc = await service.createInstallationConfiguration({
    routerId: ROUTER_ID,
    authorization: tokens[0],
    ipAddress: "127.0.0.1",
  });

  // Stage 5 TLS two-phase instructions & Stage 6 JSON escaping present in script
  assert.match(rsc, /Stage 5 TLS STEP REQUIRED/);
  assert.match(rsc, /xlinkJsonEscape/);
  assert.match(rsc, /tlsCertificatePresent/);

  // Stored doc has encrypted payload only, never plaintext password
  const storedPayload = doc.pendingApiCredentialHandoff?.encryptedPayload;
  assert.ok(storedPayload?.ciphertext);
  assert.equal("password" in doc.pendingApiCredentialHandoff, false);

  // Onboarding status exposes availability boolean only (no password/ciphertext) + TLS commands
  const status = await service.getOnboardingStatus({ routerId: ROUTER_ID, actor });
  assert.equal(status.apiCredentialHandoff.available, true);
  assert.equal(JSON.stringify(status).includes(storedPayload.ciphertext), false);
  assert.equal(status.stages.routerBootstrap.tlsActivation.sanExtension, "subjectAltName=IP:10.89.0.10");

  // One-time claim returns decrypted credentials once, then rejects replay
  const claimed = await service.claimApiCredentialHandoff({ routerId: ROUTER_ID, actor, ipAddress: "127.0.0.1" });
  assert.equal(claimed.username, "xlink-api");
  assert.ok(claimed.password.length >= 16);
  assert.equal(rsc.includes(claimed.password), true);
  assert.equal(JSON.stringify(auditEntries).includes(claimed.password), false, "Audit log must never record API password.");
  await assert.rejects(
    () => service.claimApiCredentialHandoff({ routerId: ROUTER_ID, actor, ipAddress: "127.0.0.1" }),
    /No active one-time API credential handoff/i,
  );

  // Strict CA requirement on VPS proxy daemon
  assert.throws(
    () =>
      createVpsManagementProxyAgent({
        backendUrl: "https://api.xlink.test",
        gatewayId: GATEWAY_ID,
        proxySharedSecret: PROXY_SECRET,
        caFile: null,
        enforceStrictTls: true,
      }),
    /ROUTER_GATEWAY_PROXY_CA_FILE/i,
  );

  const tlsInfo = formatRouterTlsActivationInstructions({
    routerId: ROUTER_ID,
    tunnelAddress: "10.89.0.10",
    gatewayTunnelAddress: "10.89.0.1",
  });
  assert.ok(tlsInfo.routerOsCommands.some((line) => line.includes("disabled=no")));

  const scriptVerify = createFreshXlinkRouterConfiguration({
    apiUrl: "https://api.xlink.test",
    routerId: ROUTER_ID,
    token: INSTALL_TOKEN,
    verificationToken: VERIFY_TOKEN,
    gatewaySettings,
    apiPassword: "TestBootstrapPassword123",
  });
  assert.match(scriptVerify, /claim the one-time API credentials/i);
});

test("Blocker 4 & 5: Mongo proxy health persists across restarts, vps-proxy prod gate stays closed by default, and vpsProxyConnector reports truthful readiness", async () => {
  const clock = createClock();
  const statusModel = createFakeMongoModel();
  const routerHealthModel = createFakeMongoModel();

  const storeA = createMongoProxyHealthStore({
    statusModel,
    routerHealthModel,
    gatewayId: GATEWAY_ID,
    now: clock.now,
  });
  await storeA.recordPoll({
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
  });

  // Simulate Render restart by instantiating a brand new store over the same Mongo collections
  const storeB = createMongoProxyHealthStore({
    statusModel,
    routerHealthModel,
    gatewayId: GATEWAY_ID,
    now: clock.now,
  });
  const proxyStatus = await storeB.getProxyStatus();
  assert.equal(proxyStatus.online, true);
  assert.equal((await storeB.getRouterHealth(ROUTER_ID)).routerOsStatus, "authenticated");

  // Connector truthfulness: handshake alone -> NOT ready
  const cmdRepo = createMemoryDurableCommandRepository({ now: clock.now });
  let registration = {
    active: true,
    status: "connected",
    provisioningStatus: "provisioned",
    routerIdentity: ROUTER_IDENTITY,
    tunnelAddress: "10.89.0.10",
  };
  const connector = createVpsProxyConnector({
    gatewayId: GATEWAY_ID,
    routerId: ROUTER_ID,
    payloadSecret: ENC_KEY,
    commandRepository: cmdRepo,
    proxyHealthStore: storeB,
    resolveGatewayRegistration: async () => registration,
    waitTimeoutMs: 250,
    pollIntervalMs: 15,
    sleepImpl: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: clock.now,
  });
  assert.equal(await connector.isReady(), true);

  // Stale proxy poll -> NOT ready even though WireGuard handshake is connected
  clock.advanceMs(120_000);
  assert.equal(await connector.isReady(), false);

  // Production gate stays CLOSED by default
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    assert.throws(
      () =>
        createSingleRouterManager({
          connector,
          routerId: ROUTER_ID,
          mode: "vps-proxy",
          resolveRouter: async () => null,
        }),
      /not enabled in production/i,
    );
    // Opt-in flag allows it explicitly
    const optedIn = createSingleRouterManager({
      connector,
      routerId: ROUTER_ID,
      mode: "vps-proxy",
      allowVpsProxyInProduction: true,
      resolveRouter: async () => null,
    });
    assert.equal(optedIn.getTransportMode(), "vps-proxy");
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }

  // Unclaimed queued command timeout expires atomically (never silently succeeds or stays stuck queued)
  await assert.rejects(
    () => connector.getRouterStatus(),
    (err) => err.status === 504 && err.uncertain !== true && err.errorCode === "wait_timeout",
  );
  const queuedTimedOut = (await cmdRepo.list({ routerId: ROUTER_ID }))[0];
  assert.equal(queuedTimedOut.status, "expired");

  // Running (claimed) command timeout transitions atomically to uncertain
  const coord = connector.getOperationCoordinator();
  await coord.enqueueIntent({
    commandId: "d-running-timeout",
    operation: "getRouterStatus",
    payload: {},
    routerId: ROUTER_ID,
  });
  await cmdRepo.claim("d-running-timeout", { routerId: ROUTER_ID, nowDate: clock.now() });
  const runningOutcome = await coord.executePending("d-running-timeout", { routerId: ROUTER_ID });
  assert.equal(runningOutcome.ok, false);
  assert.equal(runningOutcome.status, "uncertain");
  assert.equal(runningOutcome.uncertain, true);
  assert.equal(runningOutcome.errorCode, "activation_uncertain");
  assert.equal(runningOutcome.httpStatus, 504);
});

test("Blocker 6: raw HTTP body HMAC rejects tampering, missing rawBody, non-JSON content-type, query tampering, wrong timestamp/secret, and accepts non-canonical JSON formatting", async () => {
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

  // Non-canonical whitespace & key order signed over exact wire bytes MUST succeed
  const rawWireBody = `{  "routerHealth" : [] , "gatewayId":"${GATEWAY_ID}" }`;
  const signedNonCanonical = signGatewayProxyRequest({
    secret: PROXY_SECRET,
    gatewayId: GATEWAY_ID,
    method: "POST",
    path: "/api/router-gateway/management/poll",
    body: rawWireBody,
    timestamp: clock.now().getTime(),
  });
  await request(app)
    .post("/api/router-gateway/management/poll")
    .set(signedNonCanonical.headers)
    .send(rawWireBody)
    .expect(200);

  // Replay rejected
  await request(app)
    .post("/api/router-gateway/management/poll")
    .set(signedNonCanonical.headers)
    .send(rawWireBody)
    .expect(401);

  // Same logical JSON with altered whitespace fails raw-body HMAC verification
  const signedCanonical = signGatewayProxyRequest({
    secret: PROXY_SECRET,
    gatewayId: GATEWAY_ID,
    method: "POST",
    path: "/api/router-gateway/management/poll",
    body: JSON.stringify({ gatewayId: GATEWAY_ID, routerHealth: [] }),
    timestamp: clock.now().getTime(),
  });
  await request(app)
    .post("/api/router-gateway/management/poll")
    .set(signedCanonical.headers)
    .send(`{ "gatewayId":"${GATEWAY_ID}", "routerHealth": [] }`)
    .expect(401);

  // Query string tampering rejected
  await request(app)
    .post("/api/router-gateway/management/poll?extra=1")
    .set(signedCanonical.headers)
    .send(signedCanonical.body)
    .expect(401);

  // Expired timestamp rejected
  const staleSigned = signGatewayProxyRequest({
    secret: PROXY_SECRET,
    gatewayId: GATEWAY_ID,
    method: "POST",
    path: "/api/router-gateway/management/poll",
    body: { gatewayId: GATEWAY_ID },
    timestamp: clock.now().getTime() - 120_000,
  });
  await request(app)
    .post("/api/router-gateway/management/poll")
    .set(staleSigned.headers)
    .send(staleSigned.body)
    .expect(401);

  // Missing rawBody (e.g. bypassed raw-body parser) fails closed (401)
  const appWithoutRawBody = express();
  appWithoutRawBody.use(
    "/api/router-gateway/management",
    express.json(),
    createGatewayProxyTransportRouter({
      gatewayId: GATEWAY_ID,
      sharedSecret: PROXY_SECRET,
      commandRepository: cmdRepo,
      nonceRepository,
      now: clock.now,
    }),
  );
  const freshSigned = signGatewayProxyRequest({
    secret: PROXY_SECRET,
    gatewayId: GATEWAY_ID,
    method: "POST",
    path: "/api/router-gateway/management/poll",
    body: { gatewayId: GATEWAY_ID },
    timestamp: clock.now().getTime(),
  });
  await request(appWithoutRawBody)
    .post("/api/router-gateway/management/poll")
    .set(freshSigned.headers)
    .send(freshSigned.body)
    .expect(401);

  // Verify systemd unit templates exist and contain expected hardening directives
  const gwUnit = await readFile("deploy/systemd/xlink-gateway-agent.service", "utf8");
  const proxyUnit = await readFile("deploy/systemd/xlink-management-proxy.service", "utf8");
  assert.match(gwUnit, /CapabilityBoundingSet=CAP_NET_ADMIN/);
  assert.match(gwUnit, /StateDirectory=xlink-gateway xlink-gateway-public/);
  assert.match(proxyUnit, /CapabilityBoundingSet=\n/);
  assert.match(proxyUnit, /NoNewPrivileges=true/);
  assert.match(proxyUnit, /ReadOnlyPaths=.*xlink-gateway-public/);
});
