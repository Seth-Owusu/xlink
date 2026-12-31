import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import { test } from "node:test";
import request from "supertest";
import { createApp } from "../app.js";
import { createDevelopmentStorage } from "../developmentStorage.js";
import { createLiveNetworkMonitorService } from "../liveMonitorService.js";
import { SiteSettings } from "../models/SiteSettings.js";
import { classifyRouterConnectivity, deriveTunnelStatus } from "../routerConnectivity.js";
import { createRouterEnrollmentService } from "../routerEnrollment.js";

const ORIGIN = "http://localhost:5173";
const SESSION_SECRET = "test-session-secret-with-at-least-32-characters";
const ROUTER_ID = "607f1f77bcf86cd799439011";
const OWNER_ID = "607f1f77bcf86cd799439099";

function createDbError(name, message) {
  const err = new Error(message);
  err.name = name;
  return err;
}

test("FIX 1: production MongoDB outages return HTTP 503 DATABASE_UNAVAILABLE on GET and POST, never HTTP 200 empty arrays", async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    let packageError = createDbError("MongoServerSelectionError", "Server selection timed out");
    let settingsError = createDbError("MongooseError", "Operation `sitesettings.findOne()` buffering timed out after 10000ms");
    let messageError = createDbError("MongoNetworkError", "connection closed");

    const app = createApp({
      allowedOrigins: [ORIGIN],
      sessionSecret: SESSION_SECRET,
      allowMissingSessionStore: true,
      secureCookies: false,
      isDatabaseReady: () => false,
      packageRepository: {
        async listEnabled() {
          throw packageError;
        },
      },
      publicSettingsRepository: async () => {
        throw settingsError;
      },
      customerMessageRepository: {
        async create() {
          throw messageError;
        },
      },
    });

    // Plural GET endpoint ending in 's' must return 503, not 200 []
    const pkgRes = await request(app).get("/api/packages");
    assert.equal(pkgRes.status, 503);
    assert.equal(pkgRes.body?.error?.status, 503);
    assert.equal(pkgRes.body?.error?.code, "DATABASE_UNAVAILABLE");

    // Singular GET endpoint with buffering timed out must return 503, not 200 {}
    const settingsRes = await request(app).get("/api/public/site-settings");
    assert.equal(settingsRes.status, 503);
    assert.equal(settingsRes.body?.error?.status, 503);
    assert.equal(settingsRes.body?.error?.code, "DATABASE_UNAVAILABLE");

    // POST mutation with MongoNetworkError must return 503 with DATABASE_UNAVAILABLE
    const msgRes = await request(app)
      .post("/api/customer-messages")
      .set("Origin", ORIGIN)
      .send({ name: "Ama Mensah", phone: "0241234567", message: "Checking outage handling." });
    assert.equal(msgRes.status, 503);
    assert.equal(msgRes.body?.error?.code, "DATABASE_UNAVAILABLE");

    // ValidationError and CastError must stay HTTP 400 (never masked as 503)
    packageError = createDbError("ValidationError", "Invalid package query");
    const valRes = await request(app).get("/api/packages");
    assert.equal(valRes.status, 400);

    settingsError = createDbError("CastError", "Invalid ObjectId");
    const castRes = await request(app).get("/api/public/site-settings");
    assert.equal(castRes.status, 400);
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
  }
});

test("FIX 1: explicit local development storage still serves GET /api/packages normally", async () => {
  const storage = createDevelopmentStorage({
    email: "owner@localhost.test",
    passwordHash: await bcrypt.hash("development-password", 4),
  });
  const app = createApp({
    ...storage,
    allowedOrigins: [ORIGIN],
    sessionSecret: SESSION_SECRET,
    localRepository: storage.localRepository,
    isDatabaseReady: () => true,
  });

  const pkgRes = await request(app).get("/api/packages");
  assert.equal(pkgRes.status, 200);
  assert.ok(Array.isArray(pkgRes.body));
});

test("FIX 2: classifyRouterConnectivity enforces verified WireGuard tunnel and rejects cached management status", () => {
  const now = new Date("2026-12-30T12:00:00.000Z");
  const freshHandshake = new Date("2026-12-30T11:59:30.000Z").toISOString();
  const staleHandshake = new Date("2026-12-30T11:50:00.000Z").toISOString();
  const routerRecord = { _id: ROUTER_ID, enabled: true, vendor: "mikrotik" };

  // 1. Healthy WireGuard + healthy live management API => online & manageable
  const healthy = classifyRouterConnectivity({
    routerRecord,
    configuredTargetMatches: true,
    connectorConfigured: true,
    gatewayRegistration: {
      routerId: ROUTER_ID,
      active: true,
      provisioningStatus: "provisioned",
      status: "connected",
      lastHandshakeAt: freshHandshake,
    },
    connectionInfo: { transport: "vps-proxy", connectorStatus: "connected", simulated: false },
    liveStatus: { connected: true },
    now,
    handshakeTtlSeconds: 120,
  });
  assert.equal(healthy.tunnelStatus, "connected");
  assert.equal(healthy.managementConnectionStatus, "connected");
  assert.equal(healthy.manageable, true);
  assert.equal(healthy.status, "online");

  // 2. Healthy management API + disconnected WireGuard => offline & NOT manageable
  const wgDown = classifyRouterConnectivity({
    routerRecord,
    configuredTargetMatches: true,
    connectorConfigured: true,
    gatewayRegistration: {
      routerId: ROUTER_ID,
      active: true,
      provisioningStatus: "provisioned",
      status: "offline",
      lastHandshakeAt: freshHandshake,
    },
    connectionInfo: { transport: "vps-proxy", connectorStatus: "connected" },
    liveStatus: { connected: true },
    now,
    handshakeTtlSeconds: 120,
  });
  assert.equal(wgDown.tunnelStatus, "offline");
  assert.equal(wgDown.manageable, false);
  assert.equal(wgDown.status, "offline");

  // 3. Healthy management API + stale WireGuard handshake => offline & NOT manageable
  const stalePeer = classifyRouterConnectivity({
    routerRecord,
    configuredTargetMatches: true,
    connectorConfigured: true,
    gatewayRegistration: {
      routerId: ROUTER_ID,
      active: true,
      provisioningStatus: "provisioned",
      status: "connected",
      lastHandshakeAt: staleHandshake,
    },
    connectionInfo: { transport: "vps-proxy", connectorStatus: "connected" },
    liveStatus: { connected: true },
    now,
    handshakeTtlSeconds: 120,
  });
  assert.equal(stalePeer.tunnelStatus, "offline");
  assert.equal(stalePeer.manageable, false);
  assert.equal(stalePeer.status, "offline");
  assert.match(stalePeer.managementReason, /handshake|not connected/i);

  // 4. Healthy management API + revoked WireGuard peer => revoked, offline & NOT manageable
  const revokedPeer = classifyRouterConnectivity({
    routerRecord,
    configuredTargetMatches: true,
    connectorConfigured: true,
    gatewayRegistration: {
      routerId: ROUTER_ID,
      active: false,
      provisioningStatus: "revoked",
      status: "revoked",
      lastHandshakeAt: freshHandshake,
    },
    connectionInfo: { transport: "vps-proxy", connectorStatus: "connected" },
    liveStatus: { connected: true },
    now,
    handshakeTtlSeconds: 120,
  });
  assert.equal(revokedPeer.tunnelStatus, "revoked");
  assert.equal(revokedPeer.manageable, false);
  assert.equal(revokedPeer.status, "offline");

  // 5. VPS proxy mode without gatewayRegistration => offline & NOT manageable
  const proxyNoReg = classifyRouterConnectivity({
    routerRecord,
    configuredTargetMatches: true,
    connectorConfigured: true,
    gatewayRegistration: null,
    connectionInfo: { transport: "vps-proxy", connectorStatus: "connected" },
    liveStatus: { connected: true },
    now,
  });
  assert.equal(proxyNoReg.tunnelStatus, "not_configured");
  assert.equal(proxyNoReg.manageable, false);
  assert.equal(proxyNoReg.status, "offline");

  // 6. Cached management API status must NOT report online even with healthy WireGuard
  const cachedMgmt = classifyRouterConnectivity({
    routerRecord,
    configuredTargetMatches: true,
    connectorConfigured: true,
    gatewayRegistration: {
      routerId: ROUTER_ID,
      active: true,
      provisioningStatus: "provisioned",
      status: "connected",
      lastHandshakeAt: freshHandshake,
    },
    connectionInfo: { transport: "vps-proxy", connectorStatus: "connected" },
    liveStatus: { connected: true, cached: true },
    now,
    handshakeTtlSeconds: 120,
  });
  assert.equal(cachedMgmt.manageable, false);
  assert.equal(cachedMgmt.status, "offline");
  assert.match(cachedMgmt.managementReason, /cached/i);

  // 7. Legacy direct router without gatewayRegistration continues to work
  const legacyDirect = classifyRouterConnectivity({
    routerRecord,
    configuredTargetMatches: true,
    connectorConfigured: true,
    gatewayRegistration: null,
    connectionInfo: { transport: "direct", connectorStatus: "connected" },
    liveStatus: { connected: true },
    now,
  });
  assert.equal(legacyDirect.tunnelStatus, "not_configured");
  assert.equal(legacyDirect.manageable, true);
  assert.equal(legacyDirect.status, "online");

  // deriveTunnelStatus also rejects null lastHandshakeAt explicitly
  assert.equal(
    deriveTunnelStatus(
      { active: true, provisioningStatus: "provisioned", status: "connected", lastHandshakeAt: null },
      { now, handshakeTtlSeconds: 120 },
    ),
    "offline",
  );
});

test("FIX 2: GET /api/admin/routers and onboarding status never report stale/revoked WireGuard peers as online", async () => {
  const now = new Date();
  const staleHandshake = new Date(now.getTime() - 10 * 60 * 1000).toISOString();
  const storage = createDevelopmentStorage({
    email: "owner@localhost.test",
    passwordHash: await bcrypt.hash("development-password", 4),
  });
  const routerRecord = {
    _id: ROUTER_ID,
    ownerId: OWNER_ID,
    displayName: "Accra Edge Router",
    vendor: "mikrotik",
    enabled: true,
    registrationStatus: "registered",
    connectionStatus: "online", // stale cached DB value!
    managementAddress: "10.89.0.10",
    createdAt: now,
    updatedAt: now,
  };
  const routerGatewayService = {
    getHandshakeTtlSeconds: () => 120,
    async getProvisioningStatus() {
      return { status: "available", handshakeTtlSeconds: 120, lastAgentHeartbeatAt: now.toISOString() };
    },
    async getRouterRegistration() {
      return {
        registration: {
          routerId: ROUTER_ID,
          active: true,
          provisioningStatus: "provisioned",
          status: "connected",
          lastHandshakeAt: staleHandshake,
        },
      };
    },
    async listRouterRegistrations() {
      return [
        {
          routerId: ROUTER_ID,
          active: true,
          provisioningStatus: "provisioned",
          status: "connected",
          lastHandshakeAt: staleHandshake,
        },
      ];
    },
  };

  const enrollmentService = createRouterEnrollmentService({
    userRepository: {
      async findActiveOwner() {
        return { _id: OWNER_ID, role: "owner", active: true };
      },
    },
    repository: {
      async findRouterById() {
        return routerRecord;
      },
    },
    routerGatewayService,
    proxyHealthStore: {
      async getProxyStatus() {
        return { online: true, lastPollAt: now.toISOString() };
      },
      async getRouterHealth() {
        return {
          reportedAt: now.toISOString(),
          managementConnectionStatus: "connected",
          routerOsStatus: "authenticated",
        };
      },
    },
    now: () => now,
  });

  const onboarding = await enrollmentService.getOnboardingStatus({
    routerId: ROUTER_ID,
    actor: { id: OWNER_ID, role: "owner" },
  });
  assert.equal(onboarding.connectionSummary.connected, false);
  assert.notEqual(onboarding.overallState, "manageable");

  const app = createApp({
    ...storage,
    allowedOrigins: [ORIGIN],
    sessionSecret: SESSION_SECRET,
    routerRepository: {
      async list() {
        return [routerRecord];
      },
    },
    routerGatewayService,
    isDatabaseReady: () => true,
  });

  const agent = request.agent(app);
  await agent
    .post("/api/admin/auth/login")
    .set("Origin", ORIGIN)
    .send({ email: "owner@localhost.test", password: "development-password" });
  const listRes = await agent.get("/api/admin/routers");
  assert.equal(listRes.status, 200);
  const listed = listRes.body.routers.find((item) => item.id === ROUTER_ID);
  assert.ok(listed);
  assert.equal(listed.connectionStatus, "offline");
});

test("FIX 3: monitoring thresholds persist across service restarts, stay consistent across instances, and validate strictly in SiteSettings", async () => {
  // Confirm SiteSettings schema declares liveMonitorThresholds under strict: "throw"
  assert.ok(SiteSettings.schema.path("liveMonitorThresholds.capacityTarget"));
  assert.ok(SiteSettings.schema.path("liveMonitorThresholds.capacityWarningPercent"));
  assert.ok(SiteSettings.schema.path("liveMonitorThresholds.cpuWarningPercent"));
  assert.ok(SiteSettings.schema.path("liveMonitorThresholds.memoryWarningPercent"));

  // Shared backing store simulating MongoDB across two backend instances / restarts
  let persisted = null;
  const sharedStore = {
    async loadThresholds() {
      return persisted ? { ...persisted } : null;
    },
    async saveThresholds(next) {
      persisted = { ...next };
      return { ...persisted };
    },
  };
  const mockProvisioning = {
    status: async () => ({ connected: true, identity: "R1", cpuLoad: 20 }),
    activeSessions: async () => [],
    interfaceTraffic: async () => [],
  };

  // Instance A updates thresholds
  const instanceA = createLiveNetworkMonitorService({
    accessProvisioning: mockProvisioning,
    thresholdsStore: sharedStore,
    thresholdsCacheTtlMs: 25,
  });
  const saved = await instanceA.updateThresholds({
    capacityTarget: 120,
    capacityWarningPercent: 75,
    cpuWarningPercent: 70,
    memoryWarningPercent: 80,
  });
  assert.equal(saved.capacityTarget, 120);
  assert.equal(saved.cpuWarningPercent, 70);

  // Simulated restart: Instance B starts with empty memory and restores saved thresholds
  const instanceB = createLiveNetworkMonitorService({
    accessProvisioning: mockProvisioning,
    thresholdsStore: sharedStore,
    thresholdsCacheTtlMs: 25,
  });
  const snapB = await instanceB.getSnapshot({ forceRefresh: true });
  assert.deepEqual(snapB.health.thresholds, {
    capacityTarget: 120,
    capacityWarningPercent: 75,
    cpuWarningPercent: 70,
    memoryWarningPercent: 80,
  });

  // Instance A updates again; after short cache TTL, Instance B converges (no conflict)
  await instanceA.updateThresholds({ capacityTarget: 250 });
  await new Promise((resolve) => setTimeout(resolve, 40));
  const snapB2 = await instanceB.getSnapshot({ forceRefresh: false });
  assert.equal(snapB2.health.thresholds.capacityTarget, 250);
  assert.equal(snapB2.health.thresholds.cpuWarningPercent, 70);

  // Dev storage fallback also persists thresholds across restarted service instances
  const devStorage = createDevelopmentStorage({
    email: "owner@localhost.test",
    passwordHash: await bcrypt.hash("development-password", 4),
  });
  const devInstance1 = createLiveNetworkMonitorService({
    accessProvisioning: mockProvisioning,
    devStorage,
  });
  await devInstance1.updateThresholds({ capacityTarget: 90, memoryWarningPercent: 82 });

  const devInstance2 = createLiveNetworkMonitorService({
    accessProvisioning: mockProvisioning,
    devStorage,
  });
  const devSnap = await devInstance2.getSnapshot({ forceRefresh: true });
  assert.equal(devSnap.health.thresholds.capacityTarget, 90);
  assert.equal(devSnap.health.thresholds.memoryWarningPercent, 82);
  assert.equal(devSnap.health.thresholds.cpuWarningPercent, 85);

  // Invalid thresholds are rejected with HTTP 400
  await assert.rejects(
    () => devInstance2.updateThresholds({ capacityTarget: 0 }),
    (error) => error.status === 400,
  );
});
