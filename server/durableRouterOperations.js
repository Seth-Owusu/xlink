import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  randomUUID,
} from "node:crypto";
import {
  isOperationIdempotent,
  redactSensitiveData,
} from "./gatewayManagementProxy.js";
import {
  sanitizeRouterCommandResult,
  validateRouterCommand,
} from "./routerCommands.js";

/**
 * Phase C5 durable router operation tracking, atomic queue coordination,
 * and reconciliation helpers (development/testing only).
 *
 * Reuses the existing RouterCommand collection schema without introducing
 * a redundant ledger collection. Performs ZERO live network calls and does
 * NOT mount Express routes on the production server.
 */

const PAYLOAD_KEY_CONTEXT = "xlink-gateway-proxy-command-payload-v1";
const COMMAND_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
const DEFAULT_COMMAND_TTL_MS = 30_000;
const DEFAULT_LEASE_DURATION_MS = 30_000;
const DEFAULT_PURGE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const EXTRA_SENSITIVE_KEY_PATTERN = /(?:password|secret|token|private.?key|credential|authorization|cookie|api.?key|card.?number|cvv|pin|momo.?pin|account.?number|payment.?details|provider.?payload)/i;
const TERMINAL_ACCOUNT_STATUSES = new Set(["expired", "revoked"]);

export const DURABLE_COMMAND_STATUSES = Object.freeze([
  "queued",
  "running",
  "succeeded",
  "failed",
  "expired",
  "uncertain",
]);

export const RECONCILIATION_STATUSES = Object.freeze([
  "not_needed",
  "pending",
  "found_succeeded",
  "not_found_retryable",
  "failed",
]);

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepClone(value) {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) return value.map(deepClone);
  const copy = {};
  for (const [key, item] of Object.entries(value)) {
    copy[key] = deepClone(item);
  }
  return copy;
}

function normalizeId(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text.length > 0 ? text : null;
}

function isValidCommandId(value) {
  return typeof value === "string" && COMMAND_ID_PATTERN.test(value);
}

function toDate(value) {
  return value instanceof Date ? new Date(value.getTime()) : new Date(value);
}

function derivePayloadKey(secret) {
  return createHmac("sha256", secret).update(PAYLOAD_KEY_CONTEXT).digest();
}

function buildPayloadAad({ siteId, routerId, commandId, operation }) {
  return Buffer.from(`${siteId}\n${routerId ?? ""}\n${commandId}\n${operation}`);
}

export function encryptOperationPayload(payload, secret, context) {
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error("A dedicated payloadSecret of at least 32 characters is required.");
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", derivePayloadKey(secret), iv);
  cipher.setAAD(buildPayloadAad(context));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]);
  return {
    iv: iv.toString("base64url"),
    authTag: cipher.getAuthTag().toString("base64url"),
    ciphertext: ciphertext.toString("base64url"),
  };
}

export function decryptOperationPayload(encrypted, secret, context) {
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error("A dedicated payloadSecret of at least 32 characters is required.");
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    derivePayloadKey(secret),
    Buffer.from(encrypted.iv, "base64url"),
  );
  decipher.setAAD(buildPayloadAad(context));
  decipher.setAuthTag(Buffer.from(encrypted.authTag, "base64url"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(encrypted.ciphertext, "base64url")),
    decipher.final(),
  ]).toString("utf8");
  return JSON.parse(plaintext);
}

function collectSecretValues(value, target = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) collectSecretValues(item, target);
    return target;
  }
  if (!isRecord(value)) return target;
  for (const [key, item] of Object.entries(value)) {
    if (EXTRA_SENSITIVE_KEY_PATTERN.test(key) && typeof item === "string" && item.length >= 3) {
      target.add(item);
    } else {
      collectSecretValues(item, target);
    }
  }
  return target;
}

export function scrubOperationData(value) {
  const withoutSecrets = sanitizeRouterCommandResult(redactSensitiveData(value));
  function stripDeep(node) {
    if (Array.isArray(node)) return node.map(stripDeep);
    if (!isRecord(node)) return node;
    const output = {};
    for (const [key, item] of Object.entries(node)) {
      if (EXTRA_SENSITIVE_KEY_PATTERN.test(key)) {
        output[key] = "[REDACTED]";
      } else {
        output[key] = stripDeep(item);
      }
    }
    return output;
  }
  return stripDeep(withoutSecrets);
}

export function scrubOperationError(message, secretValues = new Set()) {
  let text = typeof message === "string" && message.trim()
    ? message.trim()
    : "Router operation failed.";
  for (const secret of secretValues) {
    if (secret && text.includes(secret)) {
      text = text.split(secret).join("[REDACTED]");
    }
  }
  text = text.replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]");
  text = text.replace(
    /\b(password|secret|token|api[_-]?key|authorization|pin|cvv)\s*([:=])\s*\S+/gi,
    "$1$2[REDACTED]",
  );
  return text.slice(0, 300);
}

export function sanitizeOperationSummary(record) {
  if (!record) return null;
  return {
    commandId: record.commandId,
    siteId: record.siteId,
    transport: record.transport ?? "remote",
    routerId: normalizeId(record.routerId),
    routerIdentity: record.routerIdentity ?? null,
    gatewayId: record.gatewayId ?? null,
    tunnelAddress: record.tunnelAddress ?? null,
    operation: record.operation,
    sourceType: record.sourceType ?? null,
    sourceId: record.sourceId ?? null,
    status: record.status,
    attempts: record.attempts ?? 0,
    errorCode: record.errorCode ?? null,
    error: record.error ?? null,
    uncertain: Boolean(record.uncertain),
    retryOfCommandId: record.retryOfCommandId ?? null,
    reconciledAt: record.reconciledAt ? toDate(record.reconciledAt).toISOString() : null,
    reconciliationStatus: record.reconciliationStatus ?? null,
    reconciledByOperationId: record.reconciledByOperationId ?? null,
    operationMeta: record.operationMeta ? scrubOperationData(record.operationMeta) : null,
    result: record.result !== undefined && record.result !== null
      ? scrubOperationData(record.result)
      : null,
    claimedAt: record.claimedAt ? toDate(record.claimedAt).toISOString() : null,
    leaseExpiresAt: record.leaseExpiresAt ? toDate(record.leaseExpiresAt).toISOString() : null,
    completedAt: record.completedAt ? toDate(record.completedAt).toISOString() : null,
    expiresAt: record.expiresAt ? toDate(record.expiresAt).toISOString() : null,
    createdAt: record.createdAt ? toDate(record.createdAt).toISOString() : null,
    updatedAt: record.updatedAt ? toDate(record.updatedAt).toISOString() : null,
  };
}

function buildActiveSourceKey({ routerId, sourceType, sourceId, operation }) {
  const normalizedRouterId = normalizeId(routerId);
  if (!normalizedRouterId || !sourceType || !sourceId) return null;
  return `${normalizedRouterId}::${sourceType}::${sourceId}::${operation}`;
}

function isActiveStatus(status) {
  return status === "queued" || status === "running";
}

function isDuplicateKeyError(error) {
  return Boolean(error && (error.code === 11000 || error.name === "MongoServerError" && error.code === 11000));
}

/**
 * In-memory durable-semantics repository mirroring the atomic constraints of
 * the MongoDB RouterCommand collection (unique commandId, partial unique
 * active source key, router-bound claim/complete/reconcile transitions).
 */
export function createMemoryDurableCommandRepository({ now = () => new Date() } = {}) {
  const commands = new Map(); // commandId -> doc

  function findActiveConflict(doc) {
    const key = buildActiveSourceKey(doc);
    if (!key || !isActiveStatus(doc.status)) return null;
    for (const existing of commands.values()) {
      if (isActiveStatus(existing.status) && buildActiveSourceKey(existing) === key) {
        return existing;
      }
    }
    return null;
  }

  return {
    async createIntent(input) {
      const timestamp = toDate(now());
      const existingById = commands.get(input.commandId);
      if (existingById) {
        return { created: false, conflict: "command_id", record: deepClone(existingById) };
      }

      const activeConflict = findActiveConflict({
        ...input,
        status: input.status ?? "queued",
      });
      if (activeConflict) {
        return { created: false, conflict: "active_source", record: deepClone(activeConflict) };
      }

      const doc = {
        commandId: input.commandId,
        siteId: input.siteId,
        operation: input.operation,
        encryptedPayload: deepClone(input.encryptedPayload),
        status: input.status ?? "queued",
        transport: input.transport ?? "vps-proxy",
        routerId: normalizeId(input.routerId),
        routerIdentity: input.routerIdentity ?? null,
        gatewayId: input.gatewayId ?? null,
        tunnelAddress: input.tunnelAddress ?? null,
        sourceType: input.sourceType ?? null,
        sourceId: input.sourceId ?? null,
        attempts: 0,
        errorCode: null,
        uncertain: false,
        retryOfCommandId: input.retryOfCommandId ?? null,
        reconciledAt: null,
        reconciliationStatus: null,
        reconciledByOperationId: null,
        operationMeta: input.operationMeta ? scrubOperationData(input.operationMeta) : null,
        result: null,
        error: null,
        claimedAt: null,
        leaseExpiresAt: null,
        completedAt: null,
        expiresAt: toDate(input.expiresAt),
        purgeAt: toDate(input.purgeAt),
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      commands.set(doc.commandId, doc);
      return { created: true, conflict: null, record: deepClone(doc) };
    },

    async get(commandId) {
      const doc = commands.get(commandId);
      return doc ? deepClone(doc) : null;
    },

    async claim(
      commandId,
      {
        routerId = null,
        siteId = null,
        nowDate = null,
        leaseDurationMs = DEFAULT_LEASE_DURATION_MS,
      } = {},
    ) {
      const doc = commands.get(commandId);
      if (!doc) return null;
      if (siteId !== null && doc.siteId !== siteId) return null;
      if (routerId !== null && normalizeId(doc.routerId) !== normalizeId(routerId)) return null;
      if (doc.status !== "queued") return null;

      const currentTime = nowDate ? toDate(nowDate) : toDate(now());
      if (doc.expiresAt && doc.expiresAt.getTime() <= currentTime.getTime()) {
        doc.status = "expired";
        doc.uncertain = false;
        doc.errorCode = "command_expired";
        doc.error = "Router command expired before execution.";
        doc.reconciliationStatus = "not_needed";
        doc.leaseExpiresAt = null;
        doc.completedAt = currentTime;
        doc.updatedAt = currentTime;
        return null;
      }

      const safeLeaseMs = Number.isFinite(leaseDurationMs) && leaseDurationMs > 0
        ? leaseDurationMs
        : DEFAULT_LEASE_DURATION_MS;
      doc.status = "running";
      doc.attempts += 1;
      doc.claimedAt = currentTime;
      doc.leaseExpiresAt = new Date(currentTime.getTime() + safeLeaseMs);
      doc.updatedAt = currentTime;
      return deepClone(doc);
    },

    async complete(
      commandId,
      {
        routerId = null,
        routerIdentity = null,
        gatewayId = null,
        siteId = null,
        status,
        result = null,
        error = null,
        errorCode = null,
        uncertain = false,
        reconciliationStatus = null,
        nowDate = null,
      },
    ) {
      const doc = commands.get(commandId);
      if (!doc) return { ok: false, reason: "not_found" };
      if (siteId !== null && doc.siteId !== siteId) {
        return { ok: false, reason: "site_mismatch" };
      }
      if (routerId !== null && normalizeId(doc.routerId) !== normalizeId(routerId)) {
        return { ok: false, reason: "router_mismatch" };
      }
      if (
        routerIdentity !== null &&
        doc.routerIdentity !== null &&
        doc.routerIdentity !== routerIdentity
      ) {
        return { ok: false, reason: "router_identity_mismatch" };
      }
      if (
        gatewayId !== null &&
        doc.gatewayId !== null &&
        doc.gatewayId !== gatewayId
      ) {
        return { ok: false, reason: "gateway_mismatch" };
      }
      if (doc.status !== "running") {
        return { ok: false, reason: "invalid_state", currentStatus: doc.status };
      }

      const currentTime = nowDate ? toDate(nowDate) : toDate(now());
      doc.status = status;
      doc.result = result !== null ? scrubOperationData(result) : null;
      doc.error = error ? String(error).slice(0, 300) : null;
      doc.errorCode = errorCode ?? null;
      doc.uncertain = Boolean(uncertain);
      doc.reconciliationStatus = reconciliationStatus ?? null;
      doc.leaseExpiresAt = null;
      doc.completedAt = currentTime;
      doc.updatedAt = currentTime;
      return { ok: true, record: deepClone(doc) };
    },

    async expire(
      commandId,
      {
        routerId = null,
        siteId = null,
        error = "Router command expired before execution.",
        errorCode = "command_expired",
        nowDate = null,
      } = {},
    ) {
      const doc = commands.get(commandId);
      if (!doc) return { ok: false, reason: "not_found" };
      if (siteId !== null && doc.siteId !== siteId) {
        return { ok: false, reason: "site_mismatch" };
      }
      if (routerId !== null && normalizeId(doc.routerId) !== normalizeId(routerId)) {
        return { ok: false, reason: "router_mismatch" };
      }
      if (doc.status !== "queued") {
        return { ok: false, reason: "invalid_state", currentStatus: doc.status };
      }

      const currentTime = nowDate ? toDate(nowDate) : toDate(now());
      doc.status = "expired";
      doc.uncertain = false;
      doc.errorCode = errorCode ?? "command_expired";
      doc.error = error ? String(error).slice(0, 300) : "Router command expired before execution.";
      doc.reconciliationStatus = "not_needed";
      doc.leaseExpiresAt = null;
      doc.completedAt = currentTime;
      doc.updatedAt = currentTime;
      return { ok: true, record: deepClone(doc) };
    },

    async recordReconciliation(
      commandId,
      {
        routerId = null,
        siteId = null,
        status,
        uncertain,
        reconciliationStatus,
        reconciledByOperationId = null,
        result = undefined,
        error = undefined,
        errorCode = undefined,
        nowDate = null,
      },
    ) {
      const doc = commands.get(commandId);
      if (!doc) return { ok: false, reason: "not_found" };
      if (siteId !== null && doc.siteId !== siteId) {
        return { ok: false, reason: "site_mismatch" };
      }
      if (routerId !== null && normalizeId(doc.routerId) !== normalizeId(routerId)) {
        return { ok: false, reason: "router_mismatch" };
      }
      if (doc.status !== "uncertain") {
        return { ok: false, reason: "invalid_state", currentStatus: doc.status };
      }

      const currentTime = nowDate ? toDate(nowDate) : toDate(now());
      doc.status = status;
      doc.uncertain = Boolean(uncertain);
      doc.reconciliationStatus = reconciliationStatus;
      doc.reconciledAt = currentTime;
      doc.reconciledByOperationId = reconciledByOperationId ?? null;
      if (result !== undefined) {
        doc.result = result !== null ? scrubOperationData(result) : null;
      }
      if (error !== undefined) {
        doc.error = error ? String(error).slice(0, 300) : null;
      }
      if (errorCode !== undefined) {
        doc.errorCode = errorCode ?? null;
      }
      doc.updatedAt = currentTime;
      return { ok: true, record: deepClone(doc) };
    },

    async findBySource({ routerId = null, sourceType = null, sourceId = null, operation = null } = {}) {
      const normalizedRouterId = normalizeId(routerId);
      const matches = [];
      for (const doc of commands.values()) {
        if (normalizedRouterId && normalizeId(doc.routerId) !== normalizedRouterId) continue;
        if (sourceType && doc.sourceType !== sourceType) continue;
        if (sourceId && doc.sourceId !== sourceId) continue;
        if (operation && doc.operation !== operation) continue;
        matches.push(deepClone(doc));
      }
      matches.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      return matches;
    },

    async list({ routerId = null, status = null, sourceType = null, sourceId = null, limit = 100 } = {}) {
      const normalizedRouterId = normalizeId(routerId);
      const items = [];
      for (const doc of commands.values()) {
        if (normalizedRouterId && normalizeId(doc.routerId) !== normalizedRouterId) continue;
        if (status && doc.status !== status) continue;
        if (sourceType && doc.sourceType !== sourceType) continue;
        if (sourceId && doc.sourceId !== sourceId) continue;
        items.push(deepClone(doc));
      }
      items.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      return items.slice(0, Math.max(1, Math.min(limit, 500)));
    },

    async sweepExpiredLeases({ routerId = null, siteId = null, nowDate = null, limit = 100 } = {}) {
      const currentTime = nowDate ? toDate(nowDate) : toDate(now());
      const normalizedRouterId = normalizeId(routerId);
      const maxItems = Math.max(1, Math.min(limit, 500));
      const sweptCommandIds = [];
      const expiredCommandIds = [];

      for (const doc of commands.values()) {
        if (siteId !== null && doc.siteId !== siteId) continue;
        if (normalizedRouterId && normalizeId(doc.routerId) !== normalizedRouterId) continue;

        if (
          doc.status === "running" &&
          sweptCommandIds.length < maxItems &&
          doc.leaseExpiresAt &&
          doc.leaseExpiresAt.getTime() <= currentTime.getTime()
        ) {
          doc.status = "uncertain";
          doc.uncertain = true;
          doc.errorCode = "lease_expired";
          doc.error = "Command execution lease expired before completion; reconciliation required.";
          doc.reconciliationStatus = "pending";
          doc.leaseExpiresAt = null;
          doc.completedAt = currentTime;
          doc.updatedAt = currentTime;
          sweptCommandIds.push(doc.commandId);
        } else if (
          doc.status === "queued" &&
          expiredCommandIds.length < maxItems &&
          doc.expiresAt &&
          doc.expiresAt.getTime() <= currentTime.getTime()
        ) {
          doc.status = "expired";
          doc.uncertain = false;
          doc.errorCode = "command_expired";
          doc.error = "Router command expired before execution.";
          doc.reconciliationStatus = "not_needed";
          doc.leaseExpiresAt = null;
          doc.completedAt = currentTime;
          doc.updatedAt = currentTime;
          expiredCommandIds.push(doc.commandId);
        }
      }

      return {
        swept: sweptCommandIds.length,
        commandIds: sweptCommandIds,
        expired: expiredCommandIds.length,
        expiredCommandIds,
      };
    },

    async claimForGateway({
      gatewayId,
      nowDate = null,
      leaseDurationMs = DEFAULT_LEASE_DURATION_MS,
      limit = 5,
    } = {}) {
      const currentTime = nowDate ? toDate(nowDate) : toDate(now());
      const safeLeaseMs = Number.isFinite(leaseDurationMs) && leaseDurationMs > 0
        ? leaseDurationMs
        : DEFAULT_LEASE_DURATION_MS;
      const maxItems = Math.max(1, Math.min(limit, 25));
      const queued = [];
      for (const doc of commands.values()) {
        if (doc.status !== "queued") continue;
        if (doc.transport !== "vps-proxy") continue;
        if (gatewayId && doc.gatewayId !== gatewayId) continue;
        if (doc.expiresAt && doc.expiresAt.getTime() <= currentTime.getTime()) {
          doc.status = "expired";
          doc.uncertain = false;
          doc.errorCode = "command_expired";
          doc.error = "Router command expired before execution.";
          doc.reconciliationStatus = "not_needed";
          doc.leaseExpiresAt = null;
          doc.completedAt = currentTime;
          doc.updatedAt = currentTime;
          continue;
        }
        queued.push(doc);
      }
      queued.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      const claimed = [];
      for (const doc of queued.slice(0, maxItems)) {
        doc.status = "running";
        doc.attempts += 1;
        doc.claimedAt = currentTime;
        doc.leaseExpiresAt = new Date(currentTime.getTime() + safeLeaseMs);
        doc.updatedAt = currentTime;
        claimed.push(deepClone(doc));
      }
      return claimed;
    },
  };
}

/**
 * MongoDB-backed durable repository using the existing RouterCommand Mongoose model.
 * Kept separate from tests so unit/acceptance tests run without a live database.
 */
export function createMongoDurableCommandRepository({
  commandModel,
  now = () => new Date(),
} = {}) {
  if (!commandModel) {
    throw new Error("createMongoDurableCommandRepository requires a Mongoose RouterCommand model.");
  }

  return {
    async createIntent(input) {
      try {
        const created = await commandModel.create({
          commandId: input.commandId,
          siteId: input.siteId,
          operation: input.operation,
          encryptedPayload: input.encryptedPayload,
          status: input.status ?? "queued",
          transport: input.transport ?? "vps-proxy",
          routerId: input.routerId ?? null,
          routerIdentity: input.routerIdentity ?? null,
          gatewayId: input.gatewayId ?? null,
          tunnelAddress: input.tunnelAddress ?? null,
          sourceType: input.sourceType ?? null,
          sourceId: input.sourceId ?? null,
          attempts: 0,
          errorCode: null,
          uncertain: false,
          retryOfCommandId: input.retryOfCommandId ?? null,
          reconciledAt: null,
          reconciliationStatus: null,
          reconciledByOperationId: null,
          operationMeta: input.operationMeta ? scrubOperationData(input.operationMeta) : null,
          result: null,
          error: null,
          claimedAt: null,
          leaseExpiresAt: null,
          completedAt: null,
          expiresAt: toDate(input.expiresAt),
          purgeAt: toDate(input.purgeAt),
        });
        return {
          created: true,
          conflict: null,
          record: created.toObject ? created.toObject() : created,
        };
      } catch (error) {
        if (!isDuplicateKeyError(error)) throw error;
        const existingById = await commandModel.findOne({ commandId: input.commandId }).lean();
        if (existingById) {
          return { created: false, conflict: "command_id", record: existingById };
        }
        const activeConflict = await commandModel
          .findOne({
            routerId: input.routerId,
            sourceType: input.sourceType,
            sourceId: input.sourceId,
            operation: input.operation,
            status: { $in: ["queued", "running"] },
          })
          .lean();
        return {
          created: false,
          conflict: "active_source",
          record: activeConflict ?? null,
        };
      }
    },

    async get(commandId) {
      return commandModel.findOne({ commandId }).lean();
    },

    async claim(
      commandId,
      {
        routerId = null,
        siteId = null,
        nowDate = null,
        leaseDurationMs = DEFAULT_LEASE_DURATION_MS,
      } = {},
    ) {
      const currentTime = nowDate ? toDate(nowDate) : toDate(now());
      const safeLeaseMs = Number.isFinite(leaseDurationMs) && leaseDurationMs > 0
        ? leaseDurationMs
        : DEFAULT_LEASE_DURATION_MS;
      const filter = {
        commandId,
        status: "queued",
        expiresAt: { $gt: currentTime },
        ...(siteId !== null ? { siteId } : {}),
        ...(routerId !== null ? { routerId } : {}),
      };
      const claimed = await commandModel
        .findOneAndUpdate(
          filter,
          {
            $set: {
              status: "running",
              claimedAt: currentTime,
              leaseExpiresAt: new Date(currentTime.getTime() + safeLeaseMs),
            },
            $inc: { attempts: 1 },
          },
          { returnDocument: "after" },
        )
        .lean();
      if (claimed) return claimed;

      await commandModel.updateOne(
        {
          commandId,
          status: "queued",
          expiresAt: { $lte: currentTime },
          ...(siteId !== null ? { siteId } : {}),
          ...(routerId !== null ? { routerId } : {}),
        },
        {
          $set: {
            status: "expired",
            uncertain: false,
            errorCode: "command_expired",
            error: "Router command expired before execution.",
            reconciliationStatus: "not_needed",
            leaseExpiresAt: null,
            completedAt: currentTime,
          },
        },
      );
      return null;
    },

    async complete(
      commandId,
      {
        routerId = null,
        routerIdentity = null,
        gatewayId = null,
        siteId = null,
        status,
        result = null,
        error = null,
        errorCode = null,
        uncertain = false,
        reconciliationStatus = null,
        nowDate = null,
      },
    ) {
      const currentTime = nowDate ? toDate(nowDate) : toDate(now());
      const filter = {
        commandId,
        status: "running",
        ...(siteId !== null ? { siteId } : {}),
        ...(routerId !== null ? { routerId } : {}),
        ...(routerIdentity !== null ? { routerIdentity } : {}),
        ...(gatewayId !== null ? { gatewayId } : {}),
      };
      const updated = await commandModel
        .findOneAndUpdate(
          filter,
          {
            $set: {
              status,
              result: result !== null ? scrubOperationData(result) : null,
              error: error ? String(error).slice(0, 300) : null,
              errorCode: errorCode ?? null,
              uncertain: Boolean(uncertain),
              reconciliationStatus: reconciliationStatus ?? null,
              leaseExpiresAt: null,
              completedAt: currentTime,
            },
          },
          { returnDocument: "after" },
        )
        .lean();
      if (updated) return { ok: true, record: updated };

      const existing = await commandModel.findOne({ commandId }).lean();
      if (!existing) return { ok: false, reason: "not_found" };
      if (siteId !== null && existing.siteId !== siteId) return { ok: false, reason: "site_mismatch" };
      if (routerId !== null && normalizeId(existing.routerId) !== normalizeId(routerId)) {
        return { ok: false, reason: "router_mismatch" };
      }
      if (routerIdentity !== null && existing.routerIdentity !== null && existing.routerIdentity !== routerIdentity) {
        return { ok: false, reason: "router_identity_mismatch" };
      }
      if (gatewayId !== null && existing.gatewayId !== null && existing.gatewayId !== gatewayId) {
        return { ok: false, reason: "gateway_mismatch" };
      }
      return { ok: false, reason: "invalid_state", currentStatus: existing.status };
    },

    async expire(
      commandId,
      {
        routerId = null,
        siteId = null,
        error = "Router command expired before execution.",
        errorCode = "command_expired",
        nowDate = null,
      } = {},
    ) {
      const currentTime = nowDate ? toDate(nowDate) : toDate(now());
      const filter = {
        commandId,
        status: "queued",
        ...(siteId !== null ? { siteId } : {}),
        ...(routerId !== null ? { routerId } : {}),
      };
      const updated = await commandModel
        .findOneAndUpdate(
          filter,
          {
            $set: {
              status: "expired",
              uncertain: false,
              error: error ? String(error).slice(0, 300) : "Router command expired before execution.",
              errorCode: errorCode ?? "command_expired",
              reconciliationStatus: "not_needed",
              leaseExpiresAt: null,
              completedAt: currentTime,
            },
          },
          { returnDocument: "after" },
        )
        .lean();
      if (updated) return { ok: true, record: updated };

      const existing = await commandModel.findOne({ commandId }).lean();
      if (!existing) return { ok: false, reason: "not_found" };
      if (siteId !== null && existing.siteId !== siteId) return { ok: false, reason: "site_mismatch" };
      if (routerId !== null && normalizeId(existing.routerId) !== normalizeId(routerId)) {
        return { ok: false, reason: "router_mismatch" };
      }
      return { ok: false, reason: "invalid_state", currentStatus: existing.status };
    },

    async recordReconciliation(
      commandId,
      {
        routerId = null,
        siteId = null,
        status,
        uncertain,
        reconciliationStatus,
        reconciledByOperationId = null,
        result = undefined,
        error = undefined,
        errorCode = undefined,
        nowDate = null,
      },
    ) {
      const currentTime = nowDate ? toDate(nowDate) : toDate(now());
      const $set = {
        status,
        uncertain: Boolean(uncertain),
        reconciliationStatus,
        reconciledAt: currentTime,
        reconciledByOperationId: reconciledByOperationId ?? null,
      };
      if (result !== undefined) {
        $set.result = result !== null ? scrubOperationData(result) : null;
      }
      if (error !== undefined) {
        $set.error = error ? String(error).slice(0, 300) : null;
      }
      if (errorCode !== undefined) {
        $set.errorCode = errorCode ?? null;
      }
      const updated = await commandModel
        .findOneAndUpdate(
          {
            commandId,
            status: "uncertain",
            ...(siteId !== null ? { siteId } : {}),
            ...(routerId !== null ? { routerId } : {}),
          },
          { $set },
          { returnDocument: "after" },
        )
        .lean();
      if (updated) return { ok: true, record: updated };

      const existing = await commandModel.findOne({ commandId }).lean();
      if (!existing) return { ok: false, reason: "not_found" };
      if (siteId !== null && existing.siteId !== siteId) return { ok: false, reason: "site_mismatch" };
      if (routerId !== null && normalizeId(existing.routerId) !== normalizeId(routerId)) {
        return { ok: false, reason: "router_mismatch" };
      }
      return { ok: false, reason: "invalid_state", currentStatus: existing.status };
    },

    async findBySource({ routerId = null, sourceType = null, sourceId = null, operation = null } = {}) {
      const filter = {
        ...(routerId !== null ? { routerId } : {}),
        ...(sourceType !== null ? { sourceType } : {}),
        ...(sourceId !== null ? { sourceId } : {}),
        ...(operation !== null ? { operation } : {}),
      };
      return commandModel.find(filter).sort({ createdAt: 1 }).lean();
    },

    async list({ routerId = null, status = null, sourceType = null, sourceId = null, limit = 100 } = {}) {
      const filter = {
        ...(routerId !== null ? { routerId } : {}),
        ...(status !== null ? { status } : {}),
        ...(sourceType !== null ? { sourceType } : {}),
        ...(sourceId !== null ? { sourceId } : {}),
      };
      return commandModel
        .find(filter)
        .sort({ createdAt: -1 })
        .limit(Math.max(1, Math.min(limit, 500)))
        .lean();
    },

    async sweepExpiredLeases({ routerId = null, siteId = null, nowDate = null, limit = 100 } = {}) {
      const currentTime = nowDate ? toDate(nowDate) : toDate(now());
      const maxItems = Math.max(1, Math.min(limit, 500));
      const scopeFilter = {
        ...(siteId !== null ? { siteId } : {}),
        ...(routerId !== null ? { routerId } : {}),
      };
      const baseFilter = {
        status: "running",
        leaseExpiresAt: { $ne: null, $lte: currentTime },
        ...scopeFilter,
      };
      const sweptCommandIds = [];

      for (let i = 0; i < maxItems; i += 1) {
        const swept = await commandModel
          .findOneAndUpdate(
            baseFilter,
            {
              $set: {
                status: "uncertain",
                uncertain: true,
                errorCode: "lease_expired",
                error: "Command execution lease expired before completion; reconciliation required.",
                reconciliationStatus: "pending",
                leaseExpiresAt: null,
                completedAt: currentTime,
              },
            },
            { returnDocument: "after", sort: { leaseExpiresAt: 1 } },
          )
          .lean();
        if (!swept) break;
        sweptCommandIds.push(swept.commandId);
      }

      const expiredFilter = {
        status: "queued",
        expiresAt: { $ne: null, $lte: currentTime },
        ...scopeFilter,
      };
      const expiredCommandIds = [];

      for (let i = 0; i < maxItems; i += 1) {
        const expired = await commandModel
          .findOneAndUpdate(
            expiredFilter,
            {
              $set: {
                status: "expired",
                uncertain: false,
                errorCode: "command_expired",
                error: "Router command expired before execution.",
                reconciliationStatus: "not_needed",
                leaseExpiresAt: null,
                completedAt: currentTime,
              },
            },
            { returnDocument: "after", sort: { expiresAt: 1 } },
          )
          .lean();
        if (!expired) break;
        expiredCommandIds.push(expired.commandId);
      }

      return {
        swept: sweptCommandIds.length,
        commandIds: sweptCommandIds,
        expired: expiredCommandIds.length,
        expiredCommandIds,
      };
    },

    async claimForGateway({
      gatewayId,
      nowDate = null,
      leaseDurationMs = DEFAULT_LEASE_DURATION_MS,
      limit = 5,
    } = {}) {
      const currentTime = nowDate ? toDate(nowDate) : toDate(now());
      const safeLeaseMs = Number.isFinite(leaseDurationMs) && leaseDurationMs > 0
        ? leaseDurationMs
        : DEFAULT_LEASE_DURATION_MS;
      const maxItems = Math.max(1, Math.min(limit, 25));

      const staleQueuedFilter = {
        transport: "vps-proxy",
        status: "queued",
        expiresAt: { $ne: null, $lte: currentTime },
        ...(gatewayId ? { gatewayId } : {}),
      };
      if (typeof commandModel.updateMany === "function") {
        await commandModel.updateMany(staleQueuedFilter, {
          $set: {
            status: "expired",
            uncertain: false,
            errorCode: "command_expired",
            error: "Router command expired before execution.",
            reconciliationStatus: "not_needed",
            leaseExpiresAt: null,
            completedAt: currentTime,
          },
        });
      } else {
        for (let i = 0; i < 25; i += 1) {
          const expired = await commandModel
            .findOneAndUpdate(
              staleQueuedFilter,
              {
                $set: {
                  status: "expired",
                  uncertain: false,
                  errorCode: "command_expired",
                  error: "Router command expired before execution.",
                  reconciliationStatus: "not_needed",
                  leaseExpiresAt: null,
                  completedAt: currentTime,
                },
              },
              { returnDocument: "after" },
            )
            .lean();
          if (!expired) break;
        }
      }

      const claimed = [];
      for (let i = 0; i < maxItems; i += 1) {
        const doc = await commandModel
          .findOneAndUpdate(
            {
              gatewayId,
              transport: "vps-proxy",
              status: "queued",
              expiresAt: { $gt: currentTime },
            },
            {
              $set: {
                status: "running",
                claimedAt: currentTime,
                leaseExpiresAt: new Date(currentTime.getTime() + safeLeaseMs),
              },
              $inc: { attempts: 1 },
            },
            { sort: { createdAt: 1 }, returnDocument: "after" },
          )
          .lean();
        if (!doc) break;
        claimed.push(doc);
      }
      return claimed;
    },
  };
}

/**
 * Coordinates durable operation tracking across the isolated C2/C5 proxy:
 * create intent -> atomic claim -> execute -> persist outcome -> reconcile -> controlled retry.
 */
export async function checkTerminalHotspotAccountGuard({
  hotspotAccountRepository,
  operation,
  sourceType,
  sourceId,
}) {
  if (!hotspotAccountRepository) return null;
  if (operation !== "createHotspotUser" && operation !== "activateHotspotUser") return null;
  if (sourceType !== "hotspot-account" && sourceType !== "transaction") return null;
  if (!sourceId) return null;

  let account = null;
  if (sourceType === "hotspot-account" && typeof hotspotAccountRepository.findById === "function") {
    account = await hotspotAccountRepository.findById(sourceId);
  } else if (sourceType === "transaction" && typeof hotspotAccountRepository.findByTransactionId === "function") {
    account = await hotspotAccountRepository.findByTransactionId(sourceId);
  } else if (sourceType === "transaction" && typeof hotspotAccountRepository.findForTransaction === "function") {
    account = await hotspotAccountRepository.findForTransaction({ transactionId: sourceId });
  }

  if (account && TERMINAL_ACCOUNT_STATUSES.has(account.accessStatus)) {
    return {
      ok: false,
      duplicate: false,
      operationId: null,
      routerId: normalizeId(account.routerId),
      operation,
      status: "rejected",
      errorCode: "account_terminal_state",
      error: `Refusing to run '${operation}' for ${account.accessStatus} hotspot account.`,
      message: `Refusing to run '${operation}' for ${account.accessStatus} hotspot account.`,
      uncertain: false,
      reconciliationStatus: null,
      httpStatus: 409,
      data: null,
      summary: null,
    };
  }
  return null;
}

export function createDurableOperationCoordinator({
  repository,
  proxy,
  hotspotAccountRepository = null,
  transactionRepository = null,
  payloadSecret,
  siteId = "vps-proxy",
  gatewayId = null,
  transport = "vps-proxy",
  commandTtlMs = DEFAULT_COMMAND_TTL_MS,
  leaseDurationMs = DEFAULT_LEASE_DURATION_MS,
  purgeRetentionMs = DEFAULT_PURGE_RETENTION_MS,
  now = () => new Date(),
  generateCommandId = () => `op-${randomUUID()}`,
  allowInProduction = false,
} = {}) {
  if (process.env.NODE_ENV === "production" && !allowInProduction) {
    throw new Error("The isolated C5 durable operation coordinator is disabled in production.");
  }
  if (!repository || typeof repository.createIntent !== "function" || typeof repository.claim !== "function") {
    throw new Error("createDurableOperationCoordinator requires a valid command repository.");
  }
  if (!proxy || typeof proxy.handleRequest !== "function") {
    throw new Error("createDurableOperationCoordinator requires a gateway management proxy instance.");
  }
  if (typeof payloadSecret !== "string" || payloadSecret.length < 32) {
    throw new Error("createDurableOperationCoordinator requires a dedicated payloadSecret of at least 32 characters.");
  }

  function buildMeta(payload, { sourceType, sourceId, retryOfCommandId }) {
    const safePayload = scrubOperationData(payload);
    return {
      idempotent: null,
      sourceType: sourceType ?? null,
      sourceId: sourceId ?? null,
      retryOfCommandId: retryOfCommandId ?? null,
      payloadSummary: safePayload,
    };
  }

  function formatExistingResponse(record, { duplicate = true, httpStatus = null, message = null } = {}) {
    const summary = sanitizeOperationSummary(record);
    const succeeded = record.status === "succeeded";
    const resolvedStatus =
      httpStatus ??
      (succeeded ? 200 : record.status === "uncertain" || record.status === "queued" || record.status === "running" ? 409 : 502);
    return {
      ok: succeeded,
      duplicate,
      operationId: record.commandId,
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
      uncertain: Boolean(record.uncertain),
      reconciliationStatus: record.reconciliationStatus ?? null,
      httpStatus: resolvedStatus,
      data: summary?.result ?? null,
      summary,
    };
  }

  const checkTerminalAccountGuard = (input) =>
    checkTerminalHotspotAccountGuard({ hotspotAccountRepository, ...input });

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
    const boundRouterId = normalizeId(routerId ?? proxy.getBoundRouterId?.());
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
    if (!isValidCommandId(resolvedCommandId)) {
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
        error: scrubOperationError(error?.message, collectSecretValues(payload)),
        httpStatus: 400,
      };
    }

    const guardFailure = await checkTerminalAccountGuard({ operation, sourceType, sourceId });
    if (guardFailure) {
      return { ...guardFailure, created: false, operationId: resolvedCommandId, routerId: boundRouterId };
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
        ...formatExistingResponse(existing, { duplicate: true }),
        created: false,
      };
    }

    const currentTime = toDate(now());
    const expiresAt = new Date(currentTime.getTime() + commandTtlMs);
    const purgeAt = new Date(currentTime.getTime() + purgeRetentionMs);
    const meta = buildMeta(payload, { sourceType, sourceId, retryOfCommandId });
    meta.idempotent = isOperationIdempotent(operation);

    const encryptedPayload = encryptOperationPayload(payload, payloadSecret, {
      siteId,
      routerId: boundRouterId,
      commandId: resolvedCommandId,
      operation,
    });

    const createResult = await repository.createIntent({
      commandId: resolvedCommandId,
      siteId,
      operation,
      encryptedPayload,
      status: "queued",
      transport,
      routerId: boundRouterId,
      routerIdentity: routerIdentity ?? proxy.getBoundRouterIdentity?.() ?? null,
      gatewayId: reqGatewayId ?? proxy.getBoundGatewayId?.() ?? null,
      tunnelAddress: tunnelAddress ?? proxy.getBoundTunnelAddress?.() ?? null,
      sourceType,
      sourceId,
      retryOfCommandId,
      operationMeta: meta,
      expiresAt,
      purgeAt,
    });

    if (!createResult.created) {
      if (createResult.conflict === "command_id" && createResult.record) {
        return {
          ...formatExistingResponse(createResult.record, { duplicate: true }),
          created: false,
        };
      }
      const conflictRecord = createResult.record;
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
        message: `An active '${operation}' command is already in progress for this router and source.`,
        uncertain: false,
        reconciliationStatus: null,
        httpStatus: 409,
        data: null,
        summary: sanitizeOperationSummary(conflictRecord),
      };
    }

    if (sourceType === "transaction" && sourceId && transactionRepository?.setLastCommandId) {
      await transactionRepository.setLastCommandId(sourceId, resolvedCommandId);
    }

    return {
      ok: true,
      created: true,
      duplicate: false,
      operationId: resolvedCommandId,
      routerId: boundRouterId,
      operation,
      status: "queued",
      summary: sanitizeOperationSummary(createResult.record),
    };
  }

  async function executePending(commandId, { routerId = null, timeoutMs = null } = {}) {
    const existing = await repository.get(commandId);
    if (!existing) {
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

    const expectedRouterId = normalizeId(routerId ?? existing.routerId);
    if (normalizeId(existing.routerId) !== expectedRouterId) {
      return {
        ok: false,
        duplicate: false,
        operationId: commandId,
        routerId: expectedRouterId,
        operation: existing.operation,
        status: "rejected",
        errorCode: "router_mismatch",
        error: "Requested routerId does not match the persisted command.",
        httpStatus: 403,
      };
    }

    if (existing.status !== "queued") {
      return formatExistingResponse(existing, { duplicate: true });
    }

    const guardFailure = await checkTerminalAccountGuard({
      operation: existing.operation,
      sourceType: existing.sourceType,
      sourceId: existing.sourceId,
    });
    if (guardFailure) {
      const claimedForCancel = await repository.claim(commandId, {
        routerId: expectedRouterId,
        siteId,
        nowDate: now(),
      });
      if (claimedForCancel) {
        await repository.complete(commandId, {
          routerId: expectedRouterId,
          routerIdentity: claimedForCancel.routerIdentity,
          gatewayId: claimedForCancel.gatewayId,
          siteId,
          status: "failed",
          error: guardFailure.error,
          errorCode: guardFailure.errorCode,
          uncertain: false,
          reconciliationStatus: "not_needed",
          nowDate: now(),
        });
      }
      return { ...guardFailure, operationId: commandId, routerId: expectedRouterId };
    }

    const claimed = await repository.claim(commandId, {
      routerId: expectedRouterId,
      siteId,
      nowDate: now(),
      leaseDurationMs,
    });
    if (!claimed) {
      const current = await repository.get(commandId);
      if (current) {
        return formatExistingResponse(current, {
          duplicate: current.status !== "expired",
          httpStatus: current.status === "expired" ? 410 : 409,
        });
      }
      return {
        ok: false,
        duplicate: true,
        operationId: commandId,
        status: "duplicate",
        errorCode: "operation_in_progress",
        httpStatus: 409,
      };
    }

    let payload;
    try {
      payload = decryptOperationPayload(claimed.encryptedPayload, payloadSecret, {
        siteId,
        routerId: expectedRouterId,
        commandId,
        operation: claimed.operation,
      });
    } catch {
      const completed = await repository.complete(commandId, {
        routerId: expectedRouterId,
        routerIdentity: claimed.routerIdentity,
        gatewayId: claimed.gatewayId,
        siteId,
        status: "failed",
        error: "Stored operation payload could not be decrypted.",
        errorCode: "payload_decryption_failed",
        uncertain: false,
        reconciliationStatus: "not_needed",
        nowDate: now(),
      });
      return formatExistingResponse(completed.record ?? claimed, {
        duplicate: false,
        httpStatus: 500,
      });
    }

    const secretValues = collectSecretValues(payload);
    let proxyResponse;
    try {
      proxyResponse = await proxy.handleRequest({
        operationId: commandId,
        routerId: expectedRouterId,
        ...(claimed.routerIdentity !== null ? { routerIdentity: claimed.routerIdentity } : {}),
        ...(claimed.tunnelAddress !== null ? { tunnelAddress: claimed.tunnelAddress } : {}),
        ...(claimed.gatewayId !== null ? { gatewayId: claimed.gatewayId } : {}),
        operation: claimed.operation,
        payload,
        ...(timeoutMs !== null ? { timeoutMs } : {}),
        retry: {
          isRetry: Boolean(claimed.retryOfCommandId),
          previousOperationId: claimed.retryOfCommandId ?? null,
          // Coordinator already enforced reconciliation before creating this retry command.
          allowUnsafeRetry: Boolean(claimed.retryOfCommandId),
        },
      });
    } catch (error) {
      const safeError = scrubOperationError(error?.message, secretValues);
      const completed = await repository.complete(commandId, {
        routerId: expectedRouterId,
        routerIdentity: claimed.routerIdentity,
        gatewayId: claimed.gatewayId,
        siteId,
        status: "uncertain",
        error: safeError,
        errorCode: "proxy_exception",
        uncertain: true,
        reconciliationStatus: "pending",
        nowDate: now(),
      });
      return formatExistingResponse(completed.record ?? claimed, {
        duplicate: false,
        httpStatus: 502,
      });
    }

    if (!isRecord(proxyResponse) || normalizeId(proxyResponse.routerId) !== expectedRouterId) {
      const completed = await repository.complete(commandId, {
        routerId: expectedRouterId,
        routerIdentity: claimed.routerIdentity,
        gatewayId: claimed.gatewayId,
        siteId,
        status: "uncertain",
        error: "Proxy response routerId did not match the command's bound router.",
        errorCode: "router_mismatch",
        uncertain: true,
        reconciliationStatus: "pending",
        nowDate: now(),
      });
      return formatExistingResponse(completed.record ?? claimed, {
        duplicate: false,
        httpStatus: 403,
      });
    }

    if (proxyResponse.ok) {
      const safeResult = proxyResponse.data !== undefined && proxyResponse.data !== null
        ? scrubOperationData(proxyResponse.data)
        : null;
      const completed = await repository.complete(commandId, {
        routerId: expectedRouterId,
        routerIdentity: claimed.routerIdentity,
        gatewayId: claimed.gatewayId,
        siteId,
        status: "succeeded",
        result: safeResult,
        error: null,
        errorCode: null,
        uncertain: false,
        reconciliationStatus: "not_needed",
        nowDate: now(),
      });
      if (!completed.ok) {
        return {
          ok: false,
          duplicate: false,
          operationId: commandId,
          routerId: expectedRouterId,
          operation: claimed.operation,
          status: "rejected",
          errorCode: completed.reason,
          error: `Unable to persist completion: ${completed.reason}.`,
          httpStatus: 409,
        };
      }
      return formatExistingResponse(completed.record, {
        duplicate: false,
        httpStatus: 200,
      });
    }

    const isUncertain =
      Boolean(proxyResponse.uncertain) ||
      proxyResponse.status === "timed_out" ||
      proxyResponse.errorCode === "timeout" ||
      proxyResponse.errorCode === "invalid_response";
    const finalStatus = isUncertain ? "uncertain" : "failed";
    const safeError = scrubOperationError(
      proxyResponse.message ?? proxyResponse.error ?? "Management proxy operation failed.",
      secretValues,
    );
    const completed = await repository.complete(commandId, {
      routerId: expectedRouterId,
      routerIdentity: claimed.routerIdentity,
      gatewayId: claimed.gatewayId,
      siteId,
      status: finalStatus,
      result: null,
      error: safeError,
      errorCode: proxyResponse.errorCode ?? (isUncertain ? "timeout" : "execution_failed"),
      uncertain: isUncertain,
      reconciliationStatus: isUncertain ? "pending" : "not_needed",
      nowDate: now(),
    });
    if (!completed.ok) {
      return {
        ok: false,
        duplicate: false,
        operationId: commandId,
        routerId: expectedRouterId,
        operation: claimed.operation,
        status: "rejected",
        errorCode: completed.reason,
        error: `Unable to persist failure: ${completed.reason}.`,
        httpStatus: 409,
      };
    }
    return formatExistingResponse(completed.record, {
      duplicate: false,
      httpStatus: proxyResponse.httpStatus ?? (isUncertain ? 504 : 502),
    });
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
      resolvedPayload = decryptOperationPayload(original.encryptedPayload, payloadSecret, {
        siteId,
        routerId: normalizeId(original.routerId),
        commandId: original.commandId,
        operation: original.operation,
      });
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
 * Stoppable periodic worker that sweeps expired running command leases into
 * the uncertain state so crashed mid-flight operations require reconciliation.
 */
export function createLeaseRecoveryWorker({
  coordinator,
  intervalMs = 15_000,
  logger = null,
} = {}) {
  if (!coordinator || typeof coordinator.sweepExpiredLeases !== "function") {
    throw new Error("createLeaseRecoveryWorker requires a durable operation coordinator.");
  }
  let timer = null;
  let running = false;

  async function runOnce() {
    if (running) return { swept: 0, commandIds: [] };
    running = true;
    try {
      const result = await coordinator.sweepExpiredLeases();
      if (result.swept > 0 && typeof logger?.warn === "function") {
        logger.warn({
          event: "durable_operations.leases_swept",
          swept: result.swept,
          commandIds: result.commandIds,
        });
      }
      return result;
    } catch (error) {
      if (typeof logger?.error === "function") {
        logger.error({
          event: "durable_operations.lease_sweep_failed",
          error: error instanceof Error ? error.name : "Error",
        });
      }
      return { swept: 0, commandIds: [] };
    } finally {
      running = false;
    }
  }

  return {
    runOnce,
    start() {
      if (timer) return;
      timer = setInterval(() => {
        void runOnce();
      }, intervalMs);
    },
    stop() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    },
  };
}
