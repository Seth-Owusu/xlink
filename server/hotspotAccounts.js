import mongoose from "mongoose";
import { HttpError } from "./errors.js";
import { HotspotAccount } from "./models/HotspotAccount.js";

const UPDATABLE_STATUSES = new Set(["pending", "failed"]);
const TERMINAL_STATUSES = new Set(["expired", "revoked"]);

export function createMongoHotspotAccountRepository(model = HotspotAccount) {
  return {
    async findForTransaction({ transactionId, routerId, usernameReference }) {
      if (transactionId) {
        const byTransaction = await model.findOne({ transactionId }).lean();
        if (byTransaction) return byTransaction;
      }
      if (routerId && usernameReference) {
        return model.findOne({ routerId, usernameReference }).lean();
      }
      return null;
    },
    async create(input) {
      const created = await model.create(input);
      return typeof created?.toObject === "function" ? created.toObject() : created;
    },
    async updateIfStatusIn(id, allowedStatuses, update) {
      return model
        .findOneAndUpdate(
          { _id: id, accessStatus: { $in: allowedStatuses } },
          { $set: update },
          { returnDocument: "after", runValidators: true },
        )
        .lean();
    },
    async backfillTransactionId(id, transactionId) {
      return model
        .findOneAndUpdate(
          { _id: id, $or: [{ transactionId: null }, { transactionId: { $exists: false } }] },
          { $set: { transactionId } },
          { returnDocument: "after", runValidators: true },
        )
        .lean();
    },
  };
}

export function extractHotspotAccountIdentity(transaction, credentials = null) {
  const transactionId = transaction?._id ?? transaction?.id ?? null;
  const routerId = transaction?.routerId?._id ?? transaction?.routerId ?? null;
  const packageId = transaction?.packageId?._id ?? transaction?.packageId ?? null;
  const customerId = transaction?.customerId?._id ?? transaction?.customerId ?? null;
  const usernameReference =
    typeof credentials?.username === "string" && credentials.username.trim()
      ? credentials.username.trim()
      : typeof transaction?.accessUsername === "string" && transaction.accessUsername.trim()
        ? transaction.accessUsername.trim()
        : null;
  const durationSeconds = transaction?.packageSnapshot?.durationSeconds;
  const dataLimitBytes = transaction?.packageSnapshot?.dataLimitBytes ?? null;

  return {
    transactionId,
    routerId,
    packageId,
    customerId,
    usernameReference,
    durationSeconds,
    dataLimitBytes,
  };
}

export function assertHotspotAccountIdentity(identity, { requireDuration = false } = {}) {
  if (!identity.transactionId || !mongoose.isValidObjectId(identity.transactionId)) {
    throw new HttpError(409, "The transaction is missing a valid identifier for hotspot account tracking.");
  }
  if (!identity.routerId || !mongoose.isValidObjectId(identity.routerId)) {
    throw new HttpError(409, "The transaction is missing its assigned router.");
  }
  if (!identity.packageId || !mongoose.isValidObjectId(identity.packageId)) {
    throw new HttpError(409, "The transaction is missing its assigned package.");
  }
  if (identity.customerId !== null && !mongoose.isValidObjectId(identity.customerId)) {
    throw new HttpError(409, "The transaction has an invalid customer identifier.");
  }
  if (!identity.usernameReference) {
    throw new HttpError(409, "The transaction is missing its hotspot username.");
  }
  if (
    requireDuration &&
    (typeof identity.durationSeconds !== "number" ||
      !Number.isFinite(identity.durationSeconds) ||
      identity.durationSeconds <= 0)
  ) {
    throw new HttpError(409, "The transaction is missing a valid package duration.");
  }
}

export function computeHotspotExpiry(activatedAt, durationSeconds) {
  const baseDate = activatedAt instanceof Date ? activatedAt : new Date(activatedAt);
  if (Number.isNaN(baseDate.getTime())) {
    throw new HttpError(409, "The hotspot activation timestamp is invalid.");
  }
  if (typeof durationSeconds !== "number" || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new HttpError(409, "The transaction is missing a valid package duration.");
  }
  return new Date(baseDate.getTime() + durationSeconds * 1000);
}

function assertTransactionMatch(existing, transactionId) {
  if (
    existing?.transactionId &&
    transactionId &&
    String(existing.transactionId) !== String(transactionId)
  ) {
    throw new HttpError(
      409,
      "A hotspot account for this router and username is already linked to another transaction.",
    );
  }
}

async function reconcileExistingAccount({
  existing,
  identity,
  status,
  activatedAt,
  hotspotAccountRepository,
}) {
  assertTransactionMatch(existing, identity.transactionId);

  const accountId = existing._id ?? existing.id;
  const needsTransactionBackfill = !existing.transactionId && Boolean(identity.transactionId);

  if (existing.accessStatus === "active") {
    const updated = needsTransactionBackfill
      ? (await hotspotAccountRepository.backfillTransactionId(accountId, identity.transactionId)) ?? existing
      : existing;
    return { account: updated, created: false, preserved: true };
  }

  if (TERMINAL_STATUSES.has(existing.accessStatus)) {
    const updated = needsTransactionBackfill
      ? (await hotspotAccountRepository.backfillTransactionId(accountId, identity.transactionId)) ?? existing
      : existing;
    return { account: updated, created: false, preserved: true };
  }

  if (!UPDATABLE_STATUSES.has(existing.accessStatus)) {
    return { account: existing, created: false, preserved: true };
  }

  if (status === "active") {
    const effectiveActivatedAt = existing.activatedAt ? new Date(existing.activatedAt) : activatedAt;
    const effectiveExpiresAt = existing.expiresAt
      ? new Date(existing.expiresAt)
      : computeHotspotExpiry(effectiveActivatedAt, identity.durationSeconds);

    const updated = await hotspotAccountRepository.updateIfStatusIn(
      accountId,
      ["pending", "failed"],
      {
        ...(needsTransactionBackfill ? { transactionId: identity.transactionId } : {}),
        customerId: identity.customerId,
        routerId: identity.routerId,
        packageId: identity.packageId,
        usernameReference: identity.usernameReference,
        activatedAt: effectiveActivatedAt,
        expiresAt: effectiveExpiresAt,
        ...(identity.dataLimitBytes !== undefined && identity.dataLimitBytes !== null
          ? { dataLimitBytes: identity.dataLimitBytes }
          : {}),
        accessStatus: "active",
      },
    );

    if (updated) {
      return { account: updated, created: false, preserved: false };
    }

    const latest = await hotspotAccountRepository.findForTransaction(identity);
    if (!latest) {
      throw new Error("Hotspot account disappeared during status reconciliation.");
    }
    assertTransactionMatch(latest, identity.transactionId);
    return { account: latest, created: false, preserved: true };
  }

  const updated = await hotspotAccountRepository.updateIfStatusIn(
    accountId,
    ["pending", "failed"],
    {
      ...(needsTransactionBackfill ? { transactionId: identity.transactionId } : {}),
      customerId: identity.customerId,
      routerId: identity.routerId,
      packageId: identity.packageId,
      usernameReference: identity.usernameReference,
      accessStatus: "failed",
    },
  );

  if (updated) {
    return { account: updated, created: false, preserved: false };
  }

  const latest = await hotspotAccountRepository.findForTransaction(identity);
  if (!latest) {
    throw new Error("Hotspot account disappeared during failure reconciliation.");
  }
  assertTransactionMatch(latest, identity.transactionId);
  return { account: latest, created: false, preserved: true };
}

export async function syncPaidHotspotAccount({
  transaction,
  credentials = null,
  status,
  activatedAt = new Date(),
  hotspotAccountRepository = createMongoHotspotAccountRepository(),
}) {
  if (!["active", "failed"].includes(status)) {
    throw new Error(`Unsupported hotspot account sync status: ${status}`);
  }
  const identity = extractHotspotAccountIdentity(transaction, credentials);
  assertHotspotAccountIdentity(identity, { requireDuration: status === "active" });

  const existing = await hotspotAccountRepository.findForTransaction(identity);
  if (existing) {
    return reconcileExistingAccount({
      existing,
      identity,
      status,
      activatedAt,
      hotspotAccountRepository,
    });
  }

  const recordInput = {
    transactionId: identity.transactionId,
    customerId: identity.customerId,
    routerId: identity.routerId,
    packageId: identity.packageId,
    usernameReference: identity.usernameReference,
    dataLimitBytes: identity.dataLimitBytes ?? null,
    activatedAt: status === "active" ? activatedAt : null,
    expiresAt:
      status === "active"
        ? computeHotspotExpiry(activatedAt, identity.durationSeconds)
        : null,
    accessStatus: status,
  };

  try {
    const created = await hotspotAccountRepository.create(recordInput);
    return { account: created, created: true, preserved: false };
  } catch (error) {
    if (error?.code !== 11000) {
      throw error;
    }
    const winning = await hotspotAccountRepository.findForTransaction(identity);
    if (!winning) {
      throw error;
    }
    return reconcileExistingAccount({
      existing: winning,
      identity,
      status,
      activatedAt,
      hotspotAccountRepository,
    });
  }
}
