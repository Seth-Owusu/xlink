import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import tls from "node:tls";
import { createJsonPeerStateStore, createRouterGatewayAgent, createWireGuardController } from "../gatewayAgent.js";
import { signRouterGatewayRequest } from "../routerGateway.js";
import {
  routerGatewayProtocolCapabilities,
  routerGatewayProtocolVersion,
} from "../routerGatewayProtocol.js";
import { encryptRouterManagementJobCredentials } from "../routerManagement.js";

const gatewayId = "edge-gateway-1";
const gatewaySecret = "gateway-test-secret-with-at-least-32-characters";
const gatewayPublicKey = Buffer.alloc(32, 9).toString("base64");
const routerPublicKey = Buffer.alloc(32, 1).toString("base64");
const routerIdentity = "00000000-0000-4000-8000-000000000001";
const jobId = "00000000-0000-4000-8000-000000000002";
const peerAddress = "10.89.0.2";
const managementRequestId = "00000000-0000-4000-8000-000000000003";
const managementRouterId = "607f1f77bcf86cd799439011";
const managementCaCertificate = tls.rootCertificates[0];

function fakeWireGuard({ peers = new Map(), commandLog = [] } = {}) {
  const latestHandshake = new Map();
  const transfers = new Map();
  const execFileImpl = async (_binary, args, _options) => {
    commandLog.push([...args]);
    let stdout = "";
    if (args[0] === "show" && args[2] === "public-key") {
      stdout = gatewayPublicKey;
    } else if (args[0] === "show" && args[2] === "peers") {
      stdout = [...peers.keys()].join("\n");
    } else if (args[0] === "show" && args[2] === "allowed-ips") {
      stdout = [...peers].map(([key, ips]) => `${key}\t${ips.join(",") || "(none)"}`).join("\n");
    } else if (args[0] === "show" && args[2] === "latest-handshakes") {
      stdout = [...peers.keys()].map((key) => `${key}\t${latestHandshake.get(key) ?? 0}`).join("\n");
    } else if (args[0] === "show" && args[2] === "transfer") {
      stdout = [...peers.keys()].map((key) => `${key}\t${transfers.get(key)?.[0] ?? 0}\t${transfers.get(key)?.[1] ?? 0}`).join("\n");
    } else if (args[0] === "set" && args[2] === "peer") {
      const key = args[3];
      if (args[4] === "remove") {
        peers.delete(key);
        latestHandshake.delete(key);
        transfers.delete(key);
      } else {
        peers.set(key, args[5].split(","));
      }
    } else {
      throw Object.assign(new Error("Unexpected command."), { code: 1 });
    }
    return { stdout };
  };
  return { execFileImpl, peers, commandLog };
}

function makeJob(operation = "provision") {
  return {
    jobId,
    routerId: "607f1f77bcf86cd799439011",
    routerIdentity,
    operation,
    publicKey: routerPublicKey,
    tunnelAddress: peerAddress,
    allowedIps: [`${peerAddress}/32`],
  };
}

function makeManagedPeer(overrides = {}) {
  const peer = {
    routerIdentity,
    publicKey: routerPublicKey,
    tunnelAddress: peerAddress,
    allowedIps: [`${peerAddress}/32`],
    ...overrides,
  };
  return { ...peer, allowedIps: [...peer.allowedIps] };
}

function samePeer(left, right) {
  return left.routerIdentity === right.routerIdentity &&
    left.publicKey === right.publicKey &&
    left.tunnelAddress === right.tunnelAddress &&
    left.allowedIps.length === right.allowedIps.length &&
    left.allowedIps.every((allowedIp, index) => allowedIp === right.allowedIps[index]);
}

function makeMemoryPeerStateStore(initialPeers = [], { onUpsert } = {}) {
  const peers = initialPeers.map((peer) => makeManagedPeer(peer));
  return {
    async list() {
      return peers.map((peer) => makeManagedPeer(peer));
    },
    async upsert(peer) {
      const conflicts = peers.filter((entry) =>
        entry.routerIdentity === peer.routerIdentity ||
        entry.publicKey === peer.publicKey ||
        entry.tunnelAddress === peer.tunnelAddress
      );
      if (conflicts.length > 0) {
        if (conflicts.length === 1 && samePeer(conflicts[0], peer)) return;
        throw Object.assign(new Error("Peer ownership conflict."), {
          code: "peer_ownership_unverified",
        });
      }
      peers.push(makeManagedPeer(peer));
      onUpsert?.(makeManagedPeer(peer));
    },
    async remove(peer) {
      const index = peers.findIndex((entry) => samePeer(entry, peer));
      if (index < 0) {
        throw Object.assign(new Error("Peer ownership is missing."), {
          code: "peer_ownership_unverified",
        });
      }
      peers.splice(index, 1);
    },
  };
}

test("WireGuard controller provisions and revokes only the specified public peer", async () => {
  const fake = fakeWireGuard();
  const controller = createWireGuardController({
    interfaceName: "wg0",
    expectedGatewayPublicKey: gatewayPublicKey,
    peerStateStore: makeMemoryPeerStateStore(),
    execFileImpl: fake.execFileImpl,
  });

  await controller.provision(makeJob());
  assert.deepEqual(fake.peers.get(routerPublicKey), [`${peerAddress}/32`]);
  assert.equal(fake.commandLog.some((args) => args.includes("dump")), false);
  assert.equal(fake.commandLog.flat().includes(gatewaySecret), false);

  await controller.revoke(makeJob("revoke"));
  assert.equal(fake.peers.has(routerPublicKey), false);
});

test("WireGuard controller rejects an allowed-IP conflict without changing the existing peer", async () => {
  const otherKey = Buffer.alloc(32, 2).toString("base64");
  const fake = fakeWireGuard({ peers: new Map([[otherKey, [`${peerAddress}/32`]]]) });
  const controller = createWireGuardController({
    interfaceName: "wg0",
    expectedGatewayPublicKey: gatewayPublicKey,
    peerStateStore: makeMemoryPeerStateStore(),
    execFileImpl: fake.execFileImpl,
  });

  await assert.rejects(controller.provision(makeJob()), (error) =>
    error.code === "peer_configuration_mismatch"
  );
  assert.deepEqual(fake.peers.get(otherKey), [`${peerAddress}/32`]);
  assert.equal(fake.peers.has(routerPublicKey), false);
});

test("matching public key does not authorize an unmanaged peer", async () => {
  const existingIps = ["10.89.0.77/32"];
  const fake = fakeWireGuard({ peers: new Map([[routerPublicKey, existingIps]]) });
  const controller = createWireGuardController({
    interfaceName: "wg0",
    expectedGatewayPublicKey: gatewayPublicKey,
    peerStateStore: makeMemoryPeerStateStore(),
    execFileImpl: fake.execFileImpl,
  });

  await assert.rejects(controller.provision(makeJob()), (error) =>
    error.code === "peer_ownership_unverified"
  );
  await assert.rejects(controller.revoke(makeJob("revoke")), (error) =>
    error.code === "peer_ownership_unverified"
  );
  assert.deepEqual(fake.peers.get(routerPublicKey), existingIps);
  assert.equal(fake.commandLog.some((args) => args[0] === "set"), false);
});

test("revocation preserves a saved XLINK peer if its live allowed IPs have changed", async () => {
  const liveAllowedIps = ["192.0.2.0/24"];
  const fake = fakeWireGuard({ peers: new Map([[routerPublicKey, liveAllowedIps]]) });
  const controller = createWireGuardController({
    interfaceName: "wg0",
    expectedGatewayPublicKey: gatewayPublicKey,
    peerStateStore: makeMemoryPeerStateStore([makeManagedPeer()]),
    execFileImpl: fake.execFileImpl,
  });

  await assert.rejects(controller.revoke(makeJob("revoke")), (error) =>
    error.code === "peer_ownership_unverified"
  );
  assert.deepEqual(fake.peers.get(routerPublicKey), liveAllowedIps);
  assert.equal(fake.commandLog.some((args) => args[0] === "set" && args[4] === "remove"), false);
});

test("missing and corrupted ownership state fail closed for an existing peer", async () => {
  const directory = await mkdtemp(join(tmpdir(), "xlink-gateway-ownership-"));
  const statePath = join(directory, "peers.json");
  const existingIps = ["10.89.0.77/32"];
  const fake = fakeWireGuard({ peers: new Map([[routerPublicKey, existingIps]]) });
  try {
    const missingStateController = createWireGuardController({
      interfaceName: "wg0",
      expectedGatewayPublicKey: gatewayPublicKey,
      peerStateStore: createJsonPeerStateStore({ filePath: statePath }),
      execFileImpl: fake.execFileImpl,
    });
    await assert.rejects(missingStateController.provision(makeJob()), (error) =>
      error.code === "peer_ownership_unverified"
    );
    await assert.rejects(missingStateController.revoke(makeJob("revoke")), (error) =>
      error.code === "peer_ownership_unverified"
    );
    assert.deepEqual(fake.peers.get(routerPublicKey), existingIps);
    assert.equal(fake.commandLog.some((args) => args[0] === "set"), false);

    await writeFile(statePath, "{invalid json", "utf8");
    const corruptedStateController = createWireGuardController({
      interfaceName: "wg0",
      expectedGatewayPublicKey: gatewayPublicKey,
      peerStateStore: createJsonPeerStateStore({ filePath: statePath }),
      execFileImpl: fake.execFileImpl,
    });
    const commandsBefore = fake.commandLog.length;
    await assert.rejects(corruptedStateController.provision(makeJob()), (error) =>
      error.code === "peer_ownership_unverified"
    );
    await assert.rejects(corruptedStateController.revoke(makeJob("revoke")), (error) =>
      error.code === "peer_ownership_unverified"
    );
    assert.equal(fake.commandLog.length, commandsBefore);
    assert.deepEqual(fake.peers.get(routerPublicKey), existingIps);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("provision retry reuses persisted ownership after a failed WireGuard command", async () => {
  const fake = fakeWireGuard();
  const peerStateStore = makeMemoryPeerStateStore();
  let failNextSet = true;
  const execFileImpl = async (binary, args, options) => {
    if (args[0] === "set" && failNextSet) {
      failNextSet = false;
      throw Object.assign(new Error("simulated command failure"), { code: 1 });
    }
    return fake.execFileImpl(binary, args, options);
  };
  const controller = createWireGuardController({
    interfaceName: "wg0",
    expectedGatewayPublicKey: gatewayPublicKey,
    peerStateStore,
    execFileImpl,
  });

  await assert.rejects(controller.provision(makeJob()), (error) =>
    error.code === "wg_command_failed"
  );
  assert.equal(fake.peers.has(routerPublicKey), false);
  assert.deepEqual(await peerStateStore.list(), [makeManagedPeer()]);

  await controller.provision(makeJob());
  assert.deepEqual(fake.peers.get(routerPublicKey), [`${peerAddress}/32`]);
  assert.deepEqual(await peerStateStore.list(), [makeManagedPeer()]);
});

test("agent reconciliation repairs allowed-IP drift for the registered peer", async () => {
  const incorrectAddress = "10.89.0.77/32";
  const fake = fakeWireGuard({ peers: new Map([[routerPublicKey, [incorrectAddress]]]) });
  const statusReports = [];
  const agent = createRouterGatewayAgent({
    backendUrl: "https://api.example.test",
    gatewayId,
    sharedSecret: gatewaySecret,
    interfaceName: "wg0",
    gatewayPublicKey,
    execFileImpl: fake.execFileImpl,
    fetchImpl: async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/agent/poll")) {
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              gatewayId,
              interfaceName: "wg0",
              gatewayPublicKey,
              protocolVersion: routerGatewayProtocolVersion,
              capabilities: routerGatewayProtocolCapabilities,
              pendingRevocations: [],
              managementRequests: [],
              jobs: [],
              managedPeers: [{
                routerIdentity,
                publicKey: routerPublicKey,
                tunnelAddress: peerAddress,
                allowedIps: [`${peerAddress}/32`],
              }],
            });
          },
        };
      }
      if (path.endsWith("/agent/status")) {
        statusReports.push(true);
        return { ok: true, status: 200, async text() { return ""; } };
      }
      throw new Error("Unexpected gateway request.");
    },
    peerStateStore: makeMemoryPeerStateStore([makeManagedPeer()]),
    logger: { warn() {} },
  });

  await agent.pollOnce();
  assert.deepEqual(fake.peers.get(routerPublicKey), [`${peerAddress}/32`]);
  assert.equal(statusReports.length, 1);
});

test("agent executes only a peer-owned management read and returns sanitized results", async () => {
  const fake = fakeWireGuard({
    peers: new Map([[routerPublicKey, [`${peerAddress}/32`]]]),
  });
  const managementCredentials = {
    username: "xlink-readonly",
    password: "dummy-router-password",
    caCertificate: managementCaCertificate,
  };
  const managementContext = {
    routerId: managementRouterId,
    gatewayId,
    requestId: managementRequestId,
    routerIdentity,
    operation: "interfaces",
  };
  const encryptedCredentials = encryptRouterManagementJobCredentials(
    managementCredentials,
    gatewaySecret,
    managementContext,
  );
  const resultReports = [];
  const connectorCalls = [];
  const agent = createRouterGatewayAgent({
    backendUrl: "https://api.example.test",
    gatewayId,
    sharedSecret: gatewaySecret,
    interfaceName: "wg0",
    gatewayPublicKey,
    execFileImpl: fake.execFileImpl,
    peerStateStore: makeMemoryPeerStateStore([makeManagedPeer()]),
    managementRequestImpl: async (request) => {
      connectorCalls.push(request);
      return [{
        name: "ether1",
        type: "ether",
        running: true,
        disabled: false,
        password: "must-not-escape",
      }];
    },
    fetchImpl: async (url, options) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/agent/poll")) {
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              gatewayId,
              interfaceName: "wg0",
              gatewayPublicKey,
              protocolVersion: routerGatewayProtocolVersion,
              capabilities: routerGatewayProtocolCapabilities,
              pendingRevocations: [],
              jobs: [],
              managedPeers: [makeManagedPeer()],
              managementRequests: [{
                requestId: managementRequestId,
                routerId: managementRouterId,
                routerIdentity,
                gatewayId,
                tunnelAddress: peerAddress,
                operation: "interfaces",
                encryptedCredentials,
              }],
            });
          },
        };
      }
      if (path.endsWith(`/agent/management-requests/${managementRequestId}/result`)) {
        resultReports.push(JSON.parse(options.body));
        return { ok: true, status: 200, async text() { return ""; } };
      }
      if (path.endsWith("/agent/status")) {
        return { ok: true, status: 200, async text() { return ""; } };
      }
      throw new Error("Unexpected gateway request.");
    },
    logger: { warn() {} },
  });

  await agent.pollOnce();

  assert.equal(connectorCalls.length, 1);
  assert.equal(connectorCalls[0].address, peerAddress);
  assert.equal(connectorCalls[0].path, "/rest/interface");
  assert.equal(resultReports.length, 1);
  assert.deepEqual(resultReports[0], {
    success: true,
    result: {
      interfaces: [{
        name: "ether1",
        type: "ether",
        running: true,
        disabled: false,
      }],
    },
  });
  assert.equal(JSON.stringify(resultReports[0]).includes("must-not-escape"), false);
  assert.equal(JSON.stringify(resultReports[0]).includes(managementCredentials.password), false);
});

test("agent rejects a management destination that differs from saved XLINK peer ownership", async () => {
  const fake = fakeWireGuard({
    peers: new Map([[routerPublicKey, [`${peerAddress}/32`]]]),
  });
  const operation = "interfaces";
  const encryptedCredentials = encryptRouterManagementJobCredentials({
    username: "xlink-readonly",
    password: "dummy-router-password",
    caCertificate: managementCaCertificate,
  }, gatewaySecret, {
    routerId: managementRouterId,
    gatewayId,
    requestId: managementRequestId,
    routerIdentity,
    operation,
  });
  const resultReports = [];
  let connectorCalls = 0;
  const agent = createRouterGatewayAgent({
    backendUrl: "https://api.example.test",
    gatewayId,
    sharedSecret: gatewaySecret,
    interfaceName: "wg0",
    gatewayPublicKey,
    execFileImpl: fake.execFileImpl,
    peerStateStore: makeMemoryPeerStateStore([makeManagedPeer()]),
    managementRequestImpl: async () => {
      connectorCalls += 1;
      return [];
    },
    fetchImpl: async (url, options) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/agent/poll")) {
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              gatewayId,
              interfaceName: "wg0",
              gatewayPublicKey,
              jobs: [],
              managedPeers: [makeManagedPeer()],
              managementRequests: [{
                requestId: managementRequestId,
                routerId: managementRouterId,
                routerIdentity,
                gatewayId,
                tunnelAddress: "10.89.0.99",
                operation,
                encryptedCredentials,
              }],
            });
          },
        };
      }
      if (path.endsWith(`/agent/management-requests/${managementRequestId}/result`)) {
        resultReports.push(JSON.parse(options.body));
        return { ok: true, status: 200, async text() { return ""; } };
      }
      if (path.endsWith("/agent/status")) {
        return { ok: true, status: 200, async text() { return ""; } };
      }
      throw new Error("Unexpected gateway request.");
    },
    logger: { warn() {} },
  });

  await agent.pollOnce();

  assert.equal(connectorCalls, 0);
  assert.deepEqual(resultReports, [{
    success: false,
    errorCode: "router_peer_unverified",
  }]);
});

test("agent preserves peer ownership state while backend revocation is pending or failed", async () => {
  const fake = fakeWireGuard({
    peers: new Map([[routerPublicKey, [`${peerAddress}/32`]]]),
  });
  const stateStore = makeMemoryPeerStateStore([makeManagedPeer()]);
  const agent = createRouterGatewayAgent({
    backendUrl: "https://api.example.test",
    gatewayId,
    sharedSecret: gatewaySecret,
    interfaceName: "wg0",
    gatewayPublicKey,
    execFileImpl: fake.execFileImpl,
    fetchImpl: async (url) => {
      if (new URL(url).pathname.endsWith("/agent/poll")) {
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              gatewayId,
              interfaceName: "wg0",
              gatewayPublicKey,
              jobs: [],
              managedPeers: [],
              pendingRevocations: [routerIdentity],
            });
          },
        };
      }
      return { ok: true, status: 200, async text() { return ""; } };
    },
    peerStateStore: stateStore,
    logger: { warn() {} },
  });

  await agent.pollOnce();

  assert.deepEqual(fake.peers.get(routerPublicKey), [`${peerAddress}/32`]);
  assert.deepEqual(await stateStore.list(), [makeManagedPeer()]);
  assert.equal(fake.commandLog.some((args) => args[4] === "remove"), false);
});

test("gateway peer state is persisted without private-key fields", async () => {
  const directory = await mkdtemp(join(tmpdir(), "xlink-gateway-agent-"));
  try {
    const store = createJsonPeerStateStore({ filePath: join(directory, "peers.json") });
    assert.deepEqual(await store.list(), []);
    await store.upsert({
      routerIdentity,
      publicKey: routerPublicKey,
      tunnelAddress: peerAddress,
      allowedIps: [`${peerAddress}/32`],
    });
    const persistedState = await readFile(join(directory, "peers.json"), "utf8");
    assert.equal(persistedState.includes("privateKey"), false);
    assert.deepEqual(await store.list(), [{
      routerIdentity,
      publicKey: routerPublicKey,
      tunnelAddress: peerAddress,
      allowedIps: [`${peerAddress}/32`],
    }]);
    await store.remove(makeManagedPeer());
    assert.deepEqual(await store.list(), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent restart reconciles a peer only from persisted ownership state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "xlink-gateway-restart-"));
  const statePath = join(directory, "peers.json");
  const fake = fakeWireGuard();
  try {
    const firstStore = createJsonPeerStateStore({ filePath: statePath });
    const firstController = createWireGuardController({
      interfaceName: "wg0",
      expectedGatewayPublicKey: gatewayPublicKey,
      peerStateStore: firstStore,
      execFileImpl: fake.execFileImpl,
    });
    await firstController.provision(makeJob());
    assert.deepEqual(await firstStore.list(), [makeManagedPeer()]);

    const restartedStore = createJsonPeerStateStore({ filePath: statePath });
    const agent = createRouterGatewayAgent({
      backendUrl: "https://api.example.test",
      gatewayId,
      sharedSecret: gatewaySecret,
      interfaceName: "wg0",
      gatewayPublicKey,
      execFileImpl: fake.execFileImpl,
      peerStateStore: restartedStore,
      fetchImpl: async (url) => {
        const path = new URL(url).pathname;
        if (path.endsWith("/agent/poll")) {
          return {
            ok: true,
            status: 200,
            async text() {
              return JSON.stringify({
                gatewayId,
                interfaceName: "wg0",
                gatewayPublicKey,
                jobs: [],
                managedPeers: [makeManagedPeer()],
              });
            },
          };
        }
        return { ok: true, status: 200, async text() { return ""; } };
      },
      logger: { warn() {} },
    });

    await agent.pollOnce();
    assert.deepEqual(fake.peers.get(routerPublicKey), [`${peerAddress}/32`]);
    assert.deepEqual(await restartedStore.list(), [makeManagedPeer()]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("agent authenticates outbound requests and reports actual interface state", async () => {
  const fake = fakeWireGuard();
  const nonceSet = new Set();
  const recordedSnapshots = [];
  const service = {
    async pollAgent() {
      return {
        gatewayId,
        interfaceName: "wg0",
        gatewayPublicKey,
        jobs: [],
        managedPeers: [],
      };
    },
    async recordAgentSnapshot(snapshot) {
      recordedSnapshots.push(snapshot);
      return { status: "online" };
    },
  };
  const serverFetch = async (url, init) => {
    const path = new URL(url).pathname.replace("/api/router-gateway", "");
    const parsedBody = JSON.parse(init.body);
    const signed = signRouterGatewayRequest({
      secret: gatewaySecret,
      gatewayId,
      method: "POST",
      path: new URL(url).pathname,
      body: parsedBody,
      timestamp: Number(init.headers["X-XLINK-Gateway-Timestamp"]),
      nonce: init.headers["X-XLINK-Gateway-Nonce"],
    });
    assert.equal(signed.headers["X-XLINK-Gateway-Signature"], init.headers["X-XLINK-Gateway-Signature"]);
    assert.equal(init.headers["X-XLINK-Gateway-Id"], gatewayId);
    const nonce = init.headers["X-XLINK-Gateway-Nonce"];
    assert.equal(nonceSet.has(nonce), false);
    nonceSet.add(nonce);
    if (path === "/agent/poll") {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify(await service.pollAgent());
        },
      };
    }
    assert.equal(path, "/agent/status");
    await service.recordAgentSnapshot(parsedBody);
    return { ok: true, status: 200, async text() { return JSON.stringify({ status: "online" }); } };
  };
  const agent = createRouterGatewayAgent({
    backendUrl: "https://api.example.test",
    gatewayId,
    sharedSecret: gatewaySecret,
    interfaceName: "wg0",
    gatewayPublicKey,
    fetchImpl: serverFetch,
    execFileImpl: fake.execFileImpl,
    peerStateStore: makeMemoryPeerStateStore(),
    logger: { warn() {} },
  });

  const result = await agent.pollOnce();
  assert.deepEqual(result, { jobsProcessed: 0, peerReports: 0 });
  assert.equal(recordedSnapshots.length, 1);
  assert.equal(recordedSnapshots[0].gatewayPublicKey, gatewayPublicKey);
  assert.equal(recordedSnapshots[0].interfaceName, "wg0");
});

test("agent provisions an allowlisted job, acknowledges it, persists peer state, and reports live status", async () => {
  const fake = fakeWireGuard();
  const stateWrites = [];
  const jobResults = [];
  const statusReports = [];
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsedUrl = new URL(url);
    const path = parsedUrl.pathname;
    const body = JSON.parse(init.body);
    const signature = signRouterGatewayRequest({
      secret: gatewaySecret,
      gatewayId,
      method: "POST",
      path,
      body,
      timestamp: Number(init.headers["X-XLINK-Gateway-Timestamp"]),
      nonce: init.headers["X-XLINK-Gateway-Nonce"],
    });
    assert.equal(signature.headers["X-XLINK-Gateway-Signature"], init.headers["X-XLINK-Gateway-Signature"]);
    calls.push(path);
    if (path === "/api/router-gateway/agent/poll") {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            gatewayId,
            interfaceName: "wg0",
            gatewayPublicKey,
            jobs: [makeJob()],
            managedPeers: [],
          });
        },
      };
    }
    if (path.endsWith(`/jobs/${jobId}/result`)) {
      jobResults.push(body);
      return { ok: true, status: 200, async text() { return JSON.stringify({ status: "succeeded" }); } };
    }
    assert.equal(path, "/api/router-gateway/agent/status");
    statusReports.push(body);
    return { ok: true, status: 200, async text() { return JSON.stringify({ status: "online" }); } };
  };
  const agent = createRouterGatewayAgent({
    backendUrl: "https://api.example.test",
    gatewayId,
    sharedSecret: gatewaySecret,
    interfaceName: "wg0",
    gatewayPublicKey,
    fetchImpl,
    execFileImpl: fake.execFileImpl,
    peerStateStore: makeMemoryPeerStateStore([], {
      onUpsert(peer) { stateWrites.push(peer); },
    }),
    logger: { warn() {} },
  });

  const result = await agent.pollOnce();
  assert.equal(result.jobsProcessed, 1);
  assert.deepEqual(jobResults, [{ success: true }]);
  assert.deepEqual(fake.peers.get(routerPublicKey), [`${peerAddress}/32`]);
  assert.equal(stateWrites.length, 1);
  assert.equal(stateWrites[0].publicKey, routerPublicKey);
  assert.equal(statusReports.length, 1);
  assert.equal(statusReports[0].peers[0].publicKey, routerPublicKey);
  assert.ok(calls.includes(`/api/router-gateway/agent/jobs/${jobId}/result`));
});

test("agent retries a failed acknowledgment without reporting an applied peer operation as failed", async () => {
  const fake = fakeWireGuard();
  const acknowledgments = [];
  let resultAttempts = 0;
  const agent = createRouterGatewayAgent({
    backendUrl: "https://api.example.test",
    gatewayId,
    sharedSecret: gatewaySecret,
    interfaceName: "wg0",
    gatewayPublicKey,
    execFileImpl: fake.execFileImpl,
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/agent/poll")) {
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              gatewayId,
              interfaceName: "wg0",
              gatewayPublicKey,
              jobs: [makeJob()],
              managedPeers: [],
            });
          },
        };
      }
      if (path.endsWith(`/jobs/${jobId}/result`)) {
        const body = JSON.parse(init.body);
        acknowledgments.push(body);
        resultAttempts += 1;
        return {
          ok: resultAttempts > 1,
          status: resultAttempts > 1 ? 200 : 503,
          async text() { return ""; },
        };
      }
      if (path.endsWith("/agent/status")) {
        return { ok: true, status: 200, async text() { return ""; } };
      }
      throw new Error("Unexpected gateway request.");
    },
    peerStateStore: makeMemoryPeerStateStore(),
    logger: { warn() {} },
  });

  await assert.rejects(agent.pollOnce(), /rejected the request \(503\)/);
  assert.deepEqual(fake.peers.get(routerPublicKey), [`${peerAddress}/32`]);
  assert.deepEqual(acknowledgments, [{ success: true }]);

  await agent.pollOnce();
  assert.deepEqual(acknowledgments, [{ success: true }, { success: true }]);
});
