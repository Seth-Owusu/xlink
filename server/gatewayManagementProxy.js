import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { HttpError } from "./errors.js";
import {
  sanitizeRouterCommandResult,
  validateRouterCommand,
} from "./routerCommands.js";

/**
 * Isolated Phase C2 VPS Management Proxy (development/testing only).
 *
 * Establishes the application-level request/response contract, single-router
 * identity binding, duplicate operation protection, explicit retry policy,
 * timeout enforcement, failure normalization, and credential redaction.
 *
 * Does NOT perform live network I/O, open sockets, call RouterOS, read
 * /var/lib/xlink-gateway/peers.json, or mount Express endpoints.
 */

export const PROXY_REQUIRED_CONNECTOR_METHODS = Object.freeze([
  "isConfigured",
  "getConnectionInfo",
  "execute",
]);

export const PROXY_SCENARIOS = Object.freeze([
  "success",
  "gateway_unavailable",
  "router_unavailable",
  "authentication_failed",
  "certificate_error",
  "timeout",
  "invalid_response",
]);

export const IDEMPOTENT_OPERATIONS = Object.freeze(new Set([
  "isReady",
  "getRouterStatus",
  "getActiveHotspotUsers",
  "getHotspotUsers",
  "findHotspotUser",
  "getInterfaceTraffic",
  "detectNetworkConfiguration",
  "disconnectHotspotUser",
  "disableHotspotUser",
]));

export const NON_IDEMPOTENT_OPERATIONS = Object.freeze(new Set([
  "createHotspotUser",
  "activateHotspotUser",
  "removeHotspotUser",
]));

const UNCERTAIN_FAILURE_CODES = new Set(["timeout", "invalid_response"]);
const OPERATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const SENSITIVE_KEY_PATTERN = /(?:password|secret|token|private.?key|credential|authorization|cookie|api.?key)/i;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidRouterIdString(value) {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 128;
}

function isValidOperationId(value) {
  return typeof value === "string" && OPERATION_ID_PATTERN.test(value);
}

function isValidTunnelAddress(value) {
  if (typeof value !== "string" || isIP(value) !== 4) return false;
  if (value.startsWith("127.") || value === "0.0.0.0") return false;
  return true;
}

function isPlainValue(value) {
  return value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function collectSecretValues(value, target = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) collectSecretValues(item, target);
    return target;
  }
  if (!isRecord(value)) return target;
  for (const [key, item] of Object.entries(value)) {
    if (SENSITIVE_KEY_PATTERN.test(key) && typeof item === "string" && item.length >= 3) {
      target.add(item);
    } else {
      collectSecretValues(item, target);
    }
  }
  return target;
}

function scrubMessage(message, secretValues = new Set()) {
  let text = typeof message === "string" && message.trim()
    ? message.trim()
    : "Management proxy operation failed.";
  for (const secret of secretValues) {
    if (secret && text.includes(secret)) {
      text = text.split(secret).join("[REDACTED]");
    }
  }
  text = text.replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]");
  text = text.replace(/\b(password|secret|token|api[_-]?key|authorization)\s*([:=])\s*\S+/gi, "$1$2[REDACTED]");
  return text.slice(0, 500);
}

export function redactSensitiveData(value) {
  if (Array.isArray(value)) return value.map(redactSensitiveData);
  if (!isRecord(value)) return value;
  const redacted = {};
  for (const [key, item] of Object.entries(value)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      redacted[key] = "[REDACTED]";
    } else {
      redacted[key] = redactSensitiveData(item);
    }
  }
  return redacted;
}

export function isOperationIdempotent(operation) {
  return IDEMPOTENT_OPERATIONS.has(operation);
}

export function assertProxyConnector(connector) {
  if (!isRecord(connector)) {
    throw new Error("A gateway management proxy connector object is required.");
  }
  const missing = PROXY_REQUIRED_CONNECTOR_METHODS.filter(
    (method) => typeof connector[method] !== "function",
  );
  if (missing.length > 0) {
    throw new Error(`Gateway management proxy connector is missing required methods: ${missing.join(", ")}.`);
  }
  return connector;
}

function validateOperationResultShape(operation, result) {
  if (result === undefined) return false;
  switch (operation) {
    case "isReady":
      return typeof result === "boolean";
    case "getRouterStatus":
    case "detectNetworkConfiguration":
      return isRecord(result) && typeof result.connected === "boolean";
    case "getActiveHotspotUsers":
    case "getHotspotUsers":
    case "getInterfaceTraffic":
      return Array.isArray(result);
    case "findHotspotUser":
      return result === null || isRecord(result);
    case "createHotspotUser":
    case "activateHotspotUser":
    case "disconnectHotspotUser":
    case "disableHotspotUser":
    case "removeHotspotUser":
      return isRecord(result);
    default:
      return isRecord(result) || Array.isArray(result) || isPlainValue(result);
  }
}

function classifyProxyError(error) {
  const code = error?.errorCode ?? error?.diagnosticCode ?? error?.code ?? null;
  const routerState = error?.routerState ?? null;
  const status = Number.isInteger(error?.status) ? error.status : null;

  if (code === "GATEWAY_UNAVAILABLE" || code === "gateway_unavailable") {
    return {
      errorCode: "gateway_unavailable",
      diagnosticCode: "GATEWAY_UNAVAILABLE",
      routerState: "disconnected",
      httpStatus: 503,
      retriable: true,
      uncertain: false,
      defaultMessage: "The VPS management gateway proxy is unavailable.",
    };
  }
  if (
    code === "ROUTER_UNAVAILABLE" ||
    code === "router_unavailable" ||
    code === "CONNECTION_REFUSED" ||
    code === "HOST_UNREACHABLE" ||
    code === "CONNECTOR_UNAVAILABLE" ||
    code === "ECONNREFUSED" ||
    code === "EHOSTUNREACH" ||
    code === "ENETUNREACH"
  ) {
    return {
      errorCode: "router_unavailable",
      diagnosticCode: typeof code === "string" ? code : "ROUTER_UNAVAILABLE",
      routerState: "disconnected",
      httpStatus: 503,
      retriable: true,
      uncertain: false,
      defaultMessage: "The MikroTik router is unavailable.",
    };
  }
  if (
    routerState === "authentication_failed" ||
    code === "AUTHENTICATION_FAILED" ||
    code === "authentication_failed"
  ) {
    return {
      errorCode: "authentication_failed",
      diagnosticCode: "AUTHENTICATION_FAILED",
      routerState: "authentication_failed",
      httpStatus: 502,
      retriable: false,
      uncertain: false,
      defaultMessage: "The MikroTik API account credentials were rejected.",
    };
  }
  if (
    routerState === "certificate_error" ||
    code === "certificate_error" ||
    code === "CERT_HAS_EXPIRED" ||
    code === "ERR_TLS_CERT_ALTNAME_INVALID" ||
    code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
    code === "CA_FILE_UNREADABLE"
  ) {
    return {
      errorCode: "certificate_error",
      diagnosticCode: typeof code === "string" ? code : "CERTIFICATE_ERROR",
      routerState: "certificate_error",
      httpStatus: 503,
      retriable: false,
      uncertain: false,
      defaultMessage: "MikroTik TLS certificate validation failed.",
    };
  }
  if (
    code === "CONNECTION_TIMEOUT" ||
    code === "timeout" ||
    code === "ETIMEDOUT" ||
    status === 504 ||
    error?.name === "TimeoutError" ||
    error?.name === "AbortError"
  ) {
    return {
      errorCode: "timeout",
      diagnosticCode: "CONNECTION_TIMEOUT",
      routerState: "disconnected",
      httpStatus: 504,
      retriable: false,
      uncertain: true,
      defaultMessage: "The management proxy request timed out.",
    };
  }
  if (code === "INVALID_RESPONSE" || code === "invalid_response") {
    return {
      errorCode: "invalid_response",
      diagnosticCode: "INVALID_RESPONSE",
      routerState: "disconnected",
      httpStatus: 502,
      retriable: false,
      uncertain: true,
      defaultMessage: "The connector returned an invalid response.",
    };
  }
  return {
    errorCode: "execution_failed",
    diagnosticCode: typeof code === "string" ? code : "EXECUTION_FAILED",
    routerState: routerState ?? "disconnected",
    httpStatus: status ?? 502,
    retriable: false,
    uncertain: false,
    defaultMessage: "Management proxy execution failed.",
  };
}

function executeWithTimeout(connector, command, timeoutMs) {
  const controller = new AbortController();
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      const timeoutError = new HttpError(504, "The management proxy request timed out.");
      timeoutError.errorCode = "timeout";
      timeoutError.diagnosticCode = "CONNECTION_TIMEOUT";
      timeoutError.routerState = "disconnected";
      reject(timeoutError);
    }, timeoutMs);
  });

  const executionPromise = Promise.resolve().then(() =>
    connector.execute({ ...command, signal: controller.signal }),
  );
  // Prevent unhandled rejection if timeout wins the race first.
  executionPromise.catch(() => {});

  return Promise.race([executionPromise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function emitLog(logger, level, entry) {
  if (!logger || typeof logger[level] !== "function") return;
  try {
    logger[level](entry);
  } catch {
    // Logging errors must never alter operation outcome.
  }
}

export function createGatewayManagementProxy({
  connector,
  routerId,
  routerIdentity = null,
  tunnelAddress = null,
  gatewayId = null,
  timeoutMs = 10_000,
  maxLoggedOperations = 200,
  idempotencyCacheSize = 512,
  now = () => new Date(),
  logger = null,
  allowInProduction = false,
} = {}) {
  if (process.env.NODE_ENV === "production" && !allowInProduction) {
    throw new Error("The isolated C2 VPS management proxy is disabled in production.");
  }

  assertProxyConnector(connector);

  if (!isValidRouterIdString(routerId)) {
    throw new Error("createGatewayManagementProxy requires a valid single-router routerId.");
  }
  if (tunnelAddress !== null && !isValidTunnelAddress(tunnelAddress)) {
    throw new Error("createGatewayManagementProxy received an invalid tunnelAddress.");
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("createGatewayManagementProxy requires a positive timeoutMs.");
  }

  const connectorSimulated = connector.isSimulated?.() === true;
  if (process.env.NODE_ENV === "production" && connectorSimulated) {
    throw new Error("Simulated proxy connectors cannot run in production.");
  }

  const boundRouterId = routerId.trim();
  const boundRouterIdentity = routerIdentity ? String(routerIdentity).trim() : null;
  const boundTunnelAddress = tunnelAddress ? String(tunnelAddress).trim() : null;
  const boundGatewayId = gatewayId ? String(gatewayId).trim() : null;

  const operationHistory = new Map(); // operationId -> { status, errorCode, operation, uncertain, completedAt }
  const inFlightOperationIds = new Set();
  const operationLog = [];

  function rememberOperation(operationId, record) {
    if (operationHistory.size >= idempotencyCacheSize && !operationHistory.has(operationId)) {
      const oldestKey = operationHistory.keys().next().value;
      if (oldestKey !== undefined) operationHistory.delete(oldestKey);
    }
    operationHistory.set(operationId, record);
  }

  function appendLog(entry) {
    const safeEntry = redactSensitiveData(entry);
    operationLog.push(safeEntry);
    if (operationLog.length > maxLoggedOperations) operationLog.shift();
    const level = safeEntry.ok ? "info" : "warn";
    emitLog(logger, level, safeEntry);
  }

  function buildResult({
    ok,
    operationId = null,
    routerId: reqRouterId = null,
    operation = null,
    status,
    errorCode = null,
    diagnosticCode = null,
    routerState = null,
    httpStatus = ok ? 200 : 400,
    message = null,
    data = null,
    duplicate = false,
    retriable = false,
    uncertain = false,
    isRetry = false,
    startedAtMs,
    secretValues = new Set(),
    logPayload = null,
    previousOperationId = null,
  }) {
    const finishedAt = now();
    const durationMs = Math.max(0, finishedAt.getTime() - startedAtMs);
    const safeMessage = message ? scrubMessage(message, secretValues) : null;
    const response = {
      ok,
      operationId,
      routerId: reqRouterId,
      operation,
      status,
      errorCode,
      diagnosticCode,
      routerState,
      httpStatus,
      message: safeMessage,
      data,
      duplicate,
      simulated: connectorSimulated,
      retriable,
      uncertain,
      durationMs,
      timestamp: finishedAt.toISOString(),
    };

    appendLog({
      event: "gateway_proxy.operation",
      operationId,
      routerId: reqRouterId,
      routerIdentity: boundRouterIdentity,
      gatewayId: boundGatewayId,
      operation,
      ok,
      status,
      errorCode,
      diagnosticCode,
      duplicate,
      simulated: connectorSimulated,
      isRetry,
      previousOperationId,
      payload: logPayload,
      message: safeMessage,
      durationMs,
      timestamp: response.timestamp,
    });

    return response;
  }

  return {
    isConfigured: () => Boolean(connector.isConfigured()),
    isSimulated: () => connectorSimulated,
    getBoundRouterId: () => boundRouterId,
    getBoundRouterIdentity: () => boundRouterIdentity,
    getBoundTunnelAddress: () => boundTunnelAddress,
    getBoundGatewayId: () => boundGatewayId,
    async getConnectionInfo() {
      const info = await connector.getConnectionInfo();
      return {
        ...redactSensitiveData(info),
        transport: "vps-proxy",
        simulated: connectorSimulated || info?.simulated === true,
      };
    },
    getOperationLog() {
      return operationLog.map((entry) => ({ ...entry }));
    },
    async handleRequest(request) {
      const startedAtMs = now().getTime();
      if (!isRecord(request)) {
        return buildResult({
          ok: false,
          status: "rejected",
          errorCode: "invalid_request",
          diagnosticCode: "INVALID_REQUEST",
          httpStatus: 400,
          message: "Management proxy request must be an object.",
          startedAtMs,
        });
      }

      const secretValues = collectSecretValues(request.payload);
      const operationId = typeof request.operationId === "string" ? request.operationId.trim() : null;
      const reqRouterId = typeof request.routerId === "string" ? request.routerId.trim() : null;
      const operation = typeof request.operation === "string" ? request.operation.trim() : null;
      const payload = request.payload === undefined ? {} : request.payload;
      const retry = isRecord(request.retry) ? request.retry : {};
      const isRetry = retry.isRetry === true;
      const previousOperationId =
        typeof retry.previousOperationId === "string" && retry.previousOperationId.trim()
          ? retry.previousOperationId.trim()
          : null;
      const allowUnsafeRetry = retry.allowUnsafeRetry === true;
      const safePayload = redactSensitiveData(payload);

      if (!isValidOperationId(operationId)) {
        return buildResult({
          ok: false,
          operationId,
          routerId: reqRouterId,
          operation,
          status: "rejected",
          errorCode: "invalid_request",
          diagnosticCode: "MISSING_OPERATION_ID",
          httpStatus: 400,
          message: "Every management proxy request must include a valid unique operationId.",
          isRetry,
          previousOperationId,
          logPayload: safePayload,
          secretValues,
          startedAtMs,
        });
      }

      if (!isValidRouterIdString(reqRouterId) || reqRouterId !== boundRouterId) {
        return buildResult({
          ok: false,
          operationId,
          routerId: reqRouterId,
          operation,
          status: "rejected",
          errorCode: "router_mismatch",
          diagnosticCode: "ROUTER_IDENTITY_MISMATCH",
          httpStatus: 403,
          message: "The requested routerId does not match this proxy's bound single router.",
          isRetry,
          previousOperationId,
          logPayload: safePayload,
          secretValues,
          startedAtMs,
        });
      }

      if (
        boundRouterIdentity &&
        request.routerIdentity !== undefined &&
        String(request.routerIdentity).trim() !== boundRouterIdentity
      ) {
        return buildResult({
          ok: false,
          operationId,
          routerId: reqRouterId,
          operation,
          status: "rejected",
          errorCode: "router_mismatch",
          diagnosticCode: "ROUTER_IDENTITY_MISMATCH",
          httpStatus: 403,
          message: "The requested routerIdentity does not match this proxy's bound router.",
          isRetry,
          previousOperationId,
          logPayload: safePayload,
          secretValues,
          startedAtMs,
        });
      }

      if (
        boundTunnelAddress &&
        request.tunnelAddress !== undefined &&
        String(request.tunnelAddress).trim() !== boundTunnelAddress
      ) {
        return buildResult({
          ok: false,
          operationId,
          routerId: reqRouterId,
          operation,
          status: "rejected",
          errorCode: "router_mismatch",
          diagnosticCode: "TUNNEL_ADDRESS_MISMATCH",
          httpStatus: 403,
          message: "The requested tunnelAddress does not match this proxy's bound router.",
          isRetry,
          previousOperationId,
          logPayload: safePayload,
          secretValues,
          startedAtMs,
        });
      }

      if (
        boundGatewayId &&
        request.gatewayId !== undefined &&
        String(request.gatewayId).trim() !== boundGatewayId
      ) {
        return buildResult({
          ok: false,
          operationId,
          routerId: reqRouterId,
          operation,
          status: "rejected",
          errorCode: "gateway_mismatch",
          diagnosticCode: "GATEWAY_IDENTITY_MISMATCH",
          httpStatus: 403,
          message: "The requested gatewayId does not match this proxy instance.",
          isRetry,
          previousOperationId,
          logPayload: safePayload,
          secretValues,
          startedAtMs,
        });
      }

      if (inFlightOperationIds.has(operationId) || operationHistory.has(operationId)) {
        const previous = operationHistory.get(operationId);
        return buildResult({
          ok: false,
          operationId,
          routerId: reqRouterId,
          operation,
          status: "duplicate",
          errorCode: "duplicate_operation",
          diagnosticCode: "DUPLICATE_OPERATION_ID",
          httpStatus: 409,
          duplicate: true,
          message: previous
            ? `Operation ${operationId} was already recorded with status '${previous.status}'.`
            : `Operation ${operationId} is already in progress.`,
          isRetry,
          previousOperationId,
          logPayload: safePayload,
          secretValues,
          startedAtMs,
        });
      }

      if (!operation) {
        return buildResult({
          ok: false,
          operationId,
          routerId: reqRouterId,
          operation,
          status: "rejected",
          errorCode: "unauthorized_operation",
          diagnosticCode: "UNAUTHORIZED_OPERATION",
          httpStatus: 400,
          message: "A valid allowlisted router operation is required.",
          isRetry,
          previousOperationId,
          logPayload: safePayload,
          secretValues,
          startedAtMs,
        });
      }

      try {
        validateRouterCommand(operation, payload);
      } catch (error) {
        return buildResult({
          ok: false,
          operationId,
          routerId: reqRouterId,
          operation,
          status: "rejected",
          errorCode: /not authorized/i.test(error?.message ?? "")
            ? "unauthorized_operation"
            : "invalid_request",
          diagnosticCode: "INVALID_COMMAND",
          httpStatus: 400,
          message: error?.message ?? "Router command validation failed.",
          isRetry,
          previousOperationId,
          logPayload: safePayload,
          secretValues,
          startedAtMs,
        });
      }

      if (isRetry && previousOperationId) {
        const previous = operationHistory.get(previousOperationId);
        const nonIdempotent = !isOperationIdempotent(operation);
        if (
          previous &&
          nonIdempotent &&
          (previous.uncertain || UNCERTAIN_FAILURE_CODES.has(previous.errorCode)) &&
          !allowUnsafeRetry
        ) {
          return buildResult({
            ok: false,
            operationId,
            routerId: reqRouterId,
            operation,
            status: "rejected",
            errorCode: "unsafe_retry_blocked",
            diagnosticCode: "UNSAFE_NON_IDEMPOTENT_RETRY",
            httpStatus: 409,
            retriable: false,
            uncertain: true,
            message: `Refusing to blindly retry non-idempotent operation '${operation}' after uncertain failure of ${previousOperationId}.`,
            isRetry,
            previousOperationId,
            logPayload: safePayload,
            secretValues,
            startedAtMs,
          });
        }
      }

      if (!connector.isConfigured()) {
        rememberOperation(operationId, {
          status: "failed",
          errorCode: "gateway_unavailable",
          operation,
          uncertain: false,
          completedAt: now().toISOString(),
        });
        return buildResult({
          ok: false,
          operationId,
          routerId: reqRouterId,
          operation,
          status: "failed",
          errorCode: "gateway_unavailable",
          diagnosticCode: "GATEWAY_UNAVAILABLE",
          routerState: "disconnected",
          httpStatus: 503,
          retriable: true,
          message: "The VPS management proxy connector is not configured.",
          isRetry,
          previousOperationId,
          logPayload: safePayload,
          secretValues,
          startedAtMs,
        });
      }

      const effectiveTimeoutMs =
        Number.isFinite(request.timeoutMs) && request.timeoutMs > 0
          ? Math.min(request.timeoutMs, timeoutMs)
          : timeoutMs;

      inFlightOperationIds.add(operationId);
      try {
        const rawResponse = await executeWithTimeout(
          connector,
          {
            operationId,
            routerId: boundRouterId,
            routerIdentity: boundRouterIdentity,
            tunnelAddress: boundTunnelAddress,
            gatewayId: boundGatewayId,
            operation,
            payload,
            timeoutMs: effectiveTimeoutMs,
          },
          effectiveTimeoutMs,
        );

        if (!isRecord(rawResponse) || typeof rawResponse.ok !== "boolean") {
          rememberOperation(operationId, {
            status: "failed",
            errorCode: "invalid_response",
            operation,
            uncertain: true,
            completedAt: now().toISOString(),
          });
          return buildResult({
            ok: false,
            operationId,
            routerId: reqRouterId,
            operation,
            status: "failed",
            errorCode: "invalid_response",
            diagnosticCode: "INVALID_RESPONSE",
            routerState: "disconnected",
            httpStatus: 502,
            retriable: isOperationIdempotent(operation),
            uncertain: true,
            message: "The connector returned a malformed response envelope.",
            isRetry,
            previousOperationId,
            logPayload: safePayload,
            secretValues,
            startedAtMs,
          });
        }

        if (!rawResponse.ok) {
          const classified = classifyProxyError(rawResponse.error ?? rawResponse);
          const isTimeout = classified.errorCode === "timeout";
          const recordStatus = isTimeout ? "timed_out" : "failed";
          const retriable = classified.uncertain
            ? isOperationIdempotent(operation)
            : classified.retriable;
          rememberOperation(operationId, {
            status: recordStatus,
            errorCode: classified.errorCode,
            operation,
            uncertain: classified.uncertain,
            completedAt: now().toISOString(),
          });
          return buildResult({
            ok: false,
            operationId,
            routerId: reqRouterId,
            operation,
            status: recordStatus,
            errorCode: classified.errorCode,
            diagnosticCode: classified.diagnosticCode,
            routerState: classified.routerState,
            httpStatus: classified.httpStatus,
            retriable,
            uncertain: classified.uncertain,
            message: rawResponse.error?.message ?? rawResponse.message ?? classified.defaultMessage,
            isRetry,
            previousOperationId,
            logPayload: safePayload,
            secretValues,
            startedAtMs,
          });
        }

        if (!validateOperationResultShape(operation, rawResponse.result)) {
          rememberOperation(operationId, {
            status: "failed",
            errorCode: "invalid_response",
            operation,
            uncertain: true,
            completedAt: now().toISOString(),
          });
          return buildResult({
            ok: false,
            operationId,
            routerId: reqRouterId,
            operation,
            status: "failed",
            errorCode: "invalid_response",
            diagnosticCode: "INVALID_RESPONSE_SHAPE",
            routerState: "disconnected",
            httpStatus: 502,
            retriable: isOperationIdempotent(operation),
            uncertain: true,
            message: `The connector returned an invalid result shape for '${operation}'.`,
            isRetry,
            previousOperationId,
            logPayload: safePayload,
            secretValues,
            startedAtMs,
          });
        }

        const sanitizedData = sanitizeRouterCommandResult(rawResponse.result);
        rememberOperation(operationId, {
          status: "succeeded",
          errorCode: null,
          operation,
          uncertain: false,
          completedAt: now().toISOString(),
        });
        return buildResult({
          ok: true,
          operationId,
          routerId: reqRouterId,
          operation,
          status: "succeeded",
          routerState: "connected",
          httpStatus: 200,
          data: sanitizedData,
          isRetry,
          previousOperationId,
          logPayload: safePayload,
          secretValues,
          startedAtMs,
        });
      } catch (error) {
        const classified = classifyProxyError(error);
        const isTimeout = classified.errorCode === "timeout";
        const recordStatus = isTimeout ? "timed_out" : "failed";
        const retriable = classified.uncertain
          ? isOperationIdempotent(operation)
          : classified.retriable;
        rememberOperation(operationId, {
          status: recordStatus,
          errorCode: classified.errorCode,
          operation,
          uncertain: classified.uncertain,
          completedAt: now().toISOString(),
        });
        return buildResult({
          ok: false,
          operationId,
          routerId: reqRouterId,
          operation,
          status: recordStatus,
          errorCode: classified.errorCode,
          diagnosticCode: classified.diagnosticCode,
          routerState: classified.routerState,
          httpStatus: classified.httpStatus,
          retriable,
          uncertain: classified.uncertain,
          message: error?.message ?? classified.defaultMessage,
          isRetry,
          previousOperationId,
          logPayload: safePayload,
          secretValues,
          startedAtMs,
        });
      } finally {
        inFlightOperationIds.delete(operationId);
      }
    },
  };
}

/**
 * Deterministic simulated connector for C2 proxy testing only.
 * Never performs network I/O and refuses to run in production.
 */
export function createSimulatedGatewayProxyConnector({
  identity = "XLINK-LAB-HEX",
  managementAddress = "10.89.0.10",
  boardName = "RB760iGS",
  routerOsVersion = "7.25.2",
  initialScenario = "success",
  scenarioSequence = null,
  delayMs = 0,
  now = () => new Date(),
  allowInProduction = false,
} = {}) {
  if (process.env.NODE_ENV === "production" && !allowInProduction) {
    throw new Error("The simulated gateway proxy connector is disabled in production.");
  }

  let currentScenario = initialScenario;
  const queuedScenarios = Array.isArray(scenarioSequence) ? [...scenarioSequence] : [];
  const users = new Map();
  let activeSessions = [];
  let userSeq = 0;
  let lastSeenAt = null;
  let lastSuccessfulCommunicationAt = null;
  let lastError = null;
  let executeCalls = 0;
  const seenOperationIds = new Set();

  function assertValidScenario(scenario) {
    if (!PROXY_SCENARIOS.includes(scenario)) {
      throw new Error(`Unsupported simulated proxy scenario: ${String(scenario)}.`);
    }
  }
  assertValidScenario(currentScenario);
  for (const item of queuedScenarios) assertValidScenario(item);

  function nextScenario() {
    if (queuedScenarios.length > 0) return queuedScenarios.shift();
    return currentScenario;
  }

  function makeError(httpStatus, message, errorCode, diagnosticCode, routerState) {
    const error = new HttpError(httpStatus, message);
    error.errorCode = errorCode;
    error.diagnosticCode = diagnosticCode;
    error.routerState = routerState;
    return error;
  }

  function sleep(ms, signal) {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      if (signal) {
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            const abortError = new HttpError(504, "Simulated request aborted due to timeout.");
            abortError.name = "AbortError";
            abortError.errorCode = "timeout";
            abortError.diagnosticCode = "CONNECTION_TIMEOUT";
            abortError.routerState = "disconnected";
            reject(abortError);
          },
          { once: true },
        );
      }
    });
  }

  const connector = {
    isConfigured: () => true,
    isSimulated: () => true,
    async getConnectionInfo() {
      const gatewayUp = currentScenario !== "gateway_unavailable";
      return {
        transport: "vps-proxy",
        simulated: true,
        connectorStatus: gatewayUp ? "connected" : "disconnected",
        reconnectionStatus: gatewayUp ? "connected" : "disconnected",
        connectedAt: gatewayUp ? now().toISOString() : null,
        lastSeenAt,
        lastSuccessfulCommunicationAt,
        lastError,
        uptimeSeconds: null,
        vpnStatus: "not-used",
      };
    },
    async execute({ operationId, operation, payload, signal }) {
      executeCalls += 1;
      seenOperationIds.add(operationId);
      const scenario = nextScenario();
      lastSeenAt = now().toISOString();

      if (scenario === "timeout") {
        // Simulate a request that exceeds the proxy deadline unless caller aborts earlier.
        await sleep(Math.max(delayMs, 5000), signal);
        throw makeError(504, "The simulated router request timed out.", "timeout", "CONNECTION_TIMEOUT", "disconnected");
      }

      if (delayMs > 0) await sleep(delayMs, signal);

      if (scenario === "gateway_unavailable") {
        const error = makeError(
          503,
          "The simulated VPS management gateway is unavailable.",
          "gateway_unavailable",
          "GATEWAY_UNAVAILABLE",
          "disconnected",
        );
        lastError = error.message;
        throw error;
      }
      if (scenario === "router_unavailable") {
        const error = makeError(
          503,
          "The simulated MikroTik router is unreachable.",
          "router_unavailable",
          "ROUTER_UNAVAILABLE",
          "disconnected",
        );
        lastError = error.message;
        throw error;
      }
      if (scenario === "authentication_failed") {
        const error = makeError(
          502,
          "The MikroTik API account credentials were rejected.",
          "authentication_failed",
          "AUTHENTICATION_FAILED",
          "authentication_failed",
        );
        lastError = error.message;
        throw error;
      }
      if (scenario === "certificate_error") {
        const error = makeError(
          503,
          "MikroTik TLS certificate validation failed.",
          "certificate_error",
          "DEPTH_ZERO_SELF_SIGNED_CERT",
          "certificate_error",
        );
        lastError = error.message;
        throw error;
      }
      if (scenario === "invalid_response") {
        lastError = "Malformed simulated RouterOS payload.";
        return "not-a-valid-response-envelope";
      }

      lastSuccessfulCommunicationAt = now().toISOString();
      lastError = null;

      switch (operation) {
        case "isReady":
          return { ok: true, result: true };
        case "getRouterStatus":
          return {
            ok: true,
            result: {
              connected: true,
              simulated: true,
              identity,
              managementAddress,
              routerOsVersion,
              boardName,
              uptime: "1d2h3m",
              cpuLoad: "5",
              totalMemory: "268435456",
              freeMemory: "200000000",
              wanInterface: "ether1",
              wanStatus: "up",
              lanInterface: "bridgeLocal",
              lanStatus: "up",
              hotspotServer: "hotspot1",
              hotspotServerStatus: "enabled",
              interfaces: [
                { name: "ether1", running: "true", disabled: "false" },
                { name: "bridgeLocal", running: "true", disabled: "false" },
                { name: "xlink-wg", running: "true", disabled: "false" },
              ],
            },
          };
        case "getActiveHotspotUsers":
          return { ok: true, result: activeSessions.map((session) => ({ ...session })) };
        case "getHotspotUsers":
          return { ok: true, result: [...users.values()].map((user) => ({ ...user })) };
        case "findHotspotUser":
          return { ok: true, result: users.has(payload.username) ? { ...users.get(payload.username) } : null };
        case "createHotspotUser": {
          if (users.has(payload.username)) {
            throw makeError(409, `Hotspot user ${payload.username} already exists.`, "execution_failed", "USER_EXISTS", "connected");
          }
          userSeq += 1;
          const record = {
            ".id": `*${userSeq}`,
            name: payload.username,
            password: payload.password,
            profile: payload.profile,
            "limit-uptime": payload.limitUptime ?? null,
            disabled: "false",
          };
          users.set(payload.username, record);
          return { ok: true, result: { ...record } };
        }
        case "activateHotspotUser": {
          if (users.has(payload.username)) {
            const existing = users.get(payload.username);
            users.set(payload.username, {
              ...existing,
              password: payload.password,
              profile: payload.profile,
              "limit-uptime": payload.limitUptime ?? existing["limit-uptime"],
              disabled: "false",
            });
            return { ok: true, result: { id: existing[".id"], username: payload.username, reused: true } };
          }
          userSeq += 1;
          const created = {
            ".id": `*${userSeq}`,
            name: payload.username,
            password: payload.password,
            profile: payload.profile,
            "limit-uptime": payload.limitUptime ?? null,
            disabled: "false",
          };
          users.set(payload.username, created);
          return { ok: true, result: { id: created[".id"], username: payload.username, reused: false } };
        }
        case "disconnectHotspotUser": {
          const before = activeSessions.length;
          activeSessions = activeSessions.filter((session) => session.user !== payload.username);
          return { ok: true, result: { disconnected: before - activeSessions.length } };
        }
        case "disableHotspotUser": {
          if (!users.has(payload.username)) return { ok: true, result: { disabled: false } };
          const existing = users.get(payload.username);
          users.set(payload.username, { ...existing, disabled: "true" });
          activeSessions = activeSessions.filter((session) => session.user !== payload.username);
          return { ok: true, result: { disabled: true } };
        }
        case "removeHotspotUser": {
          activeSessions = activeSessions.filter((session) => session.user !== payload.username);
          const existed = users.delete(payload.username);
          return { ok: true, result: { removed: existed } };
        }
        case "getInterfaceTraffic":
          return {
            ok: true,
            result: [
              { name: "ether1", running: "true", receiveBytes: "1000", transmitBytes: "2000" },
              { name: "xlink-wg", running: "true", receiveBytes: "500", transmitBytes: "500" },
            ],
          };
        case "detectNetworkConfiguration":
          return {
            ok: true,
            result: {
              connected: true,
              simulated: true,
              routerOsVersion,
              identity,
              interfaces: [],
              addresses: [],
              dhcpServers: [],
              dhcpNetworks: [],
              firewallRules: [],
              natRules: [],
              hotspotServers: [{ name: "hotspot1", disabled: "false" }],
            },
          };
        default:
          return { ok: false, error: { errorCode: "unauthorized_operation", message: "Unsupported operation." } };
      }
    },
  };

  const controls = {
    setScenario(scenario) {
      assertValidScenario(scenario);
      currentScenario = scenario;
    },
    queueScenarios(scenarios) {
      for (const scenario of scenarios) assertValidScenario(scenario);
      queuedScenarios.push(...scenarios);
    },
    setActiveSessions(sessions) {
      activeSessions = sessions.map((session) => ({ ...session }));
    },
    getExecuteCount: () => executeCalls,
    getSeenOperationIds: () => [...seenOperationIds],
    getUser: (username) => (users.has(username) ? { ...users.get(username) } : null),
    reset() {
      currentScenario = initialScenario;
      queuedScenarios.length = 0;
      users.clear();
      activeSessions = [];
      userSeq = 0;
      executeCalls = 0;
      seenOperationIds.clear();
      lastSeenAt = null;
      lastSuccessfulCommunicationAt = null;
      lastError = null;
    },
  };

  return { connector, controls };
}

/**
 * Adapter implementing createSingleRouterManager()'s connector contract on top
 * of a standalone gateway management proxy instance.
 */
export function createGatewayProxyRouterConnector({
  proxy,
  routerId,
  routerIdentity = null,
  tunnelAddress = null,
  gatewayId = null,
  generateOperationId = () => `op-${randomUUID()}`,
  timeoutMs = null,
} = {}) {
  if (!proxy || typeof proxy.handleRequest !== "function") {
    throw new Error("createGatewayProxyRouterConnector requires a gateway management proxy instance.");
  }
  const boundRouterId = routerId ?? proxy.getBoundRouterId?.() ?? null;
  if (!isValidRouterIdString(boundRouterId)) {
    throw new Error("createGatewayProxyRouterConnector requires a valid routerId.");
  }

  async function dispatch(operation, payload = {}) {
    const response = await proxy.handleRequest({
      operationId: generateOperationId(),
      routerId: boundRouterId,
      ...(routerIdentity !== null ? { routerIdentity } : {}),
      ...(tunnelAddress !== null ? { tunnelAddress } : {}),
      ...(gatewayId !== null ? { gatewayId } : {}),
      operation,
      payload,
      ...(timeoutMs !== null ? { timeoutMs } : {}),
    });

    if (!response.ok) {
      const error = new HttpError(response.httpStatus ?? 502, response.message ?? "Gateway proxy operation failed.");
      error.errorCode = response.errorCode;
      error.diagnosticCode = response.diagnosticCode;
      error.routerState = response.routerState ?? "disconnected";
      throw error;
    }
    return response.data;
  }

  return {
    isConfigured: () => Boolean(proxy.isConfigured?.()),
    isSimulated: () => Boolean(proxy.isSimulated?.()),
    getManagementAddress: () => tunnelAddress ?? proxy.getBoundTunnelAddress?.() ?? null,
    getConnectionInfo: () => proxy.getConnectionInfo(),
    async isReady() {
      try {
        return Boolean(await dispatch("isReady"));
      } catch {
        return false;
      }
    },
    getRouterStatus: () => dispatch("getRouterStatus"),
    getActiveHotspotUsers: () => dispatch("getActiveHotspotUsers"),
    getInterfaceTraffic: () => dispatch("getInterfaceTraffic"),
    detectNetworkConfiguration: () => dispatch("detectNetworkConfiguration"),
    activateHotspotUser: (args) => dispatch("activateHotspotUser", args),
    disableHotspotUser: (username) => dispatch("disableHotspotUser", { username }),
    disconnectHotspotUser: (username) => dispatch("disconnectHotspotUser", { username }),
  };
}
