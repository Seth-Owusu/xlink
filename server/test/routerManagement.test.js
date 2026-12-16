import assert from "node:assert/strict";
import test from "node:test";
import tls from "node:tls";
import { RouterManagementCredential } from "../models/RouterManagementCredential.js";
import { RouterManagementRequest } from "../models/RouterManagementRequest.js";
import {
  decryptRouterManagementCredentials,
  decryptRouterManagementJobCredentials,
  encryptRouterManagementCredentials,
  encryptRouterManagementJobCredentials,
  executeRouterManagementRead,
  isPrivateRouterTunnelAddress,
  validateRouterManagementResult,
} from "../routerManagement.js";
import { provisionRouterManagementCredentials } from "../setRouterManagementCredentials.js";

const sharedSecret = "test-router-gateway-secret-long-enough-for-aes-256";
const credentialStorageKey = "test-management-credential-storage-key-32-chars";
const caCertificate = tls.rootCertificates[0];
const credentials = {
  username: "xlink-readonly",
  password: "dummy-router-password",
  caCertificate,
};
const credentialContext = {
  routerId: "607f1f77bcf86cd799439011",
  gatewayId: "edge-gateway-1",
};

test("RouterOS credentials are encrypted and bound to their router and gateway", () => {
  const encrypted = encryptRouterManagementCredentials(
    credentials,
    sharedSecret,
    credentialContext,
  );
  const serialized = JSON.stringify(encrypted);

  assert.equal(serialized.includes(credentials.username), false);
  assert.equal(serialized.includes(credentials.password), false);
  assert.deepEqual(
    decryptRouterManagementCredentials(encrypted, sharedSecret, credentialContext),
    credentials,
  );
  assert.throws(() => decryptRouterManagementCredentials(encrypted, sharedSecret, {
    ...credentialContext,
    routerId: "607f1f77bcf86cd799439022",
  }));
  assert.throws(() => decryptRouterManagementCredentials(encrypted, sharedSecret, {
    ...credentialContext,
    gatewayId: "another-gateway",
  }));
});

test("per-request credentials are bound to the exact operation and router identity", () => {
  const context = {
    ...credentialContext,
    requestId: "00000000-0000-4000-8000-000000000001",
    routerIdentity: "00000000-0000-4000-8000-000000000002",
    operation: "interfaces",
  };
  const encrypted = encryptRouterManagementJobCredentials(
    credentials,
    sharedSecret,
    context,
  );

  assert.deepEqual(
    decryptRouterManagementJobCredentials(encrypted, sharedSecret, context),
    credentials,
  );
  assert.throws(() => decryptRouterManagementJobCredentials(encrypted, sharedSecret, {
    ...context,
    operation: "active_hotspot_users",
  }));
});

test("stored credentials use a key separate from the gateway agent secret", () => {
  const encrypted = encryptRouterManagementCredentials(
    credentials,
    credentialStorageKey,
    credentialContext,
  );

  assert.deepEqual(
    decryptRouterManagementCredentials(encrypted, credentialStorageKey, credentialContext),
    credentials,
  );
  assert.throws(() =>
    decryptRouterManagementCredentials(encrypted, sharedSecret, credentialContext)
  );
});

test("only private IPv4 tunnel destinations are accepted", () => {
  for (const address of ["10.89.0.2", "172.20.1.2", "192.168.5.4"]) {
    assert.equal(isPrivateRouterTunnelAddress(address), true);
  }
  for (const address of ["8.8.8.8", "169.254.1.1", "::1", "not-an-address"]) {
    assert.equal(isPrivateRouterTunnelAddress(address), false);
  }
});

test("read-only overview uses fixed HTTPS REST paths and removes unapproved fields", async () => {
  const calls = [];
  const requestImpl = async (request) => {
    calls.push(request);
    if (request.path === "/rest/system/identity") {
      return { name: "Router A", secret: "must-not-escape" };
    }
    if (request.path === "/rest/system/resource") {
      return {
        version: "7.16.2",
        uptime: "1d2h",
        "cpu-load": "12",
        "total-memory": "1000",
        "free-memory": "400",
        secret: "must-not-escape",
      };
    }
    if (request.path === "/rest/interface") {
      return [{
        name: "ether1",
        type: "ether",
        running: true,
        disabled: false,
        secret: "must-not-escape",
      }];
    }
    throw new Error("Unexpected RouterOS request path.");
  };

  const result = await executeRouterManagementRead({
    operation: "overview",
    tunnelAddress: "10.89.0.2",
    credentials,
    requestImpl,
  });

  assert.deepEqual(calls.map(({ path }) => path).sort(), [
    "/rest/interface",
    "/rest/system/identity",
    "/rest/system/resource",
  ]);
  assert.ok(calls.every(({ address, timeoutMs, maximumBytes }) =>
    address === "10.89.0.2" &&
    timeoutMs === 8000 &&
    maximumBytes === 64 * 1024
  ));
  assert.deepEqual(result, {
    identity: "Router A",
    routerOsVersion: "7.16.2",
    uptime: "1d2h",
    cpuLoad: 12,
    totalMemory: 1000,
    freeMemory: 400,
    interfaces: [{
      name: "ether1",
      type: "ether",
      running: true,
      disabled: false,
    }],
  });
  assert.equal(JSON.stringify(result).includes("must-not-escape"), false);
});

test("arbitrary destinations and non-allowlisted operations never reach the connector", async () => {
  let requests = 0;
  const requestImpl = async () => {
    requests += 1;
    return [];
  };

  await assert.rejects(executeRouterManagementRead({
    operation: "interfaces",
    tunnelAddress: "203.0.113.10",
    credentials,
    requestImpl,
  }), (error) => error.code === "router_offline");
  await assert.rejects(executeRouterManagementRead({
    operation: "set_firewall_rule",
    tunnelAddress: "10.89.0.2",
    credentials,
    requestImpl,
  }), (error) => error.code === "router_api_unavailable");
  assert.equal(requests, 0);
});

test("read connector preserves timeout and response-size errors without returning partial data", async () => {
  for (const code of ["router_timeout", "router_response_too_large", "router_authentication_failed"]) {
    await assert.rejects(executeRouterManagementRead({
      operation: "interfaces",
      tunnelAddress: "10.89.0.2",
      credentials,
      requestImpl: async () => {
        throw Object.assign(new Error("synthetic transport failure"), { code });
      },
    }), (error) => error.code === code);
  }
});

test("backend accepts only operation-shaped bounded read results", () => {
  assert.throws(() => validateRouterManagementResult("interfaces", {
    interfaces: [],
    command: "/system reboot",
  }));
  assert.throws(() => validateRouterManagementResult("interfaces", {
    interfaces: "not-an-array",
  }));
  assert.throws(() => validateRouterManagementResult("overview", {
    identity: "Router A",
    routerOsVersion: "7.16",
    uptime: "1h",
    cpuLoad: 1,
    totalMemory: 1024,
    freeMemory: 512,
    interfaces: [],
    password: "must-not-escape",
  }));
  const oversizedSessions = {
    sessions: Array.from({ length: 100 }, () => ({
      user: "x".repeat(128),
      address: "x".repeat(128),
      "mac-address": "x".repeat(128),
      uptime: "x".repeat(128),
    })),
    truncated: false,
  };
  assert.throws(
    () => validateRouterManagementResult("active_hotspot_users", oversizedSessions),
    (error) => error.code === "router_response_too_large",
  );
});

test("credential CLI fails closed without a separate storage key or interactive terminal", async () => {
  const options = {
    routerId: "607f1f77bcf86cd799439011",
    actorId: "507f1f77bcf86cd799439011",
    mongoUri: "mongodb://127.0.0.1:27017/xlink-test-only",
    gatewayId: "edge-gateway-1",
    sharedSecret,
    managementEnabled: true,
    interactive: true,
  };
  await assert.rejects(
    provisionRouterManagementCredentials(options),
    /ROUTER_MANAGEMENT_CREDENTIAL_KEY/,
  );
  await assert.rejects(
    provisionRouterManagementCredentials({
      ...options,
      managementCredentialKey: credentialStorageKey,
      interactive: false,
    }),
    /interactive terminal/,
  );
  await assert.rejects(
    provisionRouterManagementCredentials({
      ...options,
      managementEnabled: false,
      managementCredentialKey: credentialStorageKey,
    }),
    /ROUTER_MANAGEMENT_ENABLED=true/,
  );
});

test("credential ciphertext is excluded by default and request indexes bound active work", () => {
  assert.equal(
    RouterManagementCredential.schema.path("encryptedCredentials").options.select,
    false,
  );
  assert.equal(
    RouterManagementRequest.schema.path("encryptedCredentials").options.select,
    false,
  );
  const indexes = RouterManagementRequest.schema.indexes();
  assert.ok(indexes.some(([keys, options]) =>
    keys.routerIdentity === 1 &&
    options.unique === true &&
    options.partialFilterExpression.active === true
  ));
  assert.ok(indexes.some(([keys, options]) =>
    keys.purgeAt === 1 &&
    options.expireAfterSeconds === 0
  ));
});
