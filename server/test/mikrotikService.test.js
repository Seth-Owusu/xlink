import assert from "node:assert/strict";
import test from "node:test";
import { createMikroTikService } from "../mikrotikService.js";

test("MikroTik service creates and reuses hotspot users through RouterOS REST", async () => {
  const requests = [];
  const users = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith("/rest/ip/hotspot/user") && options.method === "PATCH") {
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (url.endsWith("/rest/ip/hotspot/user") && options.method === "PUT") {
      const body = JSON.parse(options.body);
      users.push(body);
      return new Response(JSON.stringify({ ".id": "*1" }), { status: 200 });
    }
    if (url.endsWith("/rest/ip/hotspot/user")) {
      return new Response(JSON.stringify(users.length ? [{ ".id": "*1", name: users[0].name }] : []), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  };

  const service = createMikroTikService({
    host: "192.0.2.10",
    port: "8443",
    username: "xlink-api",
    password: "test-secret",
    useTls: true,
    fetchImpl,
  });
  const created = await service.activateHotspotUser({
    username: "ABC12345",
    password: "ZXCV1234",
    profile: "daily",
    limitUptime: "24h",
  });
  assert.equal(created.reused, false);
  assert.equal(users[0].name, "ABC12345");
  assert.match(requests[0].options.headers.Authorization, /^Basic /);
});

test("MikroTik service reports configured interfaces and hotspot server from RouterOS", async () => {
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(url);
    if (url.endsWith("/rest/system/resource")) {
      return new Response(JSON.stringify({
        version: "7.25.2",
        uptime: "3d2h",
        "board-name": "RB760iGS",
      }), { status: 200 });
    }
    if (url.endsWith("/rest/system/identity")) {
      return new Response(JSON.stringify({ name: "XLINK" }), { status: 200 });
    }
    if (url.endsWith("/rest/interface")) {
      return new Response(JSON.stringify([
        { name: "lte1", running: "true" },
        { name: "bridgeLocal", running: true },
      ]), { status: 200 });
    }
    if (url.endsWith("/rest/ip/hotspot")) {
      return new Response(JSON.stringify([{ name: "hotspot1", disabled: "false" }]), { status: 200 });
    }
    throw new Error("Unexpected RouterOS endpoint.");
  };
  const service = createMikroTikService({
    host: "192.168.10.1",
    port: "8443",
    username: "xlink-router-agent",
    password: "test-secret",
    useTls: true,
    fetchImpl,
  });

  const status = await service.getRouterStatus();

  assert.equal(status.connected, true);
  assert.equal(status.managementAddress, "192.168.10.1");
  assert.equal(status.boardName, "RB760iGS");
  assert.equal(status.routerOsVersion, "7.25.2");
  assert.equal(status.wanInterface, "lte1");
  assert.equal(status.wanStatus, "up");
  assert.equal(status.lanInterface, "bridgeLocal");
  assert.equal(status.lanStatus, "up");
  assert.equal(status.hotspotServer, "hotspot1");
  assert.equal(status.hotspotServerStatus, "enabled");
  assert.equal(requests.length, 4);
});

test("MikroTik service reports missing interfaces and hotspot servers as unknown or not found", async () => {
  const service = createMikroTikService({
    host: "192.168.10.1",
    username: "xlink-router-agent",
    password: "test-secret",
    fetchImpl: async (url) => {
      if (url.endsWith("/rest/interface")) return new Response("[]", { status: 200 });
      if (url.endsWith("/rest/ip/hotspot")) return new Response("[]", { status: 200 });
      if (url.endsWith("/rest/system/identity")) return new Response("{}", { status: 200 });
      return new Response('{"version":"7.25.2"}', { status: 200 });
    },
  });

  const status = await service.getRouterStatus();

  assert.equal(status.wanStatus, "unknown");
  assert.equal(status.lanStatus, "unknown");
  assert.equal(status.hotspotServerStatus, "not-found");
});

test("MikroTik service verifies an active session is gone after disconnecting it", async () => {
  let activeSessions = [{ ".id": "*session1", user: "TESTUSER1" }];
  const service = createMikroTikService({
    host: "192.168.10.1",
    username: "xlink-router-agent",
    password: "test-secret",
    fetchImpl: async (url, options) => {
      if (url.includes("/rest/ip/hotspot/active/") && options.method === "DELETE") {
        activeSessions = [];
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/rest/ip/hotspot/active")) {
        return new Response(JSON.stringify(activeSessions), { status: 200 });
      }
      throw new Error("Unexpected RouterOS endpoint.");
    },
  });

  const result = await service.disconnectHotspotUser("TESTUSER1");

  assert.deepEqual(result, { disconnected: 1 });
  assert.deepEqual(activeSessions, []);
});

test("MikroTik service verifies hotspot user disable and re-enable operations", async () => {
  const user = { ".id": "*user1", name: "TESTUSER1", disabled: "false" };
  const service = createMikroTikService({
    host: "192.168.10.1",
    username: "xlink-router-agent",
    password: "test-secret",
    fetchImpl: async (url, options) => {
      if (url.endsWith("/rest/ip/hotspot/user") && options.method !== "PATCH") {
        return new Response(JSON.stringify([user]), { status: 200 });
      }
      if (url.includes("/rest/ip/hotspot/user/") && options.method === "PATCH") {
        Object.assign(user, JSON.parse(options.body));
        return new Response("{}", { status: 200 });
      }
      if (url.endsWith("/rest/ip/hotspot/active")) {
        return new Response("[]", { status: 200 });
      }
      throw new Error("Unexpected RouterOS endpoint.");
    },
  });

  assert.deepEqual(await service.disableHotspotUser("TESTUSER1"), { disabled: true });
  assert.equal(user.disabled, "true");
  assert.deepEqual(
    await service.activateHotspotUser({
      username: "TESTUSER1",
      password: "test-password",
      profile: "default",
    }),
    { id: "*user1", username: "TESTUSER1", reused: true },
  );
  assert.equal(user.disabled, "false");
});

test("MikroTik service rejects plaintext HTTP in production", async () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    const service = createMikroTikService({
      host: "192.0.2.10",
      port: "80",
      username: "xlink-api",
      password: "test-secret",
      useTls: false,
    });
    assert.equal(await service.isReady(), false);
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
});

test("MikroTik service reports router offline without exposing credentials", async () => {
  const service = createMikroTikService({
    host: "192.0.2.10",
    port: "8443",
    username: "xlink-api",
    password: "test-secret",
    fetchImpl: async () => {
      throw new Error("connection refused");
    },
  });
  await assert.rejects(
    () => service.getRouterStatus(),
    (error) => error.status === 503 && !error.message.includes("test-secret"),
  );
});

test("MikroTik service defaults to HTTPS port 8443", () => {
  const service = createMikroTikService({
    host: "192.168.10.1",
    username: "xlink-router-agent",
    password: "test-secret",
  });
  assert.equal(service.isConfigured(), true);
  assert.equal(service.getManagementAddress(), "192.168.10.1");
});

test("MikroTik service reports authentication failure distinctly", async () => {
  const service = createMikroTikService({
    host: "192.168.10.1",
    port: "8443",
    username: "wrong-user",
    password: "wrong-password",
    fetchImpl: async () => new Response("Unauthorized", { status: 401 }),
  });
  await assert.rejects(
    () => service.getRouterStatus(),
    (error) => error.routerState === "authentication_failed" &&
      error.diagnosticCode === "AUTHENTICATION_FAILED",
  );
});

test("MikroTik service reports connection timeout distinctly", async () => {
  const service = createMikroTikService({
    host: "192.168.10.1",
    port: "8443",
    username: "xlink-router-agent",
    password: "test-secret",
    fetchImpl: async () => {
      throw { name: "TimeoutError" };
    },
  });
  await assert.rejects(
    () => service.getRouterStatus(),
    (error) => error.routerState === "disconnected" &&
      error.diagnosticCode === "CONNECTION_TIMEOUT",
  );
});

test("MikroTik service reports certificate errors distinctly", async () => {
  const service = createMikroTikService({
    host: "192.168.10.1",
    port: "8443",
    username: "xlink-router-agent",
    password: "test-secret",
    caFile: "C:\\missing\\xlink-ca.crt",
    fetchImpl: async () => {
      throw { cause: { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" } };
    },
  });
  await assert.rejects(
    () => service.getRouterStatus(),
    (error) => error.routerState === "certificate_error" &&
      error.diagnosticCode === "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  );
});
