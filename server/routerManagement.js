import mongoose from "mongoose";
import { HttpError } from "./errors.js";

export const ROUTER_MANAGEMENT_MODES = Object.freeze(["remote", "direct", "simulated", "vps-proxy"]);

export const REQUIRED_CONNECTOR_METHODS = Object.freeze([
  "isConfigured",
  "isReady",
  "getRouterStatus",
  "getActiveHotspotUsers",
  "getInterfaceTraffic",
  "detectNetworkConfiguration",
  "activateHotspotUser",
  "disableHotspotUser",
  "disconnectHotspotUser",
]);

export function assertSingleRouterConnector(connector) {
  if (!connector || typeof connector !== "object") {
    throw new Error("A single-router management connector object is required.");
  }
  const missing = REQUIRED_CONNECTOR_METHODS.filter(
    (method) => typeof connector[method] !== "function",
  );
  if (missing.length > 0) {
    throw new Error(`Router management connector is missing required methods: ${missing.join(", ")}.`);
  }
  return connector;
}

export function resolvePackageProfile(routerRecord, packageId) {
  const normalizedPackageId = packageId == null ? "" : String(packageId);
  const mapping = routerRecord?.hotspotSettings?.packageMappings?.find(
    (item) => String(item.packageId) === normalizedPackageId,
  );
  return mapping?.profileName ?? routerRecord?.hotspotSettings?.portalProfile ?? "default";
}

export function computeLimitUptime(durationSeconds) {
  const safeDuration =
    typeof durationSeconds === "number" && Number.isFinite(durationSeconds) && durationSeconds > 0
      ? durationSeconds
      : 86400;
  const durationHours = Math.max(1, Math.ceil(safeDuration / 3600));
  return `${durationHours}h`;
}

/**
 * Single-router management boundary that decouples billing, expiry, and admin
 * workflows from the underlying connector (on-site outbound agent, direct
 * RouterOS REST client, or dev/test simulated connector).
 *
 * Intentionally bound to exactly one router ID; multi-router routing is out of
 * scope for Phase B.
 */
export function createSingleRouterManager({
  connector,
  routerId = null,
  mode = "remote",
  resolveRouter,
  operationCoordinator = null,
  allowVpsProxyInProduction = false,
  isValidRouterId = (id) => mongoose.isValidObjectId(id),
} = {}) {
  assertSingleRouterConnector(connector);
  if (!ROUTER_MANAGEMENT_MODES.includes(mode)) {
    throw new Error(`Unsupported router management mode: ${mode}.`);
  }
  if (mode === "vps-proxy" && process.env.NODE_ENV === "production" && !allowVpsProxyInProduction) {
    throw new Error("The VPS management proxy mode is not enabled in production.");
  }
  if (typeof resolveRouter !== "function") {
    throw new Error("createSingleRouterManager requires a resolveRouter function.");
  }

  const boundRouterId = routerId ? String(routerId) : null;

  async function assertBoundMikroTikRouter(targetRouterId, subject) {
    if (!boundRouterId || !isValidRouterId(boundRouterId)) {
      throw new Error(`The ${subject} is not bound to this connector's configured router.`);
    }
    if (!targetRouterId || String(targetRouterId) !== boundRouterId) {
      throw new Error(`The ${subject} is not bound to this connector's configured router.`);
    }
    const routerRecord = await resolveRouter(targetRouterId);
    if (!routerRecord || routerRecord.enabled === false || routerRecord.vendor !== "mikrotik") {
      throw new Error(`The ${subject}'s configured MikroTik router is unavailable or disabled.`);
    }
    return routerRecord;
  }

  function buildCoordinatorError(result, fallbackMessage, defaultStatus = 502) {
    const isUncertain =
      Boolean(result?.uncertain) ||
      result?.status === "uncertain" ||
      result?.errorCode === "timeout" ||
      result?.errorCode === "invalid_response";
    const status = result?.httpStatus ?? (isUncertain ? 504 : defaultStatus);
    const error = new HttpError(status, result?.error ?? result?.message ?? fallbackMessage);
    error.errorCode = isUncertain ? "activation_uncertain" : (result?.errorCode ?? "execution_failed");
    error.uncertain = isUncertain;
    error.commandId = result?.operationId ?? result?.summary?.commandId ?? null;
    error.reconciliationStatus = result?.reconciliationStatus ?? result?.summary?.reconciliationStatus ?? null;
    return error;
  }

  function sanitizeCommandId(raw) {
    return String(raw).replace(/[^A-Za-z0-9._:-]/g, "-").slice(0, 64);
  }

  function matchesCommandLineage(targetId, ops) {
    const byId = new Map(ops.map((op) => [op.commandId, op]));
    const matching = ops.filter((op) => {
      let current = op;
      const visited = new Set();
      while (current && !visited.has(current.commandId)) {
        if (current.commandId === targetId) return true;
        visited.add(current.commandId);
        current = current.retryOfCommandId ? byId.get(current.retryOfCommandId) : null;
      }
      return false;
    });
    return matching;
  }

  const manager = {
    isConfigured: () => Boolean(connector.isConfigured()),
    isReady: async () => Boolean(await connector.isReady()),
    getConfiguredRouterId: () => boundRouterId,
    getConfiguredManagementAddress: () => connector.getManagementAddress?.() ?? null,
    getTransportMode: () => mode,
    isSimulated: () => mode === "simulated" || connector.isSimulated?.() === true,
    getOperationCoordinator: () => operationCoordinator,
    testConnection: async () => {
      if (typeof connector.testConnection === "function") {
        return connector.testConnection();
      }
      try {
        const status = await connector.getRouterStatus();
        return {
          connected: true,
          routerState: "connected",
          diagnosticCode: "AUTHENTICATED",
          message: "RouterOS REST authentication succeeded.",
          status,
        };
      } catch (error) {
        return {
          connected: false,
          routerState: error?.routerState ?? "disconnected",
          diagnosticCode: error?.diagnosticCode ?? "CONNECTION_FAILED",
          message: error instanceof Error ? error.message : "RouterOS connection failed.",
        };
      }
    },
    async activate(transaction, credentials, options = {}) {
      const routerRecord = await assertBoundMikroTikRouter(transaction?.routerId, "transaction");
      const profile = resolvePackageProfile(routerRecord, transaction?.packageId);
      const limitUptime = computeLimitUptime(transaction?.packageSnapshot?.durationSeconds);
      const payload = {
        username: credentials.username,
        password: credentials.password,
        profile,
        limitUptime,
      };

      if (!operationCoordinator) {
        const result = await connector.activateHotspotUser(payload);
        if (result === false || (typeof result === "object" && result !== null && result.active === false)) {
          throw new Error("Hotspot provisioning did not confirm activation.");
        }
        return result && typeof result === "object" ? { active: true, ...result } : { active: true };
      }

      const txId = transaction?._id ?? transaction?.id ?? null;
      const sourceType = options.sourceType ?? (txId ? "transaction" : "hotspot-account");
      const sourceId = String(options.sourceId ?? txId ?? credentials.username);
      const initialCommandId = sanitizeCommandId(options.commandId ?? `act-${sourceId}`);
      const existingOps = await operationCoordinator.findOperationsForSource({
        routerId: boundRouterId,
        sourceType,
        sourceId,
        operation: "activateHotspotUser",
      });
      const latest = existingOps.length > 0 ? existingOps[existingOps.length - 1] : null;

      let result;
      if (!latest) {
        result = await operationCoordinator.submitOperation({
          commandId: initialCommandId,
          operation: "activateHotspotUser",
          payload,
          routerId: boundRouterId,
          sourceType,
          sourceId,
        });
      } else if (latest.status === "succeeded") {
        return {
          active: true,
          alreadyActive: true,
          reconciled: false,
          commandId: latest.commandId,
          ...(latest.result && typeof latest.result === "object" ? latest.result : {}),
        };
      } else if (latest.status === "queued") {
        result = await operationCoordinator.executePending(latest.commandId, {
          routerId: boundRouterId,
        });
      } else if (latest.status === "running") {
        throw buildCoordinatorError(
          {
            ok: false,
            operationId: latest.commandId,
            status: "running",
            errorCode: "operation_in_progress",
            error: "Hotspot activation is already in progress.",
            httpStatus: 409,
          },
          "Hotspot activation is already in progress.",
          409,
        );
      } else if (latest.status === "uncertain") {
        const reconciled = await operationCoordinator.reconcileOperation(latest.commandId, {
          routerId: boundRouterId,
          username: credentials.username,
        });
        if (reconciled.ok && reconciled.outcome === "found_succeeded") {
          return {
            active: true,
            reconciled: true,
            commandId: latest.commandId,
            ...(reconciled.data && typeof reconciled.data === "object" ? reconciled.data : {}),
          };
        }
        if (reconciled.ok && reconciled.outcome === "not_found_retryable") {
          result = await operationCoordinator.retryOperation(latest.commandId, {
            payload,
          });
        } else {
          throw buildCoordinatorError(
            {
              ...reconciled,
              operationId: latest.commandId,
              uncertain: true,
              error: reconciled.error ?? "Activation outcome is uncertain and could not be reconciled yet.",
              httpStatus: 504,
            },
            "Activation outcome is uncertain and could not be reconciled yet.",
            504,
          );
        }
      } else {
        // Confirmed failure or expired command -> controlled retry with lineage
        result = await operationCoordinator.retryOperation(latest.commandId, {
          payload,
        });
      }

      if (!result?.ok) {
        throw buildCoordinatorError(result, "Hotspot provisioning did not confirm activation.");
      }
      if (result.data === false || (typeof result.data === "object" && result.data !== null && result.data.active === false)) {
        throw buildCoordinatorError(
          { ...result, ok: false, errorCode: "activation_failed", error: "Hotspot provisioning did not confirm activation." },
          "Hotspot provisioning did not confirm activation.",
        );
      }
      return {
        active: true,
        commandId: result.operationId,
        ...(result.data && typeof result.data === "object" ? result.data : {}),
      };
    },
    async disconnect(username, options = {}) {
      if (options?.routerId !== undefined) {
        await assertBoundMikroTikRouter(options.routerId, "hotspot account");
      }
      if (!operationCoordinator) {
        return connector.disableHotspotUser(username);
      }

      const sourceType = options.sourceType ?? "hotspot-account";
      const sourceId = String(options.sourceId ?? username);
      const requestedCommandId = options.commandId ? sanitizeCommandId(options.commandId) : null;
      let result;

      if (requestedCommandId) {
        const existingOps = await operationCoordinator.findOperationsForSource({
          routerId: boundRouterId,
          sourceType,
          sourceId,
          operation: "disableHotspotUser",
        });
        const lineage = matchesCommandLineage(requestedCommandId, existingOps);
        const latest = lineage.length > 0 ? lineage[lineage.length - 1] : null;
        if (!latest) {
          result = await operationCoordinator.submitOperation({
            commandId: requestedCommandId,
            operation: "disableHotspotUser",
            payload: { username },
            routerId: boundRouterId,
            sourceType,
            sourceId,
          });
        } else if (latest.status === "succeeded") {
          return {
            ...(latest.result && typeof latest.result === "object" ? latest.result : { disabled: true }),
            duplicate: true,
            commandId: latest.commandId,
          };
        } else if (latest.status === "queued") {
          result = await operationCoordinator.executePending(latest.commandId, {
            routerId: boundRouterId,
          });
        } else {
          // disableHotspotUser is idempotent: safe to retry after failed/uncertain/expired
          result = await operationCoordinator.retryOperation(latest.commandId, {
            payload: { username },
          });
        }
      } else {
        result = await operationCoordinator.submitOperation({
          operation: "disableHotspotUser",
          payload: { username },
          routerId: boundRouterId,
          sourceType,
          sourceId,
        });
      }

      if (!result?.ok) {
        const err = buildCoordinatorError(result, "Hotspot account disconnection failed.");
        if (!result?.uncertain) err.errorCode = result?.errorCode ?? "disconnect_failed";
        throw err;
      }
      return {
        ...(result.data && typeof result.data === "object" ? result.data : { disabled: true }),
        commandId: result.operationId,
      };
    },
    async disconnectSession(username, options = {}) {
      if (options?.routerId !== undefined) {
        await assertBoundMikroTikRouter(options.routerId, "hotspot session");
      }
      if (!operationCoordinator) {
        return connector.disconnectHotspotUser(username);
      }

      const sourceType = options.sourceType ?? "admin";
      const sourceId = String(options.sourceId ?? username);
      const result = await operationCoordinator.submitOperation({
        ...(options.commandId ? { commandId: sanitizeCommandId(options.commandId) } : {}),
        operation: "disconnectHotspotUser",
        payload: { username },
        routerId: boundRouterId,
        sourceType,
        sourceId,
      });
      if (!result?.ok) {
        const err = buildCoordinatorError(result, "Hotspot session disconnection failed.");
        if (!result?.uncertain) err.errorCode = result?.errorCode ?? "disconnect_failed";
        throw err;
      }
      return {
        ...(result.data && typeof result.data === "object" ? result.data : { disconnected: 0 }),
        commandId: result.operationId,
      };
    },
    status: () => connector.getRouterStatus(),
    activeSessions: () => connector.getActiveHotspotUsers(),
    interfaceTraffic: () => connector.getInterfaceTraffic(),
    detectNetworkConfiguration: () => connector.detectNetworkConfiguration(),
  };

  if (typeof connector.getConnectionInfo === "function") {
    manager.getConnectionInfo = async () => {
      const info = await connector.getConnectionInfo();
      const simulated =
        mode === "simulated" || info?.simulated === true || connector.isSimulated?.() === true;
      return {
        ...info,
        ...(simulated ? { simulated: true } : {}),
      };
    };
  }

  return manager;
}
