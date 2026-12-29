import { randomUUID } from "node:crypto";
import { HttpError } from "./errors.js";
import {
  checkTerminalHotspotAccountGuard,
  decryptOperationPayload,
  encryptOperationPayload,
  sanitizeOperationSummary,
  scrubOperationData,
  scrubOperationError,
} from "./durableRouterOperations.js";
import { isOperationIdempotent } from "./gatewayManagementProxy.js";
import {
  DEFAULT_PROXY_COMMAND_TTL_MS,
  DEFAULT_PROXY_LEASE_DURATION_MS,
  DEFAULT_PROXY_WAIT_TIMEOUT_MS,
  PROXY_ONLINE_WINDOW_MS,
} from "./gatewayProxyTransport.js";
import { validateRouterCommand } from "./routerCommands.js";

const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_PURGE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const COMMAND_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeId(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text.length > 0 ? text.toLowerCase() : null;
}

function isActiveStatus(status) {
  return status === "queued" || status === "running";
}

function isRouterHealthFresh(routerHealth, currentTime, freshnessMs = PROXY_ONLINE_WINDOW_MS) {
  const ts = routerHealth?.reportedAt ?? routerHealth?.lastCheckedAt ?? null;
  if (!ts) return false;
  const parsed = Date.parse(ts);
  if (!Number.isFinite(parsed)) return false;
  return currentTime.getTime() - parsed <= freshnessMs;
}

/**
 * Real durable operation coordinator backed by the asynchronous VPS management
 * proxy poll/result queue.
 *
 * Unlike synchronous connectors, commands stay in status "queued" in MongoDB
 * until the London VPS management proxy claims them via
 * POST /api/router-gateway/management/poll and posts the outcome via
 * POST /api/router-gateway/management/commands/:commandId/result.
 */
export function createVpsProxyOperationCoordinator({
  repository,
  hotspotAccountRepository = null,
  transactionRepository = null,
  payloadSecret,
  siteId = "vps-proxy",
  gatewayId = null,
  resolvePeerIdentity = async () => null,
  commandTtlMs = DEFAULT_PROXY_COMMAND_TTL_MS,
  leaseDurationMs = DEFAULT_PROXY_LEASE_DURATION_MS,
  waitTimeoutMs = DEFAULT_PROXY_WAIT_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  purgeRetentionMs = DEFAULT_PURGE_RETENTION_MS,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => new Date(),
  wallNow = () => Date.now(),
  generateCommandId = () => `op-${randomUUID()}`,
} = {}) {
  if (!repository || typeof repository.createIntent !== "function" || typeof repository.get !== "function") {
    throw new Error("createVpsProxyOperationCoordinator requires a durable commandRepository.");
  }
  if (typeof payloadSecret !== "string" || payloadSecret.length < 32) {
    throw new Error("createVpsProxyOperationCoordinator requires ACCESS_CREDENTIAL_ENCRYPTION_KEY (32+ chars).");
  }

  function formatRecordResponse(record, { duplicate = false, httpStatus = null, message = null } = {}) {
    const summary = sanitizeOperationSummary(record);
    const succeeded = record.status === "succeeded";
    const resolvedStatus =
      httpStatus ??
      (succeeded
        ? 200
        : record.status === "expired"
          ? 410
          : record.status === "uncertain"
            ? 504
            : isActiveStatus(record.status)
              ? 409
              : 502);
    return {
      ok: succeeded,
      duplicate,
      operationId: record.commandId,
      commandId: record.commandId,
      routerId: normalizeId(record.routerId),
      operation: record.operation,
      status: record.status,
      errorCode: record.errorCode ?? null,
      error: record.error ?? null,
      message: message ?? (
        duplicate
          ? `Operation ${record.commandId} was already recorded with status '${record.status}'.`
          : record.error ?? null
      ),
      uncertain: Boolean(record.uncertain || record.status === "uncertain"),
      reconciliationStatus: record.reconciliationStatus ?? null,
      httpStatus: resolvedStatus,
      data: summary?.result ?? null,
      summary,
    };
  }

  async function enqueueIntent({
    commandId = null,
    operation,
    payload = {},
    routerId = null,
    routerIdentity = null,
    tunnelAddress = null,
    gatewayId: reqGatewayId = gatewayId,
    sourceType = null,
    sourceId = null,
    retryOfCommandId = null,
  } = {}) {
    const boundRouterId = normalizeId(routerId);
    if (!boundRouterId) {
      return {
        ok: false,
        created: false,
        duplicate: false,
        status: "rejected",
        errorCode: "invalid_request",
        error: "A valid routerId is required.",
        httpStatus: 400,
      };
    }

    const resolvedCommandId = commandId === null ? generateCommandId() : String(commandId).trim();
    if (!COMMAND_ID_PATTERN.test(resolvedCommandId)) {
      return {
        ok: false,
        created: false,
        duplicate: false,
        status: "rejected",
        errorCode: "invalid_request",
        error: "commandId must be 1-64 characters matching [A-Za-z0-9._:-].",
        httpStatus: 400,
      };
    }

    try {
      validateRouterCommand(operation, payload);
    } catch (error) {
      return {
        ok: false,
        created: false,
        duplicate: false,
        operationId: resolvedCommandId,
        routerId: boundRouterId,
        operation,
        status: "rejected",
        errorCode: /not authorized/i.test(error?.message ?? "") ? "unauthorized_operation" : "invalid_request",
        error: scrubOperationError(error?.message),
        httpStatus: 400,
      };
    }

    const guardFailure = await checkTerminalHotspotAccountGuard({
      hotspotAccountRepository,
      operation,
      sourceType,
      sourceId,
    });
    if (guardFailure) {
      return {
        ...guardFailure,
        created: false,
        operationId: resolvedCommandId,
        routerId: boundRouterId,
      };
    }

    if (retryOfCommandId) {
      const previous = await repository.get(retryOfCommandId);
      if (!previous) {
        return {
          ok: false,
          created: false,
          duplicate: false,
          operationId: resolvedCommandId,
          routerId: boundRouterId,
          operation,
          status: "rejected",
          errorCode: "retry_source_not_found",
          error: `Previous command ${retryOfCommandId} was not found.`,
          httpStatus: 404,
        };
      }
      if (normalizeId(previous.routerId) !== boundRouterId) {
        return {
          ok: false,
          created: false,
          duplicate: false,
          operationId: resolvedCommandId,
          routerId: boundRouterId,
          operation,
          status: "rejected",
          errorCode: "router_mismatch",
          error: "Retry target routerId does not match the original command.",
          httpStatus: 403,
        };
      }
      if (previous.status === "succeeded") {
        return {
          ok: false,
          created: false,
          duplicate: false,
          operationId: resolvedCommandId,
          routerId: boundRouterId,
          operation,
          status: "rejected",
          errorCode: "already_succeeded",
          error: `Refusing to retry command ${retryOfCommandId} because it already succeeded.`,
          httpStatus: 409,
        };
      }
      if (isActiveStatus(previous.status)) {
        return {
          ok: false,
          created: false,
          duplicate: true,
          operationId: resolvedCommandId,
          routerId: boundRouterId,
          operation,
          status: "rejected",
          errorCode: "operation_in_progress",
          error: `Command ${retryOfCommandId} is still ${previous.status}.`,
          httpStatus: 409,
        };
      }
      const isReconciledRetryable =
        previous.status === "uncertain" && previous.reconciliationStatus === "not_found_retryable";
      if (previous.status === "uncertain" && !isOperationIdempotent(operation) && !isReconciledRetryable) {
        return {
          ok: false,
          created: false,
          duplicate: false,
          operationId: resolvedCommandId,
          routerId: boundRouterId,
          operation,
          status: "rejected",
          errorCode: "unsafe_retry_blocked",
          error: `Refusing to retry uncertain non-idempotent operation '${operation}' (${retryOfCommandId}) before reconciliation confirms absence.`,
          uncertain: true,
          httpStatus: 409,
        };
      }
    }

    const existing = await repository.get(resolvedCommandId);
    if (existing) {
      return {
        ...formatRecordResponse(existing, { duplicate: true }),
        created: false,
      };
    }

    let resolvedIdentity = routerIdentity;
    let resolvedTunnel = tunnelAddress;
    if ((!resolvedIdentity || !resolvedTunnel) && typeof resolvePeerIdentity === "function") {
      const registration = await resolvePeerIdentity(boundRouterId);
      resolvedIdentity = resolvedIdentity ?? registration?.routerIdentity ?? null;
      resolvedTunnel = resolvedTunnel ?? registration?.tunnelAddress ?? null;
    }

    const currentTime = now();
    const expiresAt = new Date(currentTime.getTime() + commandTtlMs);
    const purgeAt = new Date(currentTime.getTime() + purgeRetentionMs);
    const encryptedPayload = encryptOperationPayload(payload, payloadSecret, {
      siteId,
      routerId: boundRouterId,
      commandId: resolvedCommandId,
      operation,
    });

    let createResult = await repository.createIntent({
      commandId: resolvedCommandId,
      siteId,
      operation,
      encryptedPayload,
      status: "queued",
      transport: "vps-proxy",
      routerId: boundRouterId,
      routerIdentity: resolvedIdentity ?? null,
      gatewayId: reqGatewayId ?? gatewayId ?? null,
      tunnelAddress: resolvedTunnel ?? null,
      sourceType,
      sourceId,
      retryOfCommandId,
      operationMeta: {
        idempotent: isOperationIdempotent(operation),
        sourceType: sourceType ?? null,
        sourceId: sourceId ?? null,
        retryOfCommandId: retryOfCommandId ?? null,
        payloadSummary: scrubOperationData(payload),
      },
      expiresAt,
      purgeAt,
    });

    if (
      !createResult.created &&
      createResult.conflict === "active_source" &&
      createResult.record &&
      typeof repository.sweepExpiredLeases === "function"
    ) {
      const conflict = createResult.record;
      const nowMs = now().getTime();
      const conflictExpired =
        (conflict.status === "queued" &&
          conflict.expiresAt &&
          new Date(conflict.expiresAt).getTime() <= nowMs) ||
        (conflict.status === "running" &&
          conflict.leaseExpiresAt &&
          new Date(conflict.leaseExpiresAt).getTime() <= nowMs);
      if (conflictExpired) {
        await repository.sweepExpiredLeases({
          routerId: boundRouterId,
          siteId,
          nowDate: now(),
        });
        createResult = await repository.createIntent({
          commandId: resolvedCommandId,
          siteId,
          operation,
          encryptedPayload,
          status: "queued",
          transport: "vps-proxy",
          routerId: boundRouterId,
          routerIdentity: resolvedIdentity ?? null,
          gatewayId: reqGatewayId ?? gatewayId ?? null,
          tunnelAddress: resolvedTunnel ?? null,
          sourceType,
          sourceId,
          retryOfCommandId,
          operationMeta: {
            idempotent: isOperationIdempotent(operation),
            sourceType: sourceType ?? null,
            sourceId: sourceId ?? null,
            retryOfCommandId: retryOfCommandId ?? null,
            payloadSummary: scrubOperationData(payload),
          },
          expiresAt,
          purgeAt,
        });
      }
    }

    if (!createResult.created) {
      if (createResult.conflict === "command_id" && createResult.record) {
        return {
          ...formatRecordResponse(createResult.record, { duplicate: true }),
          created: false,
        };
      }
      return {
        ok: false,
        created: false,
        duplicate: true,
        operationId: resolvedCommandId,
        routerId: boundRouterId,
        operation,
        status: "duplicate",
        errorCode: "operation_in_progress",
        error: `An active '${operation}' command is already in progress for this router and source.`,
        uncertain: false,
        reconciliationStatus: null,
        httpStatus: 409,
        data: null,
        summary: sanitizeOperationSummary(createResult.record),
      };
    }

    if (
      sourceType === "transaction" &&
      sourceId &&
      typeof transactionRepository?.setLastCommandId === "function"
    ) {
      await transactionRepository.setLastCommandId(sourceId, resolvedCommandId);
    }

    return {
      ok: true,
      created: true,
      duplicate: false,
      operationId: resolvedCommandId,
      commandId: resolvedCommandId,
      routerId: boundRouterId,
      operation,
      status: "queued",
      summary: sanitizeOperationSummary(createResult.record),
    };
  }

  /**
   * Waits for the VPS management proxy daemon to claim and complete a queued
   * (or already running) command. Never marks an unconfirmed command succeeded.
   */
  async function executePending(commandId, { routerId = null, timeoutMs = null } = {}) {
    const initial = await repository.get(commandId);
    if (!initial) {
      return {
        ok: false,
        duplicate: false,
        operationId: commandId,
        status: "rejected",
        errorCode: "not_found",
        error: `Command ${commandId} was not found.`,
        httpStatus: 404,
      };
    }

    const expectedRouterId = normalizeId(routerId ?? initial.routerId);
    if (normalizeId(initial.routerId) !== expectedRouterId) {
      return {
        ok: false,
        duplicate: false,
        operationId: commandId,
        routerId: expectedRouterId,
        operation: initial.operation,
        status: "rejected",
        errorCode: "router_mismatch",
        error: "Requested routerId does not match the persisted command.",
        httpStatus: 403,
      };
    }

    if (!isActiveStatus(initial.status)) {
      return formatRecordResponse(initial, { duplicate: true });
    }

    if (initial.status === "queued") {
      const guardFailure = await checkTerminalHotspotAccountGuard({
        hotspotAccountRepository,
        operation: initial.operation,
        sourceType: initial.sourceType,
        sourceId: initial.sourceId,
      });
      if (guardFailure) {
        if (typeof repository.expire === "function") {
          const expired = await repository.expire(commandId, {
            routerId: expectedRouterId,
            siteId,
            error: guardFailure.error,
            errorCode: guardFailure.errorCode,
            nowDate: now(),
          });
          if (!expired.ok) {
            const current = await repository.get(commandId);
            if (current && !isActiveStatus(current.status)) {
              return formatRecordResponse(current, { duplicate: true });
            }
          }
        }
        return { ...guardFailure, operationId: commandId, commandId, routerId: expectedRouterId };
      }
    }

    const effectiveTimeoutMs =
      typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : waitTimeoutMs;
    const deadline = wallNow() + effectiveTimeoutMs;

    while (wallNow() < deadline) {
      const current = await repository.get(commandId);
      if (!current) {
        return {
          ok: false,
          duplicate: false,
          operationId: commandId,
          routerId: expectedRouterId,
          status: "failed",
          errorCode: "command_disappeared",
          error: "Queued router command record disappeared.",
          httpStatus: 500,
        };
      }
      if (!isActiveStatus(current.status)) {
        return formatRecordResponse(current, { duplicate: false });
      }
      if (
        current.status === "queued" &&
        current.expiresAt &&
        new Date(current.expiresAt).getTime() <= now().getTime()
      ) {
        if (typeof repository.expire === "function") {
          const expired = await repository.expire(commandId, {
            routerId: expectedRouterId,
            siteId,
            errorCode: "command_expired",
            error: "Router command expired before execution.",
            nowDate: now(),
          });
          if (expired.ok) {
            return formatRecordResponse(expired.record, { duplicate: false, httpStatus: 410 });
          }
        } else if (typeof repository.sweepExpiredLeases === "function") {
          await repository.sweepExpiredLeases({
            routerId: expectedRouterId,
            siteId,
            nowDate: now(),
          });
        }
        const rechecked = await repository.get(commandId);
        if (rechecked && !isActiveStatus(rechecked.status)) {
          return formatRecordResponse(rechecked, { duplicate: false, httpStatus: rechecked.status === "expired" ? 410 : undefined });
        }
      }
      if (
        current.status === "running" &&
        current.leaseExpiresAt &&
        new Date(current.leaseExpiresAt).getTime() <= now().getTime() &&
        typeof repository.sweepExpiredLeases === "function"
      ) {
        await repository.sweepExpiredLeases({
          routerId: expectedRouterId,
          siteId,
          nowDate: now(),
        });
        const swept = await repository.get(commandId);
        if (swept && !isActiveStatus(swept.status)) {
          return formatRecordResponse(swept, { duplicate: false, httpStatus: 504 });
        }
      }
      await sleepImpl(pollIntervalMs);
    }

    let latest = await repository.get(commandId);
    if (latest && !isActiveStatus(latest.status)) {
      return formatRecordResponse(latest, { duplicate: false });
    }

    // Atomically expire unclaimed queued commands so the proxy cannot execute them
    // after the caller has timed out, and stale rows cannot block future operations.
    if (latest?.status === "queued" && typeof repository.expire === "function") {
      const isPastExpiry = Boolean(
        latest.expiresAt && new Date(latest.expiresAt).getTime() <= now().getTime(),
      );
      const expired = await repository.expire(commandId, {
        routerId: expectedRouterId,
        siteId,
        errorCode: isPastExpiry ? "command_expired" : "wait_timeout",
        error: isPastExpiry
          ? "Router command expired before VPS management proxy claimed it."
          : `Timed out waiting for VPS management proxy to claim ${latest.operation}; command expired before execution.`,
        nowDate: now(),
      });
      if (expired.ok) {
        return formatRecordResponse(expired.record, {
          duplicate: false,
          httpStatus: isPastExpiry ? 410 : 504,
        });
      }
      latest = await repository.get(commandId);
      if (latest && !isActiveStatus(latest.status)) {
        return formatRecordResponse(latest, { duplicate: false });
      }
    }

    // For in-flight running commands, atomically move to 'uncertain' so late proxy
    // results cannot overwrite the terminal state without reconciliation.
    if (latest?.status === "running") {
      if (
        latest.leaseExpiresAt &&
        new Date(latest.leaseExpiresAt).getTime() <= now().getTime() &&
        typeof repository.sweepExpiredLeases === "function"
      ) {
        await repository.sweepExpiredLeases({
          routerId: expectedRouterId,
          siteId,
          nowDate: now(),
        });
        latest = await repository.get(commandId);
        if (latest && !isActiveStatus(latest.status)) {
          return formatRecordResponse(latest, { duplicate: false, httpStatus: 504 });
        }
      }
      if (latest?.status === "running" && typeof repository.complete === "function") {
        const timedOut = await repository.complete(commandId, {
          routerId: expectedRouterId,
          routerIdentity: latest.routerIdentity ?? null,
          gatewayId: latest.gatewayId ?? null,
          siteId,
          status: "uncertain",
          error: `Timed out waiting for VPS management proxy result for ${latest.operation}. Reconcile before retrying.`,
          errorCode: "activation_uncertain",
          uncertain: true,
          reconciliationStatus: "pending",
          nowDate: now(),
        });
        if (timedOut.ok) {
          return formatRecordResponse(timedOut.record, { duplicate: false, httpStatus: 504 });
        }
        latest = await repository.get(commandId);
        if (latest && !isActiveStatus(latest.status)) {
          return formatRecordResponse(latest, { duplicate: false });
        }
      }
    }

    return {
      ok: false,
      duplicate: false,
      operationId: commandId,
      commandId,
      routerId: expectedRouterId,
      operation: latest?.operation ?? initial.operation,
      status: latest?.status ?? initial.status,
      errorCode: "activation_uncertain",
      error: `Timed out waiting for VPS management proxy result for ${latest?.operation ?? initial.operation}. Reconcile before retrying.`,
      uncertain: true,
      reconciliationStatus: latest?.reconciliationStatus ?? "pending",
      httpStatus: 504,
      data: null,
      summary: sanitizeOperationSummary(latest ?? initial),
    };
  }

  async function submitOperation(input) {
    const enqueued = await enqueueIntent(input);
    if (!enqueued.created) {
      return enqueued;
    }
    return executePending(enqueued.operationId, {
      routerId: enqueued.routerId,
      timeoutMs: input?.timeoutMs ?? null,
    });
  }

  async function reconcileOperation(commandId, { routerId = null, username = null, timeoutMs = null } = {}) {
    const original = await repository.get(commandId);
    if (!original) {
      return {
        ok: false,
        status: "rejected",
        errorCode: "not_found",
        error: `Command ${commandId} was not found.`,
        httpStatus: 404,
      };
    }

    const expectedRouterId = normalizeId(routerId ?? original.routerId);
    if (normalizeId(original.routerId) !== expectedRouterId) {
      return {
        ok: false,
        status: "rejected",
        errorCode: "router_mismatch",
        error: "Requested routerId does not match the command to reconcile.",
        httpStatus: 403,
      };
    }

    if (original.status !== "uncertain") {
      return {
        ok: false,
        status: "rejected",
        errorCode: "invalid_state",
        error: `Only uncertain commands can be reconciled (current status: '${original.status}').`,
        httpStatus: 409,
        summary: sanitizeOperationSummary(original),
      };
    }

    const targetUsername =
      username ??
      original.operationMeta?.payloadSummary?.username ??
      null;
    if (!targetUsername || typeof targetUsername !== "string") {
      return {
        ok: false,
        status: "rejected",
        errorCode: "invalid_request",
        error: "A hotspot username is required to reconcile this operation.",
        httpStatus: 400,
      };
    }

    const probeCommandId = generateCommandId();
    const probeResult = await submitOperation({
      commandId: probeCommandId,
      operation: "findHotspotUser",
      payload: { username: targetUsername },
      routerId: expectedRouterId,
      routerIdentity: original.routerIdentity,
      tunnelAddress: original.tunnelAddress,
      gatewayId: original.gatewayId,
      sourceType: original.sourceType,
      sourceId: original.sourceId,
      timeoutMs,
    });

    if (!probeResult.ok) {
      if (probeResult.errorCode === "operation_in_progress") {
        return {
          ok: false,
          outcome: "reconciliation_in_progress",
          probeCommandId: probeResult.summary?.commandId ?? null,
          reconciliationStatus: original.reconciliationStatus ?? "pending",
          status: original.status,
          uncertain: true,
          errorCode: "operation_in_progress",
          error: "A reconciliation probe is already in progress for this command.",
          httpStatus: 409,
          summary: sanitizeOperationSummary(original),
        };
      }
      if (probeResult.status === "rejected") {
        return {
          ok: false,
          outcome: "reconciliation_rejected",
          probeCommandId: null,
          reconciliationStatus: original.reconciliationStatus ?? "pending",
          status: original.status,
          uncertain: true,
          errorCode: probeResult.errorCode ?? "reconciliation_failed",
          error: probeResult.error ?? "Reconciliation probe was rejected before execution.",
          httpStatus: probeResult.httpStatus ?? 409,
          summary: sanitizeOperationSummary(original),
        };
      }
      const persistedProbeId = probeResult.summary?.commandId ?? probeResult.operationId ?? null;
      const updated = await repository.recordReconciliation(commandId, {
        routerId: expectedRouterId,
        siteId,
        status: "uncertain",
        uncertain: true,
        reconciliationStatus: "failed",
        reconciledByOperationId: persistedProbeId,
        nowDate: now(),
      });
      const record = updated.ok
        ? updated.record
        : (await repository.get(commandId)) ?? original;
      return {
        ok: false,
        outcome: "reconciliation_failed",
        probeCommandId: persistedProbeId,
        reconciliationStatus: record.reconciliationStatus ?? "failed",
        status: record.status,
        uncertain: Boolean(record.uncertain),
        errorCode: probeResult.errorCode ?? "reconciliation_failed",
        error: probeResult.error ?? "Reconciliation probe failed.",
        httpStatus: probeResult.httpStatus ?? 504,
        summary: sanitizeOperationSummary(record),
      };
    }

    const persistedProbeId = probeResult.summary?.commandId ?? probeResult.operationId ?? probeCommandId;
    if (probeResult.data && isRecord(probeResult.data)) {
      const updated = await repository.recordReconciliation(commandId, {
        routerId: expectedRouterId,
        siteId,
        status: "succeeded",
        uncertain: false,
        reconciliationStatus: "found_succeeded",
        reconciledByOperationId: persistedProbeId,
        result: scrubOperationData(probeResult.data),
        error: null,
        errorCode: null,
        nowDate: now(),
      });
      const record = updated.ok
        ? updated.record
        : (await repository.get(commandId)) ?? original;
      return {
        ok: true,
        outcome: record.reconciliationStatus ?? "found_succeeded",
        probeCommandId: record.reconciledByOperationId ?? persistedProbeId,
        reconciliationStatus: record.reconciliationStatus ?? "found_succeeded",
        status: record.status,
        uncertain: Boolean(record.uncertain),
        data: scrubOperationData(record.result ?? probeResult.data),
        summary: sanitizeOperationSummary(record),
      };
    }

    const updated = await repository.recordReconciliation(commandId, {
      routerId: expectedRouterId,
      siteId,
      status: "uncertain",
      uncertain: true,
      reconciliationStatus: "not_found_retryable",
      reconciledByOperationId: persistedProbeId,
      nowDate: now(),
    });
    const record = updated.ok
      ? updated.record
      : (await repository.get(commandId)) ?? original;
    return {
      ok: true,
      outcome: record.reconciliationStatus ?? "not_found_retryable",
      probeCommandId: record.reconciledByOperationId ?? persistedProbeId,
      reconciliationStatus: record.reconciliationStatus ?? "not_found_retryable",
      status: record.status,
      uncertain: Boolean(record.uncertain),
      summary: sanitizeOperationSummary(record),
    };
  }

  async function retryOperation(originalCommandId, { commandId = null, payload = null, timeoutMs = null } = {}) {
    const original = await repository.get(originalCommandId);
    if (!original) {
      return {
        ok: false,
        status: "rejected",
        errorCode: "not_found",
        error: `Command ${originalCommandId} was not found.`,
        httpStatus: 404,
      };
    }

    let resolvedPayload = payload;
    if (resolvedPayload === null) {
      try {
        resolvedPayload = decryptOperationPayload(original.encryptedPayload, payloadSecret, {
          siteId,
          routerId: normalizeId(original.routerId),
          commandId: original.commandId,
          operation: original.operation,
        });
      } catch {
        return {
          ok: false,
          status: "rejected",
          errorCode: "payload_decryption_failed",
          error: "Original operation payload could not be decrypted for retry.",
          httpStatus: 500,
        };
      }
    }

    return submitOperation({
      commandId,
      operation: original.operation,
      payload: resolvedPayload,
      routerId: normalizeId(original.routerId),
      routerIdentity: original.routerIdentity,
      tunnelAddress: original.tunnelAddress,
      gatewayId: original.gatewayId,
      sourceType: original.sourceType,
      sourceId: original.sourceId,
      retryOfCommandId: original.commandId,
      timeoutMs,
    });
  }

  return {
    enqueueIntent,
    executePending,
    submitOperation,
    reconcileOperation,
    retryOperation,
    leaseDurationMs,
    commandTtlMs,
    async getOperationSummary(commandId) {
      const record = await repository.get(commandId);
      return sanitizeOperationSummary(record);
    },
    async findOperationsForSource(filter = {}) {
      if (typeof repository.findBySource !== "function") return [];
      const records = await repository.findBySource(filter);
      return records.map(sanitizeOperationSummary);
    },
    async listOperations(filter = {}) {
      const records = await repository.list(filter);
      return records.map(sanitizeOperationSummary);
    },
    async sweepExpiredLeases({ routerId = null, limit = 100 } = {}) {
      if (typeof repository.sweepExpiredLeases !== "function") {
        return { swept: 0, commandIds: [] };
      }
      return repository.sweepExpiredLeases({
        routerId,
        siteId,
        nowDate: now(),
        limit,
      });
    },
  };
}

/**
 * Production single-router connector that dispatches MikroTik operations
 * through the durable RouterCommand queue (transport: "vps-proxy") polled by
 * the London VPS management proxy daemon.
 *
 * Truthfulness invariant:
 * - isReady() and getConnectionInfo() return connected/online ONLY when BOTH
 *   the WireGuard tunnel handshake AND a fresh VPS proxy RouterOS REST auth
 *   report are verified. A tunnel handshake or stale report never reports online.
 */
export function createVpsProxyConnector({
  gatewayId,
  routerId,
  siteId = "vps-proxy",
  payloadSecret,
  commandRepository,
  hotspotAccountRepository = null,
  transactionRepository = null,
  proxyHealthStore,
  resolveGatewayRegistration,
  commandTtlMs = DEFAULT_PROXY_COMMAND_TTL_MS,
  leaseDurationMs = DEFAULT_PROXY_LEASE_DURATION_MS,
  waitTimeoutMs = DEFAULT_PROXY_WAIT_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => new Date(),
  wallNow = () => Date.now(),
} = {}) {
  if (!commandRepository) {
    throw new Error("createVpsProxyConnector requires a durable commandRepository.");
  }
  if (typeof payloadSecret !== "string" || payloadSecret.length < 32) {
    throw new Error("createVpsProxyConnector requires ACCESS_CREDENTIAL_ENCRYPTION_KEY (32+ chars).");
  }

  const normalizedRouterId = normalizeId(routerId);

  async function resolvePeerIdentity(targetRouterId = normalizedRouterId) {
    if (!targetRouterId || typeof resolveGatewayRegistration !== "function") {
      return null;
    }
    const registration = await resolveGatewayRegistration(targetRouterId);
    if (!registration || registration.active !== true || registration.status === "revoked") {
      return null;
    }
    return registration;
  }

  const coordinator = createVpsProxyOperationCoordinator({
    repository: commandRepository,
    hotspotAccountRepository,
    transactionRepository,
    payloadSecret,
    siteId,
    gatewayId,
    resolvePeerIdentity,
    commandTtlMs,
    leaseDurationMs,
    waitTimeoutMs,
    pollIntervalMs,
    sleepImpl,
    now,
    wallNow,
  });

  async function checkReadiness() {
    if (!normalizedRouterId || !gatewayId) {
      return {
        connected: false,
        routerState: "not_configured",
        diagnosticCode: "PROXY_NOT_CONFIGURED",
        message: "VPS management proxy router binding is not configured.",
      };
    }
    const [registration, proxyStatus, routerHealth] = await Promise.all([
      resolvePeerIdentity(),
      proxyHealthStore?.getProxyStatus ? proxyHealthStore.getProxyStatus(gatewayId) : { online: false },
      proxyHealthStore?.getRouterHealth ? proxyHealthStore.getRouterHealth(normalizedRouterId) : null,
    ]);

    const tunnelConnected =
      registration?.provisioningStatus === "provisioned" &&
      registration?.status === "connected";
    if (!tunnelConnected) {
      return {
        connected: false,
        routerState: "tunnel_disconnected",
        diagnosticCode: "TUNNEL_UNVERIFIED",
        message: "No fresh WireGuard handshake verified for this router.",
      };
    }
    if (!proxyStatus?.online) {
      return {
        connected: false,
        routerState: "proxy_offline",
        diagnosticCode: "PROXY_OFFLINE",
        message: "The VPS management proxy daemon is offline.",
      };
    }
    if (!isRouterHealthFresh(routerHealth, now())) {
      return {
        connected: false,
        routerState: "stale",
        diagnosticCode: "ROUTER_HEALTH_STALE",
        message: "The router health report from the VPS management proxy is stale.",
      };
    }
    if (
      routerHealth?.managementConnectionStatus !== "connected" ||
      routerHealth?.routerOsStatus !== "authenticated"
    ) {
      return {
        connected: false,
        routerState: routerHealth?.routerOsStatus ?? "unavailable",
        diagnosticCode: "ROUTER_AUTH_UNVERIFIED",
        message: "WireGuard tunnel is up, but RouterOS REST API authentication is not verified.",
      };
    }
    return {
      connected: true,
      routerState: "connected",
      diagnosticCode: "AUTHENTICATED",
      message: "WireGuard tunnel and VPS proxy RouterOS REST authentication verified.",
      tunnelAddress: registration.tunnelAddress,
      lastCheckedAt: routerHealth.lastCheckedAt ?? null,
    };
  }

  async function enqueueAndWait(operation, payload = {}) {
    const registration = await resolvePeerIdentity();
    if (!registration) {
      throw new HttpError(503, "No active WireGuard registration exists for this router.");
    }
    const outcome = await coordinator.submitOperation({
      operation,
      payload,
      routerId: normalizedRouterId,
      routerIdentity: registration.routerIdentity,
      tunnelAddress: registration.tunnelAddress,
      gatewayId,
    });
    if (outcome.ok) {
      return outcome.data;
    }
    const isUncertain =
      Boolean(outcome.uncertain) ||
      outcome.status === "uncertain" ||
      outcome.errorCode === "activation_uncertain";
    const status = outcome.httpStatus ?? (isUncertain ? 504 : 502);
    const error = new HttpError(status, outcome.error ?? `Router command ${operation} failed.`);
    error.errorCode = isUncertain ? "activation_uncertain" : (outcome.errorCode ?? "execution_failed");
    if (isUncertain) error.uncertain = true;
    if (outcome.operationId) error.commandId = outcome.operationId;
    throw error;
  }

  return {
    isConfigured: () => Boolean(normalizedRouterId && gatewayId && payloadSecret),
    isReady: async () => (await checkReadiness()).connected,
    isSimulated: () => false,
    getManagementAddress: () => null,
    getOperationCoordinator: () => coordinator,
    getConnectionInfo: async () => {
      const readiness = await checkReadiness();
      return {
        mode: "vps-proxy",
        gatewayId,
        routerId: normalizedRouterId,
        connected: readiness.connected,
        routerState: readiness.routerState,
        diagnosticCode: readiness.diagnosticCode,
        tunnelAddress: readiness.tunnelAddress ?? null,
        lastCheckedAt: readiness.lastCheckedAt ?? null,
      };
    },
    testConnection: () => checkReadiness(),
    getRouterStatus: () => enqueueAndWait("getRouterStatus", {}),
    getActiveHotspotUsers: () => enqueueAndWait("getActiveHotspotUsers", {}),
    getInterfaceTraffic: () => enqueueAndWait("getInterfaceTraffic", {}),
    detectNetworkConfiguration: () => enqueueAndWait("detectNetworkConfiguration", {}),
    activateHotspotUser: (payload) => enqueueAndWait("activateHotspotUser", payload),
    disableHotspotUser: (username) => enqueueAndWait("disableHotspotUser", { username }),
    disconnectHotspotUser: (username) => enqueueAndWait("disconnectHotspotUser", { username }),
  };
}
