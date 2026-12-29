import mongoose from "mongoose";
import { AdminUser } from "./models/AdminUser.js";
import { AuditLog } from "./models/AuditLog.js";
import { HotspotAccount } from "./models/HotspotAccount.js";

const defaultHotspotAccountRepository = {
  findDueAccounts: (now) =>
    HotspotAccount.find({
      accessStatus: "active",
      expiresAt: { $lte: now },
    }).lean(),
  markExpired: (id, now) =>
    HotspotAccount.updateOne(
      { _id: id, accessStatus: "active", expiresAt: { $lte: now } },
      { $set: { accessStatus: "expired" } },
    ),
};

const defaultAdminUserRepository = {
  findActiveOwner: () => AdminUser.findOne({ role: "owner", active: true }).lean(),
};

const defaultAuditRepository = {
  create: (input) => AuditLog.create(input),
};

export async function runAccountExpiry({
  accessProvisioning,
  now = new Date(),
  hotspotAccountRepository = defaultHotspotAccountRepository,
  adminUserRepository = defaultAdminUserRepository,
  auditRepository = defaultAuditRepository,
} = {}) {
  const expiredAccounts = await hotspotAccountRepository.findDueAccounts(now);

  let expired = 0;
  let retried = 0;
  const owner = await adminUserRepository.findActiveOwner();

  for (const account of expiredAccounts) {
    try {
      const routerId = account.routerId?._id ?? account.routerId ?? null;
      if (!routerId || !mongoose.isValidObjectId(routerId)) {
        throw new Error("Hotspot account is missing a valid assigned router.");
      }
      if (accessProvisioning?.disconnect) {
        const expiryDate = account.expiresAt ? new Date(account.expiresAt) : null;
        const expiryStamp = expiryDate && !Number.isNaN(expiryDate.getTime())
          ? expiryDate.getTime()
          : null;
        const commandId = expiryStamp !== null
          ? `exp-${String(account._id)}-${expiryStamp}`.slice(0, 64)
          : undefined;
        await accessProvisioning.disconnect(account.usernameReference, {
          routerId,
          sourceType: "hotspot-account",
          sourceId: String(account._id),
          ...(commandId ? { commandId } : {}),
        });
      }
      const updateResult = await hotspotAccountRepository.markExpired(account._id, now);
      if (updateResult && updateResult.modifiedCount === 0) {
        continue;
      }
      if (owner) {
        await auditRepository.create({
          actorId: owner._id,
          action: "hotspot.expired",
          resourceType: "hotspot-account",
          resourceId: String(account._id),
          metadata: {
            routerId: String(routerId),
            expiresAt: account.expiresAt,
          },
        });
      }
      expired += 1;
    } catch {
      retried += 1;
    }
  }
  return { expired, pendingRouterRetry: retried };
}

export function startAccountExpiryWorker({
  accessProvisioning,
  intervalMs = 60_000,
  hotspotAccountRepository,
  adminUserRepository,
  auditRepository,
} = {}) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await runAccountExpiry({
        accessProvisioning,
        hotspotAccountRepository,
        adminUserRepository,
        auditRepository,
      });
    } catch (error) {
      console.error("Account expiry worker failed.", {
        error: error instanceof Error ? error.name : "Error",
      });
    } finally {
      running = false;
    }
  };
  void run();
  return setInterval(run, intervalMs);
}
