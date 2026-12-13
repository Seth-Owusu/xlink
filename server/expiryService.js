import { AdminUser } from "./models/AdminUser.js";
import { AuditLog } from "./models/AuditLog.js";
import { HotspotAccount } from "./models/HotspotAccount.js";

export async function runAccountExpiry({ accessProvisioning } = {}) {
  const now = new Date();
  const expiredAccounts = await HotspotAccount.find({
    accessStatus: "active",
    expiresAt: { $lte: now },
  }).lean();

  let expired = 0;
  let retried = 0;
  const owner = await AdminUser.findOne({ role: "owner", active: true }).lean();

  for (const account of expiredAccounts) {
    try {
      if (accessProvisioning?.disconnect) {
        await accessProvisioning.disconnect(account.usernameReference);
      }
      await HotspotAccount.updateOne(
        { _id: account._id, accessStatus: "active" },
        { $set: { accessStatus: "expired" } },
      );
      if (owner) {
        await AuditLog.create({
          actorId: owner._id,
          action: "hotspot.expired",
          resourceType: "hotspot-account",
          resourceId: String(account._id),
          metadata: { expiresAt: account.expiresAt },
        });
      }
      expired += 1;
    } catch {
      retried += 1;
    }
  }
  return { expired, pendingRouterRetry: retried };
}

export function startAccountExpiryWorker({ accessProvisioning, intervalMs = 60_000 } = {}) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await runAccountExpiry({ accessProvisioning });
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
