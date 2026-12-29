import assert from "node:assert/strict";
import { test } from "node:test";
import express from "express";
import request from "supertest";
import { createApp } from "../app.js";
import { createMemoryDurableCommandRepository } from "../durableRouterOperations.js";
import {
  createGatewayProxyTransportRouter,
  createProxyHealthStore,
  signGatewayProxyRequest,
} from "../gatewayProxyTransport.js";
import { signRouterGatewayRequest } from "../routerGateway.js";
import { createRouterGatewayAgentRouter } from "../routerGatewayRuntime.js";

const GATEWAY_ID = "edge-gw-d41";
const PROXY_SECRET = "d41-proxy-hmac-shared-secret-32chars-ok!";
const AGENT_SECRET = "d41-agent-hmac-shared-secret-32chars-ok!";
const SESSION_SECRET = "d41-session-signing-secret-32-chars-ok!!";
const ROUTER_ID = "607f1f77bcf86cd799439041";
const ROUTER_IDENTITY = "44444444-5555-4666-8777-888888888888";

function createMemoryNonceRepository() {
  const used = new Set();
  return {
    async consume(scope, nonce) {
      const key = `${scope}:${nonce}`;
      if (used.has(key)) {
        const err = new Error("Duplicate nonce");
        err.code = 11000;
        throw err;
      }
      used.add(key);
    },
  };
}

function buildTestApp({ includeRouterGatewayRouter = true, now = () => new Date() } = {}) {
  const commandRepository = createMemoryDurableCommandRepository({ now });
  const nonceRepository = createMemoryNonceRepository();
  const proxyHealthStore = createProxyHealthStore({ now });

  const routerGatewayRouter = includeRouterGatewayRouter
    ? (() => {
        const r = express.Router();
        r.post("/legacy-check", (req, res) => {
          res.json({ ok: true, echo: req.body?.ping ?? null });
        });
        return r;
      })()
    : undefined;

  const routerGatewayAgentRouter = createRouterGatewayAgentRouter({
    gatewayId: GATEWAY_ID,
    sharedSecret: AGENT_SECRET,
    nonceRepository,
    service: {
      pollAgent: async () => ({
        gatewayId: GATEWAY_ID,
        interfaceName: "wg0",
        gatewayPublicKey: Buffer.alloc(32, 41).toString("base64"),
        jobs: [],
        managedPeers: [],
        pendingRevocations: [],
      }),
      recordAgentStatus: async () => ({ ok: true }),
      recordJobResult: async () => ({ ok: true }),
    },
  });

  const gatewayProxyTransportRouter = createGatewayProxyTransportRouter({
    gatewayId: GATEWAY_ID,
    sharedSecret: PROXY_SECRET,
    commandRepository,
    nonceRepository,
    proxyHealthStore,
    now,
  });

  const app = createApp({
    allowedOrigins: ["https://xlink.example.test"],
    sessionSecret: SESSION_SECRET,
    allowMissingSessionStore: true,
    isDatabaseReady: () => true,
    routerGatewayRouter,
    routerGatewayAgentRouter,
    gatewayProxyTransportRouter,
    proxyHealthStore,
  });

  return { app, commandRepository, proxyHealthStore };
}

test("D4.1: createApp() preserves raw HTTP body for /api/router-gateway/management/poll and enforces HMAC, replay, and size limits", async () => {
  const fixedNow = new Date();
  const { app, commandRepository, proxyHealthStore } = buildTestApp({
    includeRouterGatewayRouter: true,
    now: () => fixedNow,
  });

  // Seed one queued command so we verify full poll -> result round trip through createApp()
  await commandRepository.createIntent({
    commandId: "d41-cmd-1",
    siteId: "site-d41",
    operation: "getRouterStatus",
    encryptedPayload: { iv: "a", authTag: "b", ciphertext: "c" },
    status: "queued",
    transport: "vps-proxy",
    routerId: ROUTER_ID,
    routerIdentity: ROUTER_IDENTITY,
    gatewayId: GATEWAY_ID,
    tunnelAddress: "10.89.0.10",
    expiresAt: new Date(fixedNow.getTime() + 90_000),
    purgeAt: new Date(fixedNow.getTime() + 86_400_000),
  });

  // 1) Correctly signed non-canonical raw JSON (extra whitespace) authenticates with 200
  const rawPollBody = `{  "gatewayId" : "${GATEWAY_ID}",  "routerHealth" : [ { "routerId" : "${ROUTER_ID}", "tunnelAddress" : "10.89.0.10", "managementConnectionStatus" : "connected", "routerOsStatus" : "authenticated", "lastCheckedAt" : "${fixedNow.toISOString()}" } ]  }`;
  const validPoll = signGatewayProxyRequest({
    secret: PROXY_SECRET,
    gatewayId: GATEWAY_ID,
    method: "POST",
    path: "/api/router-gateway/management/poll",
    body: rawPollBody,
    timestamp: fixedNow.getTime(),
  });
  const okPoll = await request(app)
    .post("/api/router-gateway/management/poll")
    .set(validPoll.headers)
    .send(validPoll.body)
    .expect(200);
  assert.equal(okPoll.body.commands.length, 1);
  assert.equal(okPoll.body.commands[0].commandId, "d41-cmd-1");
  assert.equal(proxyHealthStore.getProxyStatus().online, true);

  // 2) Replayed request (exact same nonce + signature + raw body) is rejected with 401
  await request(app)
    .post("/api/router-gateway/management/poll")
    .set(validPoll.headers)
    .send(validPoll.body)
    .expect(401);

  // 3) Invalid signature is rejected with 401
  const badSig = signGatewayProxyRequest({
    secret: PROXY_SECRET,
    gatewayId: GATEWAY_ID,
    method: "POST",
    path: "/api/router-gateway/management/poll",
    body: { gatewayId: GATEWAY_ID, routerHealth: [] },
    timestamp: fixedNow.getTime(),
  });
  await request(app)
    .post("/api/router-gateway/management/poll")
    .set({ ...badSig.headers, "X-XLink-Proxy-Signature": "0".repeat(64) })
    .send(badSig.body)
    .expect(401);

  // 4) Tampered raw body whitespace (invalidates raw-body HMAC) is rejected with 401
  const whitespaceTamper = signGatewayProxyRequest({
    secret: PROXY_SECRET,
    gatewayId: GATEWAY_ID,
    method: "POST",
    path: "/api/router-gateway/management/poll",
    body: `{"gatewayId":"${GATEWAY_ID}","routerHealth":[]}`,
    timestamp: fixedNow.getTime(),
  });
  await request(app)
    .post("/api/router-gateway/management/poll")
    .set(whitespaceTamper.headers)
    .send(`{ "gatewayId": "${GATEWAY_ID}", "routerHealth": [] }`)
    .expect(401);

  // 5) Command result endpoint also verifies raw-body HMAC and completes command
  const validResult = signGatewayProxyRequest({
    secret: PROXY_SECRET,
    gatewayId: GATEWAY_ID,
    method: "POST",
    path: "/api/router-gateway/management/commands/d41-cmd-1/result",
    body: `{ "gatewayId": "${GATEWAY_ID}", "routerId": "${ROUTER_ID}", "routerIdentity": "${ROUTER_IDENTITY}", "status": "succeeded", "result": { "connected": true } }`,
    timestamp: fixedNow.getTime(),
  });
  const okResult = await request(app)
    .post("/api/router-gateway/management/commands/d41-cmd-1/result")
    .set(validResult.headers)
    .send(validResult.body)
    .expect(200);
  assert.equal(okResult.body.ok, true);
  assert.equal(okResult.body.status, "succeeded");
  assert.equal((await commandRepository.get("d41-cmd-1")).status, "succeeded");

  // 6) Oversized management payload (>256kb) is rejected with 413
  const oversizedBody = JSON.stringify({
    gatewayId: GATEWAY_ID,
    routerHealth: [],
    padding: "x".repeat(300 * 1024),
  });
  const oversized = signGatewayProxyRequest({
    secret: PROXY_SECRET,
    gatewayId: GATEWAY_ID,
    method: "POST",
    path: "/api/router-gateway/management/poll",
    body: oversizedBody,
    timestamp: fixedNow.getTime(),
  });
  await request(app)
    .post("/api/router-gateway/management/poll")
    .set(oversized.headers)
    .send(oversized.body)
    .expect(413);

  // 7) Existing non-management router gateway routes continue to work
  const agentPoll = signRouterGatewayRequest({
    secret: AGENT_SECRET,
    gatewayId: GATEWAY_ID,
    method: "POST",
    path: "/api/router-gateway/agent/poll",
    body: {},
    timestamp: fixedNow.getTime(),
  });
  const okAgent = await request(app)
    .post("/api/router-gateway/agent/poll")
    .set(agentPoll.headers)
    .send(agentPoll.body)
    .expect(200);
  assert.equal(okAgent.body.gatewayId, GATEWAY_ID);

  const okLegacy = await request(app)
    .post("/api/router-gateway/legacy-check")
    .set("Content-Type", "application/json")
    .send(JSON.stringify({ ping: "pong" }))
    .expect(200);
  assert.deepEqual(okLegacy.body, { ok: true, echo: "pong" });
});

test("D4.1: createApp() with production router wiring (agent + management proxy only) authenticates signed poll", async () => {
  const fixedNow = new Date("2026-12-24T01:15:00.000Z");
  const { app } = buildTestApp({
    includeRouterGatewayRouter: false,
    now: () => fixedNow,
  });

  const signedPoll = signGatewayProxyRequest({
    secret: PROXY_SECRET,
    gatewayId: GATEWAY_ID,
    method: "POST",
    path: "/api/router-gateway/management/poll",
    body: { gatewayId: GATEWAY_ID, routerHealth: [] },
    timestamp: fixedNow.getTime(),
  });
  const res = await request(app)
    .post("/api/router-gateway/management/poll")
    .set(signedPoll.headers)
    .send(signedPoll.body)
    .expect(200);
  assert.deepEqual(res.body.commands, []);
});
