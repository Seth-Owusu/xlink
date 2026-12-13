import assert from "node:assert/strict";
import test from "node:test";
import request from "supertest";
import { createApp } from "../app.js";
import { HttpError } from "../errors.js";
import { createMikroTikService } from "../mikrotikService.js";
import {
  createMemoryRouterCommandRepository,
  createOnsiteRouterAgent,
  createRemoteMikroTikService,
  createRouterConnectorRouter,
  signConnectorRequest,
} from "../remoteRouter.js";
import { executeRouterCommand } from "../routerCommands.js";

const siteId = "ghana-main";
const secret = "test-router-connector-secret-that-is-long-enough";
const sessionSecret = "test-session-secret-with-at-least-32-characters";

function createGateway({ repository = createMemoryRouterCommandRepository(), nonceRepository = repository } = {}) {
  const app = createApp({
    sessionSecret,
    secureCookies: false,
    routerConnectorRouter: createRouterConnectorRouter({
      siteId,
      sharedSecret: secret,
      repository,
      nonceRepository,
    }),
  });
  return { app, repository };
}

async function postSigned(app, path, body = {}, overrides = {}) {
  const signed = signConnectorRequest({
    secret,
    siteId,
    method: "POST",
    path,
    body,
    ...overrides,
  });
  return request(app).post(path).set(signed.headers).send(signed.body);
}

async function completeNextCommand(app, routerService, operation, payload = {}) {
  const pollResponse = await postSigned(app, "/api/connector/poll");
  assert.equal(pollResponse.status, 200);
  const command = pollResponse.body.command;
  assert.equal(command.operation, operation);
  let resultBody;
  try {
    resultBody = {
      ok: true,
      result: await executeRouterCommand(routerService, command.operation, command.payload),
    };
  } catch (error) {
    resultBody = {
      ok: false,
      error: error instanceof HttpError ? error.message : "The router command failed.",
    };
  }
  const resultResponse = await postSigned(
    app,
    `/api/connector/commands/${encodeURIComponent(command.commandId)}/result`,
    resultBody,
  );
  assert.equal(resultResponse.status, 204);
  return { command, resultBody, payload };
}

function createMockRouterService(fetchImpl) {
  return createMikroTikService({
    host: "192.168.88.1",
    port: "8443",
    username: "xlink-agent",
    password: "router-password-never-returned",
    useTls: true,
    fetchImpl,
  });
}

test("remote command returns mocked RouterOS identity and version through the signed gateway", async () => {
  const { app, repository } = createGateway();
  await repository.recordHeartbeat(siteId);
  const remote = createRemoteMikroTikService({
    siteId,
    sharedSecret: secret,
    repository,
    timeoutMs: 1000,
    pollIntervalMs: 2,
  });
  const router = createMockRouterService(async (url) => {
    if (url.endsWith("/rest/system/resource")) {
      return new Response(JSON.stringify({
        version: "7.16",
        uptime: "2d3h",
        "cpu-load": "12",
        "total-memory": "1000",
        "free-memory": "700",
        "board-name": "RB760iGS",
      }), { status: 200 });
    }
    if (url.endsWith("/rest/system/identity")) {
      return new Response(JSON.stringify({ name: "XLINK-GHANA" }), { status: 200 });
    }
    return new Response(JSON.stringify([{ name: "ether1", running: "true", "rx-byte": "100" }]), { status: 200 });
  });

  const pending = remote.getRouterStatus();
  await new Promise((resolve) => setTimeout(resolve, 5));
  const completed = await completeNextCommand(app, router, "getRouterStatus");
  const status = await pending;
  assert.equal((await repository.get(completed.command.commandId)).status, "succeeded");
  assert.equal(status.identity, "XLINK-GHANA");
  assert.equal(status.routerOsVersion, "7.16");
  assert.equal(status.boardName, "RB760iGS");
});

test("remote activation, active sessions, and disable use the existing RouterOS REST operations", async () => {
  const { app, repository } = createGateway();
  await repository.recordHeartbeat(siteId);
  const remote = createRemoteMikroTikService({ siteId, sharedSecret: secret, repository, timeoutMs: 1000, pollIntervalMs: 2 });
  const users = [];
  let sessions = [{ ".id": "*session1", user: "ABC12345" }];
  const router = createMockRouterService(async (url, options) => {
    if (url.endsWith("/rest/ip/hotspot/user") && options.method === "PUT") {
      const body = JSON.parse(options.body);
      users.push({ ".id": "*user1", name: body.name, password: body.password, profile: body.profile });
      return new Response(JSON.stringify({ ".id": "*user1" }), { status: 200 });
    }
    if (url.includes("/rest/ip/hotspot/user/") && options.method === "PATCH") {
      const update = JSON.parse(options.body);
      if (users[0]) users[0].disabled = update.disabled;
      return new Response("{}", { status: 200 });
    }
    if (url.includes("/rest/ip/hotspot/active/") && options.method === "DELETE") {
      sessions = [];
      return new Response(null, { status: 204 });
    }
    if (url.endsWith("/rest/ip/hotspot/active")) {
      return new Response(JSON.stringify(sessions), { status: 200 });
    }
    if (url.endsWith("/rest/ip/hotspot/user")) {
      return new Response(JSON.stringify(users), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  });

  const activation = remote.activateHotspotUser({
    username: "ABC12345",
    password: "account-secret",
    profile: "daily",
    limitUptime: "24h",
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await completeNextCommand(app, router, "activateHotspotUser");
  assert.deepEqual(await activation, { id: "*user1", username: "ABC12345", reused: false });

  const activeSessions = remote.getActiveHotspotUsers();
  await new Promise((resolve) => setTimeout(resolve, 5));
  await completeNextCommand(app, router, "getActiveHotspotUsers");
  assert.equal((await activeSessions)[0].user, "ABC12345");

  const disabled = remote.disableHotspotUser("ABC12345");
  await new Promise((resolve) => setTimeout(resolve, 5));
  await completeNextCommand(app, router, "disableHotspotUser");
  assert.deepEqual(await disabled, { disabled: true });
  assert.deepEqual(sessions, []);
});

test("router offline is reported safely and credential failures never expose the password", async () => {
  const { app, repository } = createGateway();
  await repository.recordHeartbeat(siteId);
  const remote = createRemoteMikroTikService({ siteId, sharedSecret: secret, repository, timeoutMs: 1000, pollIntervalMs: 2 });
  const offline = createMockRouterService(async () => {
    throw new Error("network detail with no credentials");
  });
  const offlineCall = remote.getRouterStatus();
  const offlineAssertion = assert.rejects(offlineCall, (error) =>
    error.status === 502 && /router is unavailable/i.test(error.message));
  await new Promise((resolve) => setTimeout(resolve, 5));
  await completeNextCommand(app, offline, "getRouterStatus");
  await offlineAssertion;

  const invalidCredentials = createMockRouterService(async () => new Response("denied", { status: 401 }));
  const credentialCall = remote.getRouterStatus();
  const credentialAssertion = assert.rejects(credentialCall, (error) =>
    error.status === 502 &&
    /credentials were rejected/i.test(error.message) &&
    !error.message.includes("router-password-never-returned"));
  await new Promise((resolve) => setTimeout(resolve, 5));
  await completeNextCommand(app, invalidCredentials, "getRouterStatus");
  await credentialAssertion;
});

test("VPN is explicitly not used and a missing connector heartbeat fails fast", async () => {
  const repository = createMemoryRouterCommandRepository();
  const remote = createRemoteMikroTikService({ siteId, sharedSecret: secret, repository, timeoutMs: 20 });
  await assert.rejects(remote.getRouterStatus(), (error) =>
    error.status === 503 && /on-site router connector is unavailable/i.test(error.message));
  const connection = await remote.getConnectionInfo();
  assert.equal(connection.connectorStatus, "disconnected");
  assert.equal(connection.vpnStatus, "not-used");
});

test("command timeout expires a claimed-once command instead of replaying it", async () => {
  const repository = createMemoryRouterCommandRepository();
  await repository.recordHeartbeat(siteId);
  const remote = createRemoteMikroTikService({ siteId, sharedSecret: secret, repository, timeoutMs: 20, pollIntervalMs: 2 });
  await assert.rejects(remote.getRouterStatus(), (error) => error.status === 504);
  const { app } = createGateway({ repository });
  const nextPoll = await postSigned(app, "/api/connector/poll");
  assert.equal(nextPoll.status, 200);
  assert.equal(nextPoll.body.command, null);
});

test("failed hotspot user creation and failed disconnection are recorded as command failures", async () => {
  const { app, repository } = createGateway();
  await repository.recordHeartbeat(siteId);
  const remote = createRemoteMikroTikService({ siteId, sharedSecret: secret, repository, timeoutMs: 1000, pollIntervalMs: 2 });

  const failedCreation = remote.createHotspotUser({
    username: "ABC12345",
    password: "secret-account-password",
    profile: "daily",
  });
  const failedCreationAssertion = assert.rejects(failedCreation, (error) => error.status === 502);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const creationCommand = await completeNextCommand(app, {
    async createHotspotUser() {
      throw new HttpError(502, "The MikroTik RouterOS API request failed.");
    },
  }, "createHotspotUser");
  await failedCreationAssertion;
  const failedCreationRecord = await repository.get(creationCommand.command.commandId);
  assert.equal(failedCreationRecord.status, "failed");
  assert.equal(JSON.stringify(failedCreationRecord.encryptedPayload).includes("secret-account-password"), false);

  const failedDisconnect = remote.disconnectHotspotUser("ABC12345");
  const failedDisconnectAssertion = assert.rejects(failedDisconnect, (error) => error.status === 502);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await completeNextCommand(app, {
    async disconnectHotspotUser() {
      throw new HttpError(503, "The MikroTik router is unavailable.");
    },
  }, "disconnectHotspotUser");
  await failedDisconnectAssertion;
});

test("router operation arguments are validated before they enter the queue", async () => {
  const repository = createMemoryRouterCommandRepository();
  await repository.recordHeartbeat(siteId);
  const remote = createRemoteMikroTikService({ siteId, sharedSecret: secret, repository });
  await assert.rejects(
    remote.createHotspotUser({ username: "../admin", password: "pass", profile: "daily" }),
    (error) => error.status === 400,
  );
  await assert.rejects(
    async () => executeRouterCommand({}, "/system/reboot", {}),
    (error) => error.status === 400,
  );
});

test("reconnection restores connector state and resets connection uptime", async () => {
  const start = new Date("2026-01-01T00:00:00.000Z");
  let current = start;
  const repository = createMemoryRouterCommandRepository({ now: () => current });
  await repository.recordHeartbeat(siteId, start);
  current = new Date(start.getTime() + 60000);
  await repository.recordHeartbeat(siteId, current);
  const remote = createRemoteMikroTikService({
    siteId,
    sharedSecret: secret,
    repository,
    now: () => current,
  });
  const connection = await remote.getConnectionInfo();
  assert.equal(connection.connectorStatus, "connected");
  assert.equal(connection.connectedAt.toISOString(), current.toISOString());
  assert.equal(connection.uptimeSeconds, 0);
});

test("on-site agent retries automatically after an HTTPS interruption", async () => {
  let requestCount = 0;
  let agent;
  agent = createOnsiteRouterAgent({
    backendUrl: "https://api.example.test",
    siteId,
    sharedSecret: secret,
    mikroTikService: {},
    sleepImpl: async () => {},
    logger: { warn() {} },
    fetchImpl: async () => {
      requestCount += 1;
      if (requestCount === 1) throw new Error("temporary network interruption");
      agent.stop();
      return new Response(JSON.stringify({ command: null }), { status: 200 });
    },
  });
  await agent.run();
  assert.equal(requestCount, 2);
});

test("duplicate polls cannot claim a command twice", async () => {
  const { app, repository } = createGateway();
  await repository.recordHeartbeat(siteId);
  const remote = createRemoteMikroTikService({ siteId, sharedSecret: secret, repository, timeoutMs: 1000, pollIntervalMs: 2 });
  const pending = remote.getRouterStatus();
  await new Promise((resolve) => setTimeout(resolve, 5));
  const first = await postSigned(app, "/api/connector/poll");
  const second = await postSigned(app, "/api/connector/poll");
  assert.equal(first.status, 200);
  assert.ok(first.body.command);
  assert.equal(second.status, 200);
  assert.equal(second.body.command, null);
  await postSigned(app, `/api/connector/commands/${first.body.command.commandId}/result`, {
    ok: true,
    result: { connected: true },
  });
  assert.deepEqual(await pending, { connected: true });
});

test("unauthorized, invalid, expired, and replayed connector authentication is rejected", async () => {
  const { app } = createGateway();
  assert.equal((await request(app).post("/api/connector/poll").send({})).status, 401);

  const invalid = signConnectorRequest({
    secret,
    siteId,
    method: "POST",
    path: "/api/connector/poll",
  });
  invalid.headers["X-XLINK-Signature"] = "0".repeat(64);
  assert.equal((await request(app).post("/api/connector/poll").set(invalid.headers).send(invalid.body)).status, 401);

  const expired = signConnectorRequest({
    secret,
    siteId,
    method: "POST",
    path: "/api/connector/poll",
    timestamp: Date.now() - 60000,
  });
  assert.equal((await request(app).post("/api/connector/poll").set(expired.headers).send(expired.body)).status, 401);

  const replay = signConnectorRequest({
    secret,
    siteId,
    method: "POST",
    path: "/api/connector/poll",
    nonce: "fixed-replay-nonce-1234567890",
  });
  assert.equal((await request(app).post("/api/connector/poll").set(replay.headers).send(replay.body)).status, 200);
  assert.equal((await request(app).post("/api/connector/poll").set(replay.headers).send(replay.body)).status, 401);
});

test("router result serialization strips credential-shaped fields", async () => {
  const { sanitizeRouterCommandResult } = await import("../routerCommands.js");
  assert.deepEqual(
    sanitizeRouterCommandResult({
      name: "guest",
      password: "private",
      nested: { "private-key": "private", uptime: "1h" },
    }),
    { name: "guest", nested: { uptime: "1h" } },
  );
});
