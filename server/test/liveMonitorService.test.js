import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import { test } from "node:test";
import request from "supertest";
import { createApp } from "../app.js";
import { createDevelopmentStorage } from "../developmentStorage.js";
import {
  createLiveNetworkMonitorService,
  parseMikrotikUptime,
  formatDuration,
  inferDeviceFromMac,
} from "../liveMonitorService.js";

test("uptime parser correctly handles various MikroTik RouterOS uptime formats", () => {
  assert.equal(parseMikrotikUptime("45s"), 45);
  assert.equal(parseMikrotikUptime("12m30s"), 12 * 60 + 30);
  assert.equal(parseMikrotikUptime("2h15m10s"), 2 * 3600 + 15 * 60 + 10);
  assert.equal(parseMikrotikUptime("1d4h"), 86400 + 4 * 3600);
  assert.equal(parseMikrotikUptime("1w2d"), 7 * 86400 + 2 * 86400);
  assert.equal(parseMikrotikUptime(120), 120);
  assert.equal(parseMikrotikUptime(null), 0);
  assert.equal(parseMikrotikUptime(""), 0);
});

test("device inference detects vendors and types from MAC addresses and hostnames", () => {
  const apple = inferDeviceFromMac("74:D0:2B:11:22:33");
  assert.equal(apple.deviceType, "smartphone");
  assert.match(apple.deviceName, /Apple/);

  const samsung = inferDeviceFromMac("50:01:D9:AA:BB:CC");
  assert.equal(samsung.deviceType, "smartphone");
  assert.match(samsung.deviceName, /Samsung/);

  const intel = inferDeviceFromMac("00:02:B3:12:34:56");
  assert.equal(intel.deviceType, "laptop");
  assert.match(intel.deviceName, /Intel/);

  const randomized = inferDeviceFromMac("7A:12:34:56:78:90"); // 'A' in 2nd hex position
  assert.equal(randomized.deviceType, "smartphone");
  assert.match(randomized.deviceName, /Private/);

  const named = inferDeviceFromMac("00:11:22:33:44:55", "Alice-MacBook-Pro");
  assert.equal(named.deviceType, "laptop");
  assert.equal(named.deviceName, "Alice-MacBook-Pro");
});

test("live monitor service detects router offline when connector fails", async () => {
  const mockProvisioning = {
    status: async () => {
      throw new Error("Router connection timed out");
    },
    activeSessions: async () => [],
    interfaceTraffic: async () => [],
  };

  const service = createLiveNetworkMonitorService({ accessProvisioning: mockProvisioning });
  const snapshot = await service.getSnapshot({ userRole: "administrator", forceRefresh: true });

  assert.equal(snapshot.isLiveAvailable, false);
  assert.equal(snapshot.overview.routerStatus, "offline");
  assert.match(snapshot.unavailableReason, /timed out/i);
  assert.equal(snapshot.overview.connectedDevices, 0);
  assert.equal(snapshot.health.wanStatus, "unknown");
  assert.equal(snapshot.connection.lastSuccessfulCommunicationAt, null);
  assert.equal(snapshot.health.warnings.length > 0, true);
});

test("live monitor distinguishes a disconnected connector from a router with incomplete metrics", async () => {
  const offlineService = createLiveNetworkMonitorService({
    accessProvisioning: {
      async status() { throw new Error("On-site connector unavailable."); },
      async activeSessions() { return []; },
      async getConnectionInfo() {
        return {
          transport: "outbound-agent",
          connectorStatus: "disconnected",
          reconnectionStatus: "reconnecting",
          connectedAt: null,
          lastSeenAt: null,
          lastSuccessfulCommunicationAt: null,
          lastError: "On-site connector unavailable.",
          uptimeSeconds: null,
          vpnStatus: "not-used",
        };
      },
    },
  });
  const offline = await offlineService.getSnapshot({ forceRefresh: true });
  assert.equal(offline.connection.connectorStatus, "disconnected");
  assert.equal(offline.connection.vpnStatus, "not-used");
  assert.equal(offline.connection.backendToRouterStatus, "unreachable");
  assert.equal(offline.connection.metricsStatus, "unavailable");

  const incompleteService = createLiveNetworkMonitorService({
    accessProvisioning: {
      async status() {
        return { connected: true, identity: "XLINK", routerOsVersion: "7.16", cpuLoad: null };
      },
      async activeSessions() { throw new Error("Active sessions unavailable."); },
      async interfaceTraffic() { throw new Error("Traffic counters unavailable."); },
      async getConnectionInfo() {
        return {
          transport: "outbound-agent",
          connectorStatus: "connected",
          reconnectionStatus: "connected",
          connectedAt: new Date().toISOString(),
          lastSeenAt: new Date().toISOString(),
          lastSuccessfulCommunicationAt: new Date().toISOString(),
          lastError: "Traffic counters unavailable.",
          uptimeSeconds: 30,
          vpnStatus: "not-used",
        };
      },
    },
  });
  const incomplete = await incompleteService.getSnapshot({ forceRefresh: true });
  assert.equal(incomplete.overview.routerStatus, "online");
  assert.equal(incomplete.connection.metricsStatus, "incomplete");
  assert.equal(incomplete.connection.sessionsAvailable, false);
  assert.equal(incomplete.connection.trafficAvailable, false);
  assert.equal(incomplete.health.cpuLoad, null);
  assert.match(incomplete.unavailableReason, /some metrics/i);
});

test("live monitor service accurately computes device counts, rates, and health when router is online", async () => {
  const mockSessions = [
    {
      ".id": "*1",
      user: "USER001",
      address: "192.168.88.101",
      "mac-address": "74:D0:2B:AA:BB:01",
      uptime: "1h30m",
      "bytes-in": "10485760", // 10 MB uploaded
      "bytes-out": "52428800", // 50 MB downloaded
    },
    {
      ".id": "*2",
      user: "USER002",
      address: "192.168.88.102",
      "mac-address": "00:02:B3:AA:BB:02",
      uptime: "45m",
      "bytes-in": "5242880", // 5 MB uploaded
      "bytes-out": "20971520", // 20 MB downloaded
    },
  ];

  const mockResource = {
    connected: true,
    identity: "XLINK-CORE-ROUTER",
    routerOsVersion: "7.16",
    uptime: "12d4h30m",
    cpuLoad: 24,
    totalMemory: 1073741824, // 1 GB
    freeMemory: 805306368,   // ~768 MB free (25% used)
    boardName: "hAP ax3",
    managementAddress: "192.168.10.1",
    wanInterface: "lte1",
    wanStatus: "down",
    lanInterface: "bridgeLocal",
    lanStatus: "up",
    hotspotServer: "hotspot1",
    hotspotServerStatus: "enabled",
  };

  const mockInterfaces = [
    { name: "ether1-wan", running: true, receiveBytes: 100000000, transmitBytes: 50000000 },
  ];

  const mockProvisioning = {
    status: async () => mockResource,
    activeSessions: async () => mockSessions,
    interfaceTraffic: async () => mockInterfaces,
    disconnect: async () => ({ disconnected: 1 }),
  };

  const service = createLiveNetworkMonitorService({ accessProvisioning: mockProvisioning });
  const snapshot = await service.getSnapshot({ userRole: "administrator", forceRefresh: true });

  assert.equal(snapshot.isLiveAvailable, true);
  assert.equal(snapshot.overview.routerStatus, "online");
  assert.equal(snapshot.overview.connectedDevices, 2);
  assert.equal(snapshot.overview.activeHotspotSessions, 2);
  assert.equal(snapshot.health.cpuLoad, 24);
  assert.equal(snapshot.health.memoryUsedPercent, 25);
  assert.equal(snapshot.health.boardName, "hAP ax3");
  assert.equal(snapshot.health.managementAddress, "192.168.10.1");
  assert.equal(snapshot.health.wanStatus, "down");
  assert.equal(snapshot.health.lanStatus, "up");
  assert.equal(snapshot.health.hotspotServerStatus, "enabled");
  assert.ok(snapshot.connection.lastSuccessfulCommunicationAt);
  assert.equal(snapshot.devices.length, 2);

  const dev1 = snapshot.devices.find((d) => d.username === "USER001");
  assert.ok(dev1);
  assert.equal(dev1.ipAddress, "192.168.88.101");
  assert.equal(dev1.macAddress, "74:D0:2B:AA:BB:01");
  assert.equal(dev1.deviceType, "smartphone");
  assert.equal(dev1.totalDownloadedBytes, 52428800);
  assert.equal(dev1.totalUploadedBytes, 10485760);
  assert.equal(dev1.status, "online");

  // Verify privacy masking for support role
  const supportSnapshot = await service.getSnapshot({ userRole: "support" });
  for (const device of supportSnapshot.devices) {
    if (device.customerPhone && device.customerPhone !== "—") {
      assert.match(device.customerPhone, /\*\*\*/);
    }
  }
});

test("admin REST live network and device endpoints enforce role authorization and RBAC", async () => {
  const storage = createDevelopmentStorage({
    email: "owner@localhost.test",
    passwordHash: await bcrypt.hash("development-password", 4),
  });

  let activeSessionDisconnects = 0;
  let userDisables = 0;
  const mockProvisioning = {
    status: async () => ({ connected: true, identity: "XLINK-RTR", cpuLoad: 15 }),
    activeSessions: async () => [
      {
        ".id": "*1",
        user: "TESTUSER1",
        address: "10.0.0.50",
        "mac-address": "00:11:22:33:44:55",
        uptime: "10m",
        "bytes-in": "1000",
        "bytes-out": "2000",
      },
    ],
    interfaceTraffic: async () => [],
    disconnectSession: async () => {
      activeSessionDisconnects += 1;
      return { disconnected: 1 };
    },
    disconnect: async () => {
      userDisables += 1;
      return { disabled: true };
    },
  };

  const liveMonitor = createLiveNetworkMonitorService({ accessProvisioning: mockProvisioning });

  const app = createApp({
    ...storage,
    allowedOrigins: ["http://localhost:5173"],
    sessionSecret: "test-session-secret-with-at-least-32-characters",
    databaseType: "in-memory",
    isDatabaseReady: () => true,
    liveMonitorService: liveMonitor,
  });

  // Unauthenticated request must be rejected
  const unauth = await request(app).get("/api/admin/data/network/live");
  assert.equal(unauth.status, 401);

  // Authenticate as owner
  const adminAgent = request.agent(app);
  await adminAgent
    .post("/api/admin/auth/login")
    .set("Origin", "http://localhost:5173")
    .send({ email: "owner@localhost.test", password: "development-password" });

  // Get live network snapshot
  const liveRes = await adminAgent.get("/api/admin/data/network/live");
  assert.equal(liveRes.status, 200);
  assert.equal(liveRes.body.overview.connectedDevices, 1);
  assert.equal(liveRes.body.devices[0].username, "TESTUSER1");

  // Update thresholds
  const updateThresholds = await adminAgent
    .patch("/api/admin/data/network/thresholds")
    .set("Origin", "http://localhost:5173")
    .send({ capacityTarget: 100, cpuWarningPercent: 80 });
  assert.equal(updateThresholds.status, 200);
  assert.equal(updateThresholds.body.thresholds.capacityTarget, 100);
  assert.equal(updateThresholds.body.thresholds.cpuWarningPercent, 80);

  // Device disconnect action
  const disconnectRes = await adminAgent
    .post("/api/admin/data/devices/TESTUSER1/disconnect")
    .set("Origin", "http://localhost:5173")
    .send({ username: "TESTUSER1" });
  assert.equal(disconnectRes.status, 200);
  assert.equal(disconnectRes.body.disconnected, true);
  assert.equal(activeSessionDisconnects, 1);
  assert.equal(userDisables, 0);

  // Device block action
  const blockRes = await adminAgent
    .post("/api/admin/data/devices/TESTUSER1/block")
    .set("Origin", "http://localhost:5173")
    .send({ username: "TESTUSER1" });
  assert.equal(blockRes.status, 200);
  assert.equal(blockRes.body.blocked, true);
  assert.equal(userDisables, 1);

  // Device unblock action
  const unblockRes = await adminAgent
    .post("/api/admin/data/devices/TESTUSER1/unblock")
    .set("Origin", "http://localhost:5173")
    .send({ username: "TESTUSER1" });
  assert.equal(unblockRes.status, 200);
  assert.equal(unblockRes.body.unblocked, true);

  // Device extend action
  const extendRes = await adminAgent
    .post("/api/admin/data/devices/TESTUSER1/extend")
    .set("Origin", "http://localhost:5173")
    .send({ username: "TESTUSER1", additionalSeconds: 7200 });
  assert.equal(extendRes.status, 200);
  assert.equal(extendRes.body.extended, true);

  // Device history
  const historyRes = await adminAgent.get("/api/admin/data/devices/TESTUSER1/history");
  assert.equal(historyRes.status, 200);
  assert.equal(historyRes.body.identifier, "TESTUSER1");
  assert.ok(Array.isArray(historyRes.body.sessions));
});
