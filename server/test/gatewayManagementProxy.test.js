import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertProxyConnector,
  createGatewayManagementProxy,
  createGatewayProxyRouterConnector,
  createSimulatedGatewayProxyConnector,
  isOperationIdempotent,
} from "../gatewayManagementProxy.js";
import { classifyRouterConnectivity } from "../routerConnectivity.js";
import {
  assertSingleRouterConnector,
  createSingleRouterManager,
} from "../routerManagement.js";
import { createSimulatedRouterConnector } from "../simulatedRouterConnector.js";

const ROUTER_ID = "607f1f77bcf86cd799439012";
const OTHER_ROUTER_ID = "607f1f77bcf86cd799439099";
const ROUTER_IDENTITY = "11111111-2222-4333-8444-555555555555";
const OTHER_IDENTITY = "99999999-2222-4333-8444-555555555555";
const TUNNEL_ADDRESS = "10.89.0.10";
const GATEWAY_ID = "gw-vps-dev-01";
const PACKAGE_ID = "607f1f77bcf86cd799439013";

function createTestProxy({
  initialScenario = "success",
  scenarioSequence = null,
  timeoutMs = 200,
  delayMs = 0,
  logger = null,
} = {}) {
  const { connector, controls } = createSimulatedGatewayProxyConnector({
    identity: "XLINK-C2-LAB-HEX",
    managementAddress: TUNNEL_ADDRESS,
    boardName: "RB760iGS",
    routerOsVersion: "7.25.2",
    initialScenario,
    scenarioSequence,
    delayMs,
  });

  const proxy = createGatewayManagementProxy({
    connector,
    routerId: ROUTER_ID,
    routerIdentity: ROUTER_IDENTITY,
    tunnelAddress: TUNNEL_ADDRESS,
    gatewayId: GATEWAY_ID,
    timeoutMs,
    logger,
  });

  return { proxy, connector, controls };
}

test("C2: connector contract validation and proxy configuration guards", () => {
  assert.throws(
    () => assertProxyConnector(null),
    /connector object is required/i,
  );
  assert.throws(
    () => assertProxyConnector({ isConfigured: () => true }),
    /missing required methods.*getConnectionInfo.*execute/i,
  );

  const { connector } = createSimulatedGatewayProxyConnector();
  assert.equal(assertProxyConnector(connector), connector);

  assert.throws(
    () => createGatewayManagementProxy({ connector, routerId: "" }),
    /valid single-router routerId/i,
  );
  assert.throws(
    () => createGatewayManagementProxy({ connector, routerId: ROUTER_ID, tunnelAddress: "127.0.0.1" }),
    /invalid tunnelAddress/i,
  );
  assert.throws(
    () => createGatewayManagementProxy({ connector, routerId: ROUTER_ID, timeoutMs: 0 }),
    /positive timeoutMs/i,
  );

  assert.equal(isOperationIdempotent("getRouterStatus"), true);
  assert.equal(isOperationIdempotent("disableHotspotUser"), true);
  assert.equal(isOperationIdempotent("createHotspotUser"), false);
  assert.equal(isOperationIdempotent("activateHotspotUser"), false);
  assert.equal(isOperationIdempotent("removeHotspotUser"), false);
});

test("C2: successful simulated request returns normalized, sanitized result", async () => {
  const { proxy, controls } = createTestProxy({ initialScenario: "success" });

  const statusRes = await proxy.handleRequest({
    operationId: "op-status-001",
    routerId: ROUTER_ID,
    routerIdentity: ROUTER_IDENTITY,
    tunnelAddress: TUNNEL_ADDRESS,
    gatewayId: GATEWAY_ID,
    operation: "getRouterStatus",
  });

  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.status, "succeeded");
  assert.equal(statusRes.errorCode, null);
  assert.equal(statusRes.simulated, true);
  assert.equal(statusRes.duplicate, false);
  assert.equal(statusRes.httpStatus, 200);
  assert.equal(statusRes.data.identity, "XLINK-C2-LAB-HEX");
  assert.equal(statusRes.data.boardName, "RB760iGS");
  assert.equal(statusRes.data.routerOsVersion, "7.25.2");
  assert.equal(controls.getExecuteCount(), 1);

  const activateRes = await proxy.handleRequest({
    operationId: "op-act-001",
    routerId: ROUTER_ID,
    operation: "activateHotspotUser",
    payload: {
      username: "C2USER01",
      password: "super-secret-customer-password",
      profile: "xlink-daily",
      limitUptime: "24h",
    },
  });

  assert.equal(activateRes.ok, true);
  assert.equal(activateRes.status, "succeeded");
  assert.equal(activateRes.data.username, "C2USER01");
  assert.equal(activateRes.data.reused, false);
  assert.ok(controls.getUser("C2USER01"));
  assert.equal(controls.getExecuteCount(), 2);

  // Confirm connection info reports vps-proxy + simulated accurately.
  const connInfo = await proxy.getConnectionInfo();
  assert.equal(connInfo.transport, "vps-proxy");
  assert.equal(connInfo.simulated, true);
  assert.equal(connInfo.connectorStatus, "connected");
});

test("C2: wrong-router, routerIdentity, tunnelAddress, and gatewayId mismatches are rejected without executing", async () => {
  const { proxy, controls } = createTestProxy();

  const wrongRouter = await proxy.handleRequest({
    operationId: "op-mismatch-1",
    routerId: OTHER_ROUTER_ID,
    operation: "getRouterStatus",
  });
  assert.equal(wrongRouter.ok, false);
  assert.equal(wrongRouter.status, "rejected");
  assert.equal(wrongRouter.errorCode, "router_mismatch");
  assert.equal(wrongRouter.httpStatus, 403);

  const wrongIdentity = await proxy.handleRequest({
    operationId: "op-mismatch-2",
    routerId: ROUTER_ID,
    routerIdentity: OTHER_IDENTITY,
    operation: "getRouterStatus",
  });
  assert.equal(wrongIdentity.ok, false);
  assert.equal(wrongIdentity.errorCode, "router_mismatch");

  const wrongTunnel = await proxy.handleRequest({
    operationId: "op-mismatch-3",
    routerId: ROUTER_ID,
    tunnelAddress: "10.89.0.25",
    operation: "getRouterStatus",
  });
  assert.equal(wrongTunnel.ok, false);
  assert.equal(wrongTunnel.errorCode, "router_mismatch");

  const wrongGateway = await proxy.handleRequest({
    operationId: "op-mismatch-4",
    routerId: ROUTER_ID,
    gatewayId: "gw-other-99",
    operation: "getRouterStatus",
  });
  assert.equal(wrongGateway.ok, false);
  assert.equal(wrongGateway.errorCode, "gateway_mismatch");

  assert.equal(controls.getExecuteCount(), 0);
});

test("C2: missing or invalid operationId and unauthorized operation are rejected", async () => {
  const { proxy, controls } = createTestProxy();

  const missingOpId = await proxy.handleRequest({
    routerId: ROUTER_ID,
    operation: "getRouterStatus",
  });
  assert.equal(missingOpId.ok, false);
  assert.equal(missingOpId.status, "rejected");
  assert.equal(missingOpId.errorCode, "invalid_request");
  assert.equal(missingOpId.diagnosticCode, "MISSING_OPERATION_ID");

  const badOpId = await proxy.handleRequest({
    operationId: "bad op id / !",
    routerId: ROUTER_ID,
    operation: "getRouterStatus",
  });
  assert.equal(badOpId.ok, false);
  assert.equal(badOpId.errorCode, "invalid_request");

  const unauthorizedOp = await proxy.handleRequest({
    operationId: "op-unauth-001",
    routerId: ROUTER_ID,
    operation: "rebootRouter",
  });
  assert.equal(unauthorizedOp.ok, false);
  assert.equal(unauthorizedOp.status, "rejected");
  assert.equal(unauthorizedOp.errorCode, "unauthorized_operation");

  assert.equal(controls.getExecuteCount(), 0);
});

test("C2: duplicate operationId (completed and in-flight) never executes twice", async () => {
  const { proxy, controls } = createTestProxy({ delayMs: 40 });

  // Concurrent duplicate with the same operationId
  const [first, second] = await Promise.all([
    proxy.handleRequest({
      operationId: "op-dup-001",
      routerId: ROUTER_ID,
      operation: "createHotspotUser",
      payload: { username: "DUPUSER1", password: "pw-dup-user-1", profile: "default" },
    }),
    proxy.handleRequest({
      operationId: "op-dup-001",
      routerId: ROUTER_ID,
      operation: "createHotspotUser",
      payload: { username: "DUPUSER1", password: "pw-dup-user-1", profile: "default" },
    }),
  ]);

  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.status, "duplicate");
  assert.equal(second.errorCode, "duplicate_operation");
  assert.equal(second.httpStatus, 409);
  assert.equal(controls.getExecuteCount(), 1);

  // Completed duplicate with the same operationId
  const third = await proxy.handleRequest({
    operationId: "op-dup-001",
    routerId: ROUTER_ID,
    operation: "createHotspotUser",
    payload: { username: "DUPUSER1", password: "pw-dup-user-1", profile: "default" },
  });
  assert.equal(third.ok, false);
  assert.equal(third.duplicate, true);
  assert.equal(third.errorCode, "duplicate_operation");
  assert.equal(controls.getExecuteCount(), 1);
});

test("C2: gateway unavailable, router unavailable, and authentication failure report honestly", async () => {
  // Unconfigured connector fails fast without calling execute.
  let unconfiguredCalls = 0;
  const unconfiguredProxy = createGatewayManagementProxy({
    connector: {
      isConfigured: () => false,
      isSimulated: () => true,
      getConnectionInfo: async () => ({ transport: "vps-proxy", connectorStatus: "disconnected", simulated: true }),
      execute: async () => { unconfiguredCalls += 1; return { ok: true, result: {} }; },
    },
    routerId: ROUTER_ID,
  });
  const unconfiguredRes = await unconfiguredProxy.handleRequest({
    operationId: "op-unconf-1",
    routerId: ROUTER_ID,
    operation: "getRouterStatus",
  });
  assert.equal(unconfiguredRes.ok, false);
  assert.equal(unconfiguredRes.errorCode, "gateway_unavailable");
  assert.equal(unconfiguredRes.httpStatus, 503);
  assert.equal(unconfiguredCalls, 0);

  const { proxy, controls } = createTestProxy({ initialScenario: "gateway_unavailable" });

  // Configured connector reporting gateway unavailable at runtime.
  const gwDown = await proxy.handleRequest({
    operationId: "op-gw-down-1",
    routerId: ROUTER_ID,
    operation: "getRouterStatus",
  });
  assert.equal(gwDown.ok, false);
  assert.equal(gwDown.status, "failed");
  assert.equal(gwDown.errorCode, "gateway_unavailable");
  assert.equal(gwDown.httpStatus, 503);
  assert.equal(gwDown.retriable, true);
  assert.equal(gwDown.uncertain, false);
  assert.equal(controls.getExecuteCount(), 1);

  // Router unavailable
  controls.setScenario("router_unavailable");
  const routerDown = await proxy.handleRequest({
    operationId: "op-rtr-down-1",
    routerId: ROUTER_ID,
    operation: "getRouterStatus",
  });
  assert.equal(routerDown.ok, false);
  assert.equal(routerDown.status, "failed");
  assert.equal(routerDown.errorCode, "router_unavailable");
  assert.equal(routerDown.httpStatus, 503);
  assert.equal(routerDown.retriable, true);
  assert.equal(routerDown.uncertain, false);

  // Authentication failure
  controls.setScenario("authentication_failed");
  const authFail = await proxy.handleRequest({
    operationId: "op-auth-fail-1",
    routerId: ROUTER_ID,
    operation: "getRouterStatus",
  });
  assert.equal(authFail.ok, false);
  assert.equal(authFail.status, "failed");
  assert.equal(authFail.errorCode, "authentication_failed");
  assert.equal(authFail.routerState, "authentication_failed");
  assert.equal(authFail.httpStatus, 502);
  assert.equal(authFail.retriable, false);

  // Certificate error
  controls.setScenario("certificate_error");
  const tlsFail = await proxy.handleRequest({
    operationId: "op-tls-fail-1",
    routerId: ROUTER_ID,
    operation: "getRouterStatus",
  });
  assert.equal(tlsFail.ok, false);
  assert.equal(tlsFail.errorCode, "certificate_error");
  assert.equal(tlsFail.routerState, "certificate_error");
  assert.equal(tlsFail.retriable, false);
});

test("C2: timeout aborts execution, marks outcome uncertain, and blocks blind non-idempotent retry", async () => {
  const { proxy, controls } = createTestProxy({ initialScenario: "timeout", timeoutMs: 50 });

  const timedOutWrite = await proxy.handleRequest({
    operationId: "op-timeout-write-1",
    routerId: ROUTER_ID,
    operation: "activateHotspotUser",
    payload: { username: "SLOWUSER", password: "pw-slow-user", profile: "default" },
  });
  assert.equal(timedOutWrite.ok, false);
  assert.equal(timedOutWrite.status, "timed_out");
  assert.equal(timedOutWrite.errorCode, "timeout");
  assert.equal(timedOutWrite.httpStatus, 504);
  assert.equal(timedOutWrite.uncertain, true);
  assert.equal(timedOutWrite.retriable, false);

  // Blind retry of non-idempotent operation after uncertain timeout is blocked.
  controls.setScenario("success");
  const blockedRetry = await proxy.handleRequest({
    operationId: "op-timeout-write-2",
    routerId: ROUTER_ID,
    operation: "activateHotspotUser",
    payload: { username: "SLOWUSER", password: "pw-slow-user", profile: "default" },
    retry: { isRetry: true, previousOperationId: "op-timeout-write-1" },
  });
  assert.equal(blockedRetry.ok, false);
  assert.equal(blockedRetry.status, "rejected");
  assert.equal(blockedRetry.errorCode, "unsafe_retry_blocked");
  assert.equal(blockedRetry.httpStatus, 409);
  assert.equal(controls.getExecuteCount(), 1);

  // Explicit opt-in override allows operator-confirmed retry with a new operationId.
  const explicitRetry = await proxy.handleRequest({
    operationId: "op-timeout-write-3",
    routerId: ROUTER_ID,
    operation: "activateHotspotUser",
    payload: { username: "SLOWUSER", password: "pw-slow-user", profile: "default" },
    retry: { isRetry: true, previousOperationId: "op-timeout-write-1", allowUnsafeRetry: true },
  });
  assert.equal(explicitRetry.ok, true);
  assert.equal(controls.getExecuteCount(), 2);

  // Idempotent read operation IS marked retriable after timeout.
  controls.setScenario("timeout");
  const timedOutRead = await proxy.handleRequest({
    operationId: "op-timeout-read-1",
    routerId: ROUTER_ID,
    operation: "getRouterStatus",
  });
  assert.equal(timedOutRead.ok, false);
  assert.equal(timedOutRead.errorCode, "timeout");
  assert.equal(timedOutRead.retriable, true);
});

test("C2: invalid envelope and invalid result shape never report success", async () => {
  const { proxy } = createTestProxy({ initialScenario: "invalid_response" });

  const malformed = await proxy.handleRequest({
    operationId: "op-invalid-1",
    routerId: ROUTER_ID,
    operation: "getRouterStatus",
  });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.status, "failed");
  assert.equal(malformed.errorCode, "invalid_response");
  assert.equal(malformed.httpStatus, 502);
  assert.equal(malformed.uncertain, true);

  // Wrong shape returned inside { ok: true, result }
  const badShapeConnector = {
    isConfigured: () => true,
    isSimulated: () => true,
    getConnectionInfo: async () => ({ transport: "vps-proxy", connectorStatus: "connected", simulated: true }),
    execute: async () => ({ ok: true, result: { notAnArray: true } }),
  };
  const badShapeProxy = createGatewayManagementProxy({
    connector: badShapeConnector,
    routerId: ROUTER_ID,
  });
  const badShapeRes = await badShapeProxy.handleRequest({
    operationId: "op-invalid-shape-1",
    routerId: ROUTER_ID,
    operation: "getActiveHotspotUsers",
  });
  assert.equal(badShapeRes.ok, false);
  assert.equal(badShapeRes.errorCode, "invalid_response");
  assert.equal(badShapeRes.diagnosticCode, "INVALID_RESPONSE_SHAPE");
});

test("C2: recovery after temporary failure succeeds on explicit retry with new operationId", async () => {
  const { proxy, controls } = createTestProxy({
    scenarioSequence: ["router_unavailable", "success"],
  });

  const firstAttempt = await proxy.handleRequest({
    operationId: "op-recover-1",
    routerId: ROUTER_ID,
    operation: "activateHotspotUser",
    payload: { username: "RECOVER01", password: "pw-recover-01", profile: "default" },
  });
  assert.equal(firstAttempt.ok, false);
  assert.equal(firstAttempt.errorCode, "router_unavailable");
  assert.equal(firstAttempt.retriable, true);
  assert.equal(firstAttempt.uncertain, false);
  assert.equal(controls.getUser("RECOVER01"), null);

  // Definite non-execution failure allows explicit retry of non-idempotent command.
  const secondAttempt = await proxy.handleRequest({
    operationId: "op-recover-2",
    routerId: ROUTER_ID,
    operation: "activateHotspotUser",
    payload: { username: "RECOVER01", password: "pw-recover-01", profile: "default" },
    retry: { isRetry: true, previousOperationId: "op-recover-1" },
  });
  assert.equal(secondAttempt.ok, true);
  assert.equal(secondAttempt.status, "succeeded");
  assert.ok(controls.getUser("RECOVER01"));
  assert.equal(controls.getExecuteCount(), 2);
});

test("C2: passwords, tokens, and secrets are redacted from logs, logger, messages, and response data", async () => {
  const logged = [];
  const logger = {
    info: (entry) => logged.push(entry),
    warn: (entry) => logged.push(entry),
  };

  const secretPassword = "ultra-secret-customer-pw-9988";
  const secretToken = "tok-leak-test-5544";
  const leakingConnector = {
    isConfigured: () => true,
    isSimulated: () => true,
    getConnectionInfo: async () => ({
      transport: "vps-proxy",
      connectorStatus: "connected",
      simulated: true,
      authorization: "Bearer should-be-hidden",
    }),
    execute: async ({ operation }) => {
      if (operation === "createHotspotUser") {
        return {
          ok: true,
          result: {
            ".id": "*1",
            name: "SAFEUSER",
            password: secretPassword,
            token: secretToken,
            profile: "default",
          },
        };
      }
      if (operation === "findHotspotUser") {
        throw new Error(`Upstream failed with Authorization: Bearer ${secretToken} and password=${secretPassword}`);
      }
      throw new Error(`Router rejected password ${secretPassword} for SAFEUSER`);
    },
  };

  const proxy = createGatewayManagementProxy({
    connector: leakingConnector,
    routerId: ROUTER_ID,
    logger,
  });

  const okRes = await proxy.handleRequest({
    operationId: "op-redact-1",
    routerId: ROUTER_ID,
    operation: "createHotspotUser",
    payload: { username: "SAFEUSER", password: secretPassword, profile: "default" },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.data.password, undefined);
  assert.equal(okRes.data.token, undefined);

  const failRes = await proxy.handleRequest({
    operationId: "op-redact-2",
    routerId: ROUTER_ID,
    operation: "findHotspotUser",
    payload: { username: "SAFEUSER" },
  });
  assert.equal(failRes.ok, false);
  // Error echoed from previous secretPassword is not leaked if present in payload; check response + logs.
  const connInfo = await proxy.getConnectionInfo();
  assert.equal(connInfo.authorization, "[REDACTED]");

  const serializedLogs = JSON.stringify(proxy.getOperationLog());
  assert.ok(!serializedLogs.includes(secretPassword));
  assert.ok(!serializedLogs.includes(secretToken));
  assert.equal(proxy.getOperationLog()[0].payload.password, "[REDACTED]");
  assert.equal(logged.length, 2);
  assert.ok(!JSON.stringify(logged).includes(secretPassword));
  assert.ok(!JSON.stringify(logged).includes(secretToken));

  // Verify error-message scrubbing when the secret appears in the failing request payload.
  const echoFailRes = await proxy.handleRequest({
    operationId: "op-redact-3",
    routerId: ROUTER_ID,
    operation: "activateHotspotUser",
    payload: { username: "SAFEUSER", password: secretPassword, profile: "default" },
  });
  assert.equal(echoFailRes.ok, false);
  assert.ok(!echoFailRes.message.includes(secretPassword));
  assert.ok(echoFailRes.message.includes("[REDACTED]"));
});

test("C2: proxy adapter integrates with createSingleRouterManager and preserves existing connectors", async () => {
  const { proxy, controls } = createTestProxy({ initialScenario: "gateway_unavailable" });
  const routerRecord = {
    _id: ROUTER_ID,
    enabled: true,
    vendor: "mikrotik",
    hotspotSettings: {
      portalProfile: "c2-default",
      packageMappings: [{ packageId: PACKAGE_ID, profileName: "c2-daily" }],
    },
  };

  const proxyConnector = createGatewayProxyRouterConnector({
    proxy,
    routerId: ROUTER_ID,
    routerIdentity: ROUTER_IDENTITY,
    tunnelAddress: TUNNEL_ADDRESS,
    gatewayId: GATEWAY_ID,
  });
  assert.equal(assertSingleRouterConnector(proxyConnector), proxyConnector);

  const manager = createSingleRouterManager({
    connector: proxyConnector,
    routerId: ROUTER_ID,
    mode: "vps-proxy",
    resolveRouter: async (id) => (String(id) === ROUTER_ID ? routerRecord : null),
  });

  assert.equal(manager.getTransportMode(), "vps-proxy");
  assert.equal(manager.isSimulated(), true);

  // Tunnel connected while gateway proxy is down MUST NOT be manageable.
  const tunnelOnly = classifyRouterConnectivity({
    routerRecord,
    configuredTargetMatches: true,
    connectorConfigured: manager.isConfigured(),
    gatewayRegistration: {
      routerId: ROUTER_ID,
      active: true,
      provisioningStatus: "provisioned",
      status: "connected",
    },
    connectionInfo: await manager.getConnectionInfo(),
    liveStatus: null,
    statusError: null,
  });
  assert.equal(tunnelOnly.tunnelStatus, "connected");
  assert.equal(tunnelOnly.managementConnectionStatus, "disconnected");
  assert.equal(tunnelOnly.manageable, false);
  assert.equal(tunnelOnly.simulated, true);

  // Proxy comes online and RouterOS responds cleanly.
  controls.setScenario("success");
  const liveStatus = await manager.status();
  const onlineClass = classifyRouterConnectivity({
    routerRecord,
    configuredTargetMatches: true,
    connectorConfigured: manager.isConfigured(),
    gatewayRegistration: {
      routerId: ROUTER_ID,
      active: true,
      provisioningStatus: "provisioned",
      status: "connected",
    },
    connectionInfo: await manager.getConnectionInfo(),
    liveStatus,
    statusError: null,
  });
  assert.equal(onlineClass.manageable, true);
  assert.equal(onlineClass.status, "online");
  assert.equal(onlineClass.simulated, true);

  const activation = await manager.activate(
    { routerId: ROUTER_ID, packageId: PACKAGE_ID, packageSnapshot: { durationSeconds: 3600 } },
    { username: "PROXYUSER1", password: "pw-proxy-user-1" },
  );
  assert.equal(activation.active, true);
  assert.equal(controls.getUser("PROXYUSER1").profile, "c2-daily");

  await assert.rejects(
    () => manager.activate(
      { routerId: OTHER_ROUTER_ID, packageId: PACKAGE_ID, packageSnapshot: { durationSeconds: 3600 } },
      { username: "PROXYUSER2", password: "pw-proxy-user-2" },
    ),
    /not bound/i,
  );

  // Existing Phase B simulatedRouterConnector remains fully compatible.
  const { connector: phaseBConnector } = createSimulatedRouterConnector();
  const phaseBManager = createSingleRouterManager({
    connector: phaseBConnector,
    routerId: ROUTER_ID,
    mode: "simulated",
    resolveRouter: async (id) => (String(id) === ROUTER_ID ? routerRecord : null),
  });
  assert.equal(phaseBManager.getTransportMode(), "simulated");
  assert.equal(phaseBManager.isSimulated(), true);
});

test("C2: production guards block accidental simulated and proxy execution", () => {
  const { connector: devSimConnector } = createSimulatedGatewayProxyConnector();
  const prevNodeEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";

    assert.throws(
      () => createSimulatedGatewayProxyConnector(),
      /disabled in production/i,
    );
    assert.throws(
      () => createGatewayManagementProxy({ connector: devSimConnector, routerId: ROUTER_ID }),
      /disabled in production/i,
    );
    // Even opting in the proxy in production must still refuse a simulated connector.
    assert.throws(
      () =>
        createGatewayManagementProxy({
          connector: devSimConnector,
          routerId: ROUTER_ID,
          allowInProduction: true,
        }),
      /simulated proxy connectors cannot run in production/i,
    );

    const mockNonSimConnector = {
      isConfigured: () => true,
      isReady: async () => true,
      getRouterStatus: async () => ({ connected: true }),
      getActiveHotspotUsers: async () => [],
      getInterfaceTraffic: async () => [],
      detectNetworkConfiguration: async () => ({ connected: true }),
      activateHotspotUser: async () => ({ active: true }),
      disableHotspotUser: async () => ({ disabled: true }),
      disconnectHotspotUser: async () => ({ disconnected: 0 }),
    };
    assert.throws(
      () =>
        createSingleRouterManager({
          connector: mockNonSimConnector,
          routerId: ROUTER_ID,
          mode: "vps-proxy",
          resolveRouter: async () => null,
        }),
      /not enabled in production/i,
    );
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
  }
});
