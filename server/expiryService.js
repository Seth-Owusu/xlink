import mongoose from "mongoose";
import { AdminUser } from "./models/AdminUser.js";
import { AuditLog } from "./models/AuditLog.js";
import { HotspotAccount } from "./models/HotspotAccount.js";

import { Customer } from "./models/Customer.js";
import { formatSmsDateTime, normalizeLanguage } from "./smsTemplates.js";

const defaultHotspotAccountRepository = {
  findDueAccounts: (now) =>
    HotspotAccount.find({
      accessStatus: "active",
      expiresAt: { $lte: now },
    }).lean(),
  findUpcomingExpiring: (now, until) =>
    HotspotAccount.find({
      accessStatus: "active",
      expiresAt: { $gt: now, $lte: until },
    }).lean(),
  findExhaustedAccounts: () =>
    HotspotAccount.find({
      accessStatus: "active",
      dataLimitBytes: { $gt: 0 },
      $expr: { $gte: ["$totalBytes", "$dataLimitBytes"] },
    }).lean(),
  markExpired: (id, now) =>
    HotspotAccount.updateOne(
      { _id: id, accessStatus: "active", expiresAt: { $lte: now } },
      { $set: { accessStatus: "expired" } },
    ),
  markExhausted: (id) =>
    HotspotAccount.updateOne(
      { _id: id, accessStatus: "active" },
      { $set: { accessStatus: "exhausted" } },
    ),
};

const defaultAdminUserRepository = {
  findActiveOwner: () => AdminUser.findOne({ role: "owner", active: true }).lean(),
};

const defaultAuditRepository = {
  create: (input) => AuditLog.create(input),
};

const defaultCustomerRepository = {
  findById: (id) =>
    id && mongoose.connection?.readyState === 1 && mongoose.isValidObjectId(id)
      ? Customer.findById(id).lean()
      : Promise.resolve(null),
};

export async function runAccountExpiry({
  accessProvisioning,
  now = new Date(),
  hotspotAccountRepository = defaultHotspotAccountRepository,
  adminUserRepository = defaultAdminUserRepository,
  auditRepository = defaultAuditRepository,
  customerRepository = defaultCustomerRepository,
  smsService = null,
  notificationService = null,
  usageAccountingService = null,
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
      const customer =
        account.customerId && (notificationService || smsService)
          ? await customerRepository.findById(account.customerId).catch(() => null)
          : null;
      const language = normalizeLanguage(customer?.preferredLanguage);
      if (notificationService) {
        void notificationService.create({
          type: "subscription_expiry",
          severity: "low",
          title: "Subscription expired",
          message: `Hotspot account ${account.usernameReference}${customer?.phoneNumber ? ` (${customer.phoneNumber})` : ""} expired.`,
          link: "/admin/customers",
          metadata: { accountId: String(account._id), customerPhone: customer?.phoneNumber || null },
          dedupeKey: `expired-${String(account._id)}`,
        });
      }
      if (smsService && customer?.phoneNumber) {
        void smsService.sendAutomated({
          ruleKey: "subscriptionExpired",
          templateKey: "subscription_expired",
          to: customer.phoneNumber,
          language,
          customerId: customer._id ?? customer.id,
          customerName: customer.name || "",
          variables: {
            packageName: account.packageName || "Wi-Fi",
            username: account.usernameReference || "",
          },
          idempotencyKey: `exp-sms-${String(account._id)}`,
        });
      }
      if (usageAccountingService?.notifyCustomer && account.customerId) {
        const pkgName = account.packageName || "Wi-Fi";
        void usageAccountingService.notifyCustomer({
          customerId: account.customerId,
          hotspotAccountId: account._id,
          type: "expired",
          severity: "warning",
          titleEn: "Subscription expired",
          titleFr: "Abonnement expire",
          messageEn: `Your ${pkgName} subscription has expired.`,
          messageFr: `Votre abonnement ${pkgName} a expire.`,
          dedupeKey: `expired-${String(account._id)}`,
        }).catch(() => {});
      }
      expired += 1;
    } catch {
      retried += 1;
    }
  }

  // Send upcoming expiry reminders asynchronously when configured
  if (smsService && typeof hotspotAccountRepository.findUpcomingExpiring === "function") {
    try {
      const prefs = notificationService?.resolvePreferences
        ? await notificationService.resolvePreferences()
        : { expiryReminderHours: 2 };
      const reminderHours = Math.min(Math.max(Number(prefs?.expiryReminderHours) || 2, 1), 168);
      const until = new Date(now.getTime() + reminderHours * 3600 * 1000);
      const upcoming = await hotspotAccountRepository.findUpcomingExpiring(now, until);
      for (const account of upcoming.slice(0, 50)) {
        if (!account.customerId) continue;
        const customer = await customerRepository.findById(account.customerId).catch(() => null);
        if (!customer?.phoneNumber) continue;
        const language = normalizeLanguage(customer.preferredLanguage);
        await smsService.sendAutomated({
          ruleKey: "expiryReminder",
          templateKey: "expiry_reminder",
          to: customer.phoneNumber,
          language,
          customerId: customer._id ?? customer.id,
          customerName: customer.name || "",
          variables: {
            packageName: account.packageName || "Wi-Fi",
            username: account.usernameReference || "",
            expiresAt: formatSmsDateTime(account.expiresAt, language),
          },
          idempotencyKey: `rem-sms-${String(account._id)}-${new Date(account.expiresAt).getTime()}`,
        });
        if (usageAccountingService?.notifyCustomer) {
          const pkgName = account.packageName || "Wi-Fi";
          void usageAccountingService.notifyCustomer({
            customerId: account.customerId,
            hotspotAccountId: account._id,
            type: "expiring_soon",
            severity: "warning",
            titleEn: "Subscription expiring soon",
            titleFr: "Abonnement bientot expire",
            messageEn: `Your ${pkgName} subscription is expiring soon.`,
            messageFr: `Votre abonnement ${pkgName} expire bientot.`,
            dedupeKey: `expiring-soon-${String(account._id)}-${new Date(account.expiresAt).getTime()}`,
          }).catch(() => {});
        }
      }
    } catch {
      // Reminder failures never block expiry processing.
    }
  }

  // Enforce data-allowance exhaustion alongside time-based expiry
  let exhausted = 0;
  if (typeof hotspotAccountRepository.findExhaustedAccounts === "function") {
    const exhaustedAccounts = await hotspotAccountRepository.findExhaustedAccounts();
    for (const account of exhaustedAccounts) {
      try {
        const routerId = account.routerId?._id ?? account.routerId ?? null;
        if (!routerId || !mongoose.isValidObjectId(routerId)) {
          throw new Error("Hotspot account is missing a valid assigned router.");
        }
        if (accessProvisioning?.disconnect) {
          const commandId = `exh-${String(account._id)}`.slice(0, 64);
          await accessProvisioning.disconnect(account.usernameReference, {
            routerId,
            sourceType: "hotspot-account",
            sourceId: String(account._id),
            commandId,
          });
        }
        const updateResult = typeof hotspotAccountRepository.markExhausted === "function"
          ? await hotspotAccountRepository.markExhausted(account._id)
          : null;
        if (updateResult && updateResult.modifiedCount === 0) {
          continue;
        }
        if (owner) {
          await auditRepository.create({
            actorId: owner._id,
            action: "hotspot.exhausted",
            resourceType: "hotspot-account",
            resourceId: String(account._id),
            metadata: {
              routerId: String(routerId),
              dataLimitBytes: account.dataLimitBytes,
              totalBytes: account.totalBytes,
            },
          });
        }
        const customer =
          account.customerId && (notificationService || smsService)
            ? await customerRepository.findById(account.customerId).catch(() => null)
            : null;
        const language = normalizeLanguage(customer?.preferredLanguage);
        if (notificationService) {
          void notificationService.create({
            type: "data_exhausted",
            severity: "low",
            title: "Data allowance exhausted",
            message: `Hotspot account ${account.usernameReference}${customer?.phoneNumber ? ` (${customer.phoneNumber})` : ""} reached its data limit.`,
            link: "/admin/customers",
            metadata: { accountId: String(account._id), customerPhone: customer?.phoneNumber || null },
            dedupeKey: `exhausted-${String(account._id)}`,
          });
        }
        if (smsService && customer?.phoneNumber) {
          void smsService.sendAutomated({
            ruleKey: "subscriptionExpired",
            templateKey: "subscription_expired",
            to: customer.phoneNumber,
            language,
            customerId: customer._id ?? customer.id,
            customerName: customer.name || "",
            variables: {
              packageName: account.packageName || "Wi-Fi",
              username: account.usernameReference || "",
            },
            idempotencyKey: `exhaust-sms-${String(account._id)}`,
          });
        }
        if (usageAccountingService?.notifyCustomer && account.customerId) {
          const pkgName = account.packageName || "Wi-Fi";
          void usageAccountingService.notifyCustomer({
            customerId: account.customerId,
            hotspotAccountId: account._id,
            type: "data_exhausted",
            severity: "warning",
            titleEn: "Data allowance exhausted",
            titleFr: "Forfait de donnees epuise",
            messageEn: `You have used all data in your ${pkgName} package.`,
            messageFr: `Vous avez epuise toutes les donnees de votre forfait ${pkgName}.`,
            dedupeKey: `exhausted-${String(account._id)}`,
          }).catch(() => {});
        }
        exhausted += 1;
      } catch {
        retried += 1;
      }
    }
  }

  return typeof hotspotAccountRepository.findExhaustedAccounts === "function"
    ? { expired, exhausted, pendingRouterRetry: retried }
    : { expired, pendingRouterRetry: retried };
}

export function startAccountExpiryWorker({
  accessProvisioning,
  intervalMs = 60_000,
  hotspotAccountRepository,
  adminUserRepository,
  auditRepository,
  customerRepository,
  smsService,
  notificationService,
  usageAccountingService,
  onRun,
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
        customerRepository,
        smsService,
        notificationService,
        usageAccountingService,
      });
      if (typeof onRun === "function") onRun();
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
