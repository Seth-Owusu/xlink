import mongoose from "mongoose";
import { maskVoucherReference } from "./customerAuth.js";
import { normalizeLanguage } from "./smsTemplates.js";
import { Customer } from "./models/Customer.js";
import { CustomerNotification } from "./models/CustomerNotification.js";
import { HotspotAccount } from "./models/HotspotAccount.js";
import { Package } from "./models/Package.js";
import { Router } from "./models/Router.js";
import { Transaction } from "./models/Transaction.js";
import { UsageBucket } from "./models/UsageBucket.js";
import { UsageSessionRecord } from "./models/UsageSessionRecord.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "0 MB";
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

function toNonNegativeInt(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.floor(parsed);
}

function floorToHour(date) {
  const d = new Date(date);
  d.setUTCMinutes(0, 0, 0);
  return d;
}

function floorToDay(date) {
  const d = new Date(date);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

export function derivePackageStatus(account, now = new Date()) {
  if (!account) return "pending";
  const status = account.accessStatus || "pending";
  if (status === "revoked") return "revoked";
  if (status === "failed") return "failed";
  if (status === "pending") return "pending";
  if (status === "exhausted") return "exhausted";
  if (status === "expired") return "expired";
  const limit = Number(account.dataLimitBytes);
  const used = toNonNegativeInt(account.totalBytes);
  if (Number.isFinite(limit) && limit > 0 && used >= limit) {
    return "exhausted";
  }
  if (account.expiresAt && new Date(account.expiresAt) <= now) {
    return "expired";
  }
  return "active";
}

function createMongoAccountingStore({
  HotspotAccountModel = HotspotAccount,
  TransactionModel = Transaction,
  PackageModel = Package,
  RouterModel = Router,
  CustomerModel = Customer,
  UsageSessionRecordModel = UsageSessionRecord,
  UsageBucketModel = UsageBucket,
  CustomerNotificationModel = CustomerNotification,
} = {}) {
  return {
    async listAccountsByCustomer(customerId) {
      return HotspotAccountModel.find({ customerId }).sort({ createdAt: -1 }).lean();
    },
    async listTransactionsByCustomer(customerId) {
      return TransactionModel.find({ customerId }).sort({ createdAt: -1 }).lean();
    },
    async findAccountByUsername(usernameReference) {
      if (!usernameReference) return null;
      return HotspotAccountModel.findOne({ usernameReference })
        .sort({ createdAt: -1 })
        .lean();
    },
    async listAllActiveAccounts() {
      return HotspotAccountModel.find({
        accessStatus: { $in: ["active", "exhausted"] },
      }).lean();
    },
    async updateAccount(id, update) {
      return HotspotAccountModel.findByIdAndUpdate(
        id,
        { $set: update },
        { returnDocument: "after" },
      ).lean();
    },
    async listPackagesByIds(ids) {
      const valid = ids.filter((id) => id && mongoose.isValidObjectId(id));
      if (valid.length === 0) return [];
      return PackageModel.find({ _id: { $in: valid } }).lean();
    },
    async listRoutersByIds(ids) {
      const valid = ids.filter((id) => id && mongoose.isValidObjectId(id));
      if (valid.length === 0) return [];
      return RouterModel.find({ _id: { $in: valid } }).select("name location connectionStatus lastSeenAt").lean();
    },
    async findCustomerById(customerId) {
      if (!customerId || !mongoose.isValidObjectId(customerId)) return null;
      return CustomerModel.findById(customerId).lean();
    },
    async findUsageSession({ routerSessionKey, usernameReference, protocol }) {
      return UsageSessionRecordModel.findOne({
        routerSessionKey,
        usernameReference,
        protocol,
      }).lean();
    },
    async upsertUsageSession(filter, doc) {
      return UsageSessionRecordModel.findOneAndUpdate(
        filter,
        { $set: doc },
        { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
      ).lean();
    },
    async listActiveUsageSessions({ routerId = null, protocol = null } = {}) {
      const filter = { active: true };
      if (routerId) filter.routerId = routerId;
      if (protocol) filter.protocol = protocol;
      return UsageSessionRecordModel.find(filter).lean();
    },
    async listUsageSessionsByCustomer(customerId, { accountId = null, limit = 100 } = {}) {
      const filter = { customerId };
      if (accountId && mongoose.isValidObjectId(accountId)) filter.hotspotAccountId = accountId;
      return UsageSessionRecordModel.find(filter).sort({ lastSeenAt: -1 }).limit(limit).lean();
    },
    async listDiscrepantSessions(limit = 50) {
      return UsageSessionRecordModel.find({ discrepancyDetected: true })
        .sort({ lastSeenAt: -1 })
        .limit(limit)
        .lean();
    },
    async incrementUsageBucket({
      customerId,
      hotspotAccountId,
      transactionId,
      routerId,
      usernameReference,
      bucketType,
      bucketStart,
      deltaDownloadBytes,
      deltaUploadBytes,
      source,
      now,
    }) {
      const deltaTotal = deltaDownloadBytes + deltaUploadBytes;
      return UsageBucketModel.findOneAndUpdate(
        { usernameReference, bucketType, bucketStart },
        {
          $setOnInsert: {
            customerId: customerId ?? null,
            hotspotAccountId: hotspotAccountId ?? null,
            transactionId: transactionId ?? null,
            routerId: routerId ?? null,
          },
          $set: {
            source,
            lastUpdatedAt: now,
          },
          $inc: {
            downloadBytes: deltaDownloadBytes,
            uploadBytes: deltaUploadBytes,
            totalBytes: deltaTotal,
            sampleCount: 1,
          },
        },
        { upsert: true, returnDocument: "after" },
      ).lean();
    },
    async listUsageBuckets({ customerId, bucketType, from, to, accountId = null }) {
      const filter = {
        customerId,
        bucketType,
        bucketStart: { $gte: from, $lte: to },
      };
      if (accountId && mongoose.isValidObjectId(accountId)) {
        filter.hotspotAccountId = accountId;
      }
      return UsageBucketModel.find(filter).sort({ bucketStart: 1 }).lean();
    },
    async createCustomerNotification(input) {
      if (mongoose.connection?.readyState !== 1) return null;
      try {
        const created = await CustomerNotificationModel.create(input);
        return typeof created?.toObject === "function" ? created.toObject() : created;
      } catch (error) {
        if (error?.code === 11000) return null;
        throw error;
      }
    },
    async listCustomerNotifications(customerId, { limit = 50 } = {}) {
      return CustomerNotificationModel.find({ customerId })
        .sort({ createdAt: -1 })
        .limit(limit)
        .lean();
    },
    async markNotificationRead(customerId, id, now = new Date()) {
      if (!id || !mongoose.isValidObjectId(id)) return null;
      return CustomerNotificationModel.findOneAndUpdate(
        { _id: id, customerId },
        { $set: { readAt: now } },
        { returnDocument: "after" },
      ).lean();
    },
    async markAllNotificationsRead(customerId, now = new Date()) {
      const res = await CustomerNotificationModel.updateMany(
        { customerId, readAt: null },
        { $set: { readAt: now } },
      );
      return res.modifiedCount ?? 0;
    },
    async countAccountingHealth() {
      const [totalActive, liveCount, unavailableCount, discrepantCount] = await Promise.all([
        HotspotAccountModel.countDocuments({ accessStatus: "active" }),
        HotspotAccountModel.countDocuments({ lastAccountingSource: "live-mikrotik" }),
        HotspotAccountModel.countDocuments({ lastAccountingSource: "unavailable" }),
        UsageSessionRecordModel.countDocuments({ discrepancyDetected: true }),
      ]);
      return { totalActive, liveCount, unavailableCount, discrepantCount };
    },
  };
}

export function createUsageAccountingService({
  store = null,
  devStorage = null,
  accessProvisioning = null,
  smsService = null,
  getSettings = null,
  nowFn = () => new Date(),
} = {}) {
  const effectiveStore = store ?? devStorage?.accountingStore ?? createMongoAccountingStore();

  let syncState = {
    lastRunAt: null,
    lastSuccessAt: null,
    lastError: null,
    available: null,
  };

  async function notifyCustomer({
    customerId,
    hotspotAccountId = null,
    type,
    severity = "info",
    titleEn,
    titleFr,
    messageEn,
    messageFr,
    dedupeKey,
    smsRuleKey = null,
    smsTemplateKey = null,
    smsVariables = {},
    metadata = null,
  }) {
    if (!customerId) return null;
    const created = await effectiveStore.createCustomerNotification({
      customerId,
      hotspotAccountId,
      type,
      severity,
      titleEn,
      titleFr,
      messageEn,
      messageFr,
      dedupeKey,
      smsStatus: "skipped",
      metadata,
    });
    if (!created) return null; // Already emitted (deduped)

    if (smsRuleKey && smsTemplateKey && smsService?.sendAutomated) {
      try {
        const customer = await effectiveStore.findCustomerById(customerId);
        if (customer?.phoneNumber) {
          const lang = normalizeLanguage(customer.preferredLanguage);
          const settings = typeof getSettings === "function" ? await getSettings().catch(() => null) : null;
          const brand = settings?.portalName || settings?.businessName || "XLINK HOTSPOT";
          await smsService.sendAutomated({
            ruleKey: smsRuleKey,
            templateKey: smsTemplateKey,
            to: customer.phoneNumber,
            language: lang,
            customerId,
            customerName: customer.name || "",
            variables: { brand, ...smsVariables },
            idempotencyKey: `cnotif-${dedupeKey}`,
          });
        }
      } catch {
        // SMS errors never interrupt usage accounting.
      }
    }
    return created;
  }

  async function evaluateAccountAlerts(account, now = nowFn()) {
    const customerId = account.customerId;
    if (!customerId) return;
    const accountId = String(account._id ?? account.id);
    const limit = Number(account.dataLimitBytes);
    const used = toNonNegativeInt(account.totalBytes);
    const pkgName = account.packageName || "Wi-Fi Package";

    if (Number.isFinite(limit) && limit > 0) {
      const pct = (used / limit) * 100;
      const remaining = Math.max(0, limit - used);

      if (pct >= 100) {
        await notifyCustomer({
          customerId,
          hotspotAccountId: account._id ?? account.id,
          type: "data_exhausted",
          severity: "critical",
          titleEn: "Data allowance exhausted",
          titleFr: "Forfait data epuise",
          messageEn: `Your ${pkgName} data allowance (${formatBytes(limit)}) is exhausted. Purchase more data to stay connected.`,
          messageFr: `Votre forfait ${pkgName} (${formatBytes(limit)}) est epuise. Achetez plus de donnees pour rester connecte.`,
          dedupeKey: `data-exhausted-${accountId}`,
          smsRuleKey: "dataAlerts",
          smsTemplateKey: "data_exhausted",
          smsVariables: { packageName: pkgName, totalData: formatBytes(limit) },
        });
      } else if (pct >= 90) {
        await notifyCustomer({
          customerId,
          hotspotAccountId: account._id ?? account.id,
          type: "data_90",
          severity: "warning",
          titleEn: "90% of data used",
          titleFr: "90% des donnees utilisees",
          messageEn: `You have used 90% of your ${pkgName} allowance. ${formatBytes(remaining)} remaining.`,
          messageFr: `Vous avez utilise 90% de votre forfait ${pkgName}. Il vous reste ${formatBytes(remaining)}.`,
          dedupeKey: `data-90-${accountId}`,
          smsRuleKey: "dataAlerts",
          smsTemplateKey: "data_warning_90",
          smsVariables: { packageName: pkgName, remainingData: formatBytes(remaining) },
        });
      } else if (pct >= 80) {
        await notifyCustomer({
          customerId,
          hotspotAccountId: account._id ?? account.id,
          type: "data_80",
          severity: "warning",
          titleEn: "80% of data used",
          titleFr: "80% des donnees utilisees",
          messageEn: `You have used 80% of your ${pkgName} allowance. ${formatBytes(remaining)} remaining.`,
          messageFr: `Vous avez utilise 80% de votre forfait ${pkgName}. Il vous reste ${formatBytes(remaining)}.`,
          dedupeKey: `data-80-${accountId}`,
          smsRuleKey: "dataAlerts",
          smsTemplateKey: "data_warning_80",
          smsVariables: { packageName: pkgName, remainingData: formatBytes(remaining) },
        });
      } else if (pct >= 75) {
        await notifyCustomer({
          customerId,
          hotspotAccountId: account._id ?? account.id,
          type: "data_low",
          severity: "info",
          titleEn: "Data running low",
          titleFr: "Donnees bientot epuisees",
          messageEn: `Your ${pkgName} allowance is running low (${formatBytes(remaining)} remaining).`,
          messageFr: `Votre forfait ${pkgName} est bientot epuise (${formatBytes(remaining)} restants).`,
          dedupeKey: `data-low-${accountId}`,
        });
      }
    }

    if (account.expiresAt) {
      const expiresAt = new Date(account.expiresAt);
      const msLeft = expiresAt.getTime() - now.getTime();
      if (msLeft <= 0) {
        await notifyCustomer({
          customerId,
          hotspotAccountId: account._id ?? account.id,
          type: "expired",
          severity: "warning",
          titleEn: "Subscription expired",
          titleFr: "Abonnement expire",
          messageEn: `Your ${pkgName} subscription has expired.`,
          messageFr: `Votre abonnement ${pkgName} a expire.`,
          dedupeKey: `expired-${accountId}-${expiresAt.getTime()}`,
        });
      } else if (msLeft <= 2 * HOUR_MS) {
        await notifyCustomer({
          customerId,
          hotspotAccountId: account._id ?? account.id,
          type: "expiring_soon",
          severity: "warning",
          titleEn: "Subscription expiring soon",
          titleFr: "Abonnement bientot expire",
          messageEn: `Your ${pkgName} subscription expires in less than 2 hours.`,
          messageFr: `Votre abonnement ${pkgName} expire dans moins de 2 heures.`,
          dedupeKey: `expiring-soon-${accountId}-${expiresAt.getTime()}`,
        });
      }
    }
  }

  /**
   * Reconciles live router hotspot and PPPoE sessions into durable accounting records.
   * Uses monotonic delta accumulation to prevent double counting and detects router counter resets.
   */
  async function reconcileRouterSessions({
    sessions = [],
    pppoeSessions = [],
    router = null,
    source = "live-mikrotik",
    now = nowFn(),
  }) {
    const routerId = router?._id ?? router?.id ?? null;
    const combined = [
      ...sessions.map((s) => ({
        protocol: "hotspot",
        routerSessionKey: String(s.sessionId || s[".id"] || `${s.username}:${s.macAddress || s.ipAddress || "hs"}`),
        usernameReference: String(s.username || "").trim().toUpperCase(),
        rawBytesIn: toNonNegativeInt(s.bytesIn),
        rawBytesOut: toNonNegativeInt(s.bytesOut),
        ipAddress: s.ipAddress || null,
        macAddress: s.macAddress || null,
        uptimeSeconds: toNonNegativeInt(s.uptimeSeconds),
      })),
      ...pppoeSessions.map((s) => ({
        protocol: "pppoe",
        routerSessionKey: String(s.sessionId || s[".id"] || `${s.username}:${s.callerId || s.address || "ppp"}`),
        usernameReference: String(s.username || "").trim().toUpperCase(),
        rawBytesIn: toNonNegativeInt(s.bytesIn),
        rawBytesOut: toNonNegativeInt(s.bytesOut),
        ipAddress: s.address || s.ipAddress || null,
        macAddress: s.callerId || s.macAddress || null,
        uptimeSeconds: toNonNegativeInt(s.uptimeSeconds),
      })),
    ].filter((s) => s.usernameReference);

    const seenKeys = new Set();
    const touchedAccountIds = new Map();
    const hourStart = floorToHour(now);
    const dayStart = floorToDay(now);
    let discrepancies = 0;

    for (const item of combined) {
      const compositeKey = `${item.protocol}::${item.usernameReference}::${item.routerSessionKey}`;
      seenKeys.add(compositeKey);

      const account = await effectiveStore.findAccountByUsername(item.usernameReference);
      const existing = await effectiveStore.findUsageSession({
        routerSessionKey: item.routerSessionKey,
        usernameReference: item.usernameReference,
        protocol: item.protocol,
      });

      // MikroTik hotspot: bytes-out is downloaded by customer, bytes-in is uploaded by customer.
      const prevIn = existing ? toNonNegativeInt(existing.lastCounterInBytes) : 0;
      const prevOut = existing ? toNonNegativeInt(existing.lastCounterOutBytes) : 0;

      let deltaUpload = 0;
      let deltaDownload = 0;
      let discrepancyDetected = Boolean(existing?.discrepancyDetected);
      let discrepancyReason = existing?.discrepancyReason || null;

      if (!existing) {
        deltaUpload = item.rawBytesIn;
        deltaDownload = item.rawBytesOut;
      } else {
        if (item.rawBytesIn >= prevIn) {
          deltaUpload = item.rawBytesIn - prevIn;
        } else {
          // Counter reset (router reboot or session recycle with same id)
          deltaUpload = item.rawBytesIn;
          discrepancyDetected = true;
          discrepancyReason = "counter_reset";
          discrepancies += 1;
        }
        if (item.rawBytesOut >= prevOut) {
          deltaDownload = item.rawBytesOut - prevOut;
        } else {
          deltaDownload = item.rawBytesOut;
          discrepancyDetected = true;
          discrepancyReason = "counter_reset";
          discrepancies += 1;
        }
      }

      const totalUploadBytes = toNonNegativeInt(existing?.totalUploadBytes) + deltaUpload;
      const totalDownloadBytes = toNonNegativeInt(existing?.totalDownloadBytes) + deltaDownload;
      const totalBytes = totalUploadBytes + totalDownloadBytes;
      const startedAt = existing?.startedAt
        ? new Date(existing.startedAt)
        : new Date(now.getTime() - item.uptimeSeconds * 1000);

      const savedSession = await effectiveStore.upsertUsageSession(
        {
          routerSessionKey: item.routerSessionKey,
          usernameReference: item.usernameReference,
          protocol: item.protocol,
        },
        {
          routerId: account?.routerId ?? routerId,
          customerId: account?.customerId ?? existing?.customerId ?? null,
          hotspotAccountId: account?._id ?? account?.id ?? existing?.hotspotAccountId ?? null,
          transactionId: account?.transactionId ?? existing?.transactionId ?? null,
          routerSessionKey: item.routerSessionKey,
          usernameReference: item.usernameReference,
          protocol: item.protocol,
          ipAddress: item.ipAddress,
          macAddress: item.macAddress,
          lastCounterInBytes: item.rawBytesIn,
          lastCounterOutBytes: item.rawBytesOut,
          totalUploadBytes,
          totalDownloadBytes,
          totalBytes,
          startedAt,
          lastSeenAt: now,
          endedAt: null,
          active: true,
          source,
          discrepancyDetected,
          discrepancyReason,
        },
      );

      if (deltaDownload > 0 || deltaUpload > 0) {
        await Promise.all([
          effectiveStore.incrementUsageBucket({
            customerId: savedSession.customerId,
            hotspotAccountId: savedSession.hotspotAccountId,
            transactionId: savedSession.transactionId,
            routerId: savedSession.routerId,
            usernameReference: item.usernameReference,
            bucketType: "hourly",
            bucketStart: hourStart,
            deltaDownloadBytes: deltaDownload,
            deltaUploadBytes: deltaUpload,
            source,
            now,
          }),
          effectiveStore.incrementUsageBucket({
            customerId: savedSession.customerId,
            hotspotAccountId: savedSession.hotspotAccountId,
            transactionId: savedSession.transactionId,
            routerId: savedSession.routerId,
            usernameReference: item.usernameReference,
            bucketType: "daily",
            bucketStart: dayStart,
            deltaDownloadBytes: deltaDownload,
            deltaUploadBytes: deltaUpload,
            source,
            now,
          }),
        ]);
      }

      if (account) {
        const accountId = String(account._id ?? account.id);
        const currentAgg = touchedAccountIds.get(accountId) ?? {
          account,
          deltaDownload: 0,
          deltaUpload: 0,
          active: true,
        };
        currentAgg.deltaDownload += deltaDownload;
        currentAgg.deltaUpload += deltaUpload;
        touchedAccountIds.set(accountId, currentAgg);
      }
    }

    // Close previously active sessions that disappeared from the live snapshot
    const prevActive = await effectiveStore.listActiveUsageSessions({ routerId });
    for (const prev of prevActive) {
      const compositeKey = `${prev.protocol}::${prev.usernameReference}::${prev.routerSessionKey}`;
      if (!seenKeys.has(compositeKey)) {
        await effectiveStore.upsertUsageSession(
          {
            routerSessionKey: prev.routerSessionKey,
            usernameReference: prev.usernameReference,
            protocol: prev.protocol,
          },
          {
            active: false,
            endedAt: now,
          },
        );
        if (prev.hotspotAccountId) {
          const aid = String(prev.hotspotAccountId);
          if (!touchedAccountIds.has(aid)) {
            const acc = await effectiveStore.findAccountByUsername(prev.usernameReference);
            if (acc) {
              touchedAccountIds.set(aid, {
                account: acc,
                deltaDownload: 0,
                deltaUpload: 0,
                active: false,
              });
            }
          }
        }
      }
    }

    // Update each touched HotspotAccount monotonically (never zeroing on reconnect)
    const exhaustedToDisconnect = [];
    for (const agg of touchedAccountIds.values()) {
      const account = agg.account;
      const newDownload = toNonNegativeInt(account.totalDownloadBytes) + agg.deltaDownload;
      const newUpload = toNonNegativeInt(account.totalUploadBytes) + agg.deltaUpload;
      const newTotal = newDownload + newUpload;
      const limit = Number(account.dataLimitBytes);
      const isExhausted =
        account.accessStatus === "active" &&
        Number.isFinite(limit) &&
        limit > 0 &&
        newTotal >= limit;

      const updated = await effectiveStore.updateAccount(account._id ?? account.id, {
        totalDownloadBytes: newDownload,
        totalUploadBytes: newUpload,
        totalBytes: newTotal,
        sessionActive: agg.active,
        ...(agg.active ? { lastConnectedAt: now } : { lastDisconnectedAt: now }),
        lastAccountingSyncAt: now,
        lastAccountingSource: source,
        lastAccountingError: null,
        ...(isExhausted ? { accessStatus: "exhausted" } : {}),
      });
      if (updated) {
        await evaluateAccountAlerts(updated, now);
      }
      if (isExhausted) {
        exhaustedToDisconnect.push(account);
      }
    }

    syncState = {
      lastRunAt: now,
      lastSuccessAt: now,
      lastError: null,
      available: true,
    };

    return {
      processedSessions: combined.length,
      updatedAccounts: touchedAccountIds.size,
      discrepancies,
      exhaustedAccounts: exhaustedToDisconnect,
    };
  }

  /**
   * Records router unavailability without overwriting or zeroing previously stored usage.
   */
  async function markAccountingUnavailable(reason = "Router temporarily unavailable", now = nowFn()) {
    const activeAccounts = await effectiveStore.listAllActiveAccounts();
    for (const account of activeAccounts) {
      await effectiveStore.updateAccount(account._id ?? account.id, {
        lastAccountingSource: "unavailable",
        lastAccountingError: String(reason).slice(0, 200),
      });
    }
    syncState = {
      lastRunAt: now,
      lastSuccessAt: syncState.lastSuccessAt,
      lastError: String(reason).slice(0, 200),
      available: false,
    };
  }

  async function syncFromLiveRouter() {
    const now = nowFn();
    if (!accessProvisioning?.getLiveConnections) {
      await markAccountingUnavailable("Live router connector is not configured.", now);
      return { ok: false, reason: "Live router connector is not configured." };
    }
    try {
      const snapshot = await accessProvisioning.getLiveConnections();
      const sessions = Array.isArray(snapshot)
        ? snapshot
        : Array.isArray(snapshot?.connections)
          ? snapshot.connections
          : [];
      let pppoeSessions = [];
      if (typeof accessProvisioning.getActivePppoeSessions === "function") {
        pppoeSessions = await accessProvisioning.getActivePppoeSessions().catch(() => []);
      }
      const result = await reconcileRouterSessions({
        sessions,
        pppoeSessions,
        source: "live-mikrotik",
        now,
      });
      // Disconnect exhausted accounts if router disconnect is available
      if (typeof accessProvisioning.disconnect === "function") {
        for (const account of result.exhaustedAccounts) {
          await accessProvisioning
            .disconnect(account.usernameReference, {
              routerId: account.routerId,
              sourceType: "hotspot-account",
              sourceId: String(account._id ?? account.id),
            })
            .catch(() => {});
        }
      }
      return { ok: true, ...result };
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Router temporarily unavailable";
      await markAccountingUnavailable(reason, now);
      return { ok: false, reason };
    }
  }

  async function buildEnrichedPackages(customerId, now = nowFn()) {
    const [accounts, transactions] = await Promise.all([
      effectiveStore.listAccountsByCustomer(customerId),
      effectiveStore.listTransactionsByCustomer(customerId),
    ]);
    const pkgIds = [
      ...new Set([
        ...accounts.map((a) => String(a.packageId || "")),
        ...transactions.map((t) => String(t.packageId || "")),
      ].filter(Boolean)),
    ];
    const routerIds = [...new Set(accounts.map((a) => String(a.routerId || "")).filter(Boolean))];
    const [pkgs, routers] = await Promise.all([
      effectiveStore.listPackagesByIds(pkgIds),
      effectiveStore.listRoutersByIds(routerIds),
    ]);
    const pkgById = new Map(pkgs.map((p) => [String(p._id ?? p.id), p]));
    const routerById = new Map(routers.map((r) => [String(r._id ?? r.id), r]));
    const txById = new Map(transactions.map((t) => [String(t._id ?? t.id), t]));

    const packages = accounts.map((acc) => {
      const tx = acc.transactionId ? txById.get(String(acc.transactionId)) : null;
      const pkg = acc.packageId ? pkgById.get(String(acc.packageId)) : null;
      const router = acc.routerId ? routerById.get(String(acc.routerId)) : null;
      const status = derivePackageStatus(acc, now);
      const dataLimitBytes =
        acc.dataLimitBytes ?? tx?.packageSnapshot?.dataLimitBytes ?? pkg?.dataLimitBytes ?? null;
      const downloadBytes = toNonNegativeInt(acc.totalDownloadBytes);
      const uploadBytes = toNonNegativeInt(acc.totalUploadBytes);
      const totalBytes = Math.max(toNonNegativeInt(acc.totalBytes), downloadBytes + uploadBytes);
      const remainingBytes =
        typeof dataLimitBytes === "number" && dataLimitBytes > 0
          ? Math.max(0, dataLimitBytes - totalBytes)
          : null;
      const percentUsed =
        typeof dataLimitBytes === "number" && dataLimitBytes > 0
          ? Math.min(100, Math.round((totalBytes / dataLimitBytes) * 1000) / 10)
          : null;

      return {
        id: String(acc._id ?? acc.id),
        transactionId: acc.transactionId ? String(acc.transactionId) : null,
        reference: tx?.reference || null,
        maskedVoucherRef: maskVoucherReference(acc.usernameReference || acc.username || ""),
        packageName: acc.packageName || tx?.packageSnapshot?.name || pkg?.name || "Wi-Fi Package",
        durationSeconds: tx?.packageSnapshot?.durationSeconds ?? pkg?.durationSeconds ?? null,
        amountPesewas: tx?.amountPesewas ?? pkg?.pricePesewas ?? null,
        currency: tx?.currency || "GHS",
        dataLimitBytes,
        downloadBytes,
        uploadBytes,
        totalBytes,
        remainingBytes,
        percentUsed,
        status,
        sessionActive: Boolean(acc.sessionActive),
        routerName: router?.name || null,
        routerLocation: router?.location || null,
        accountingSource: acc.lastAccountingSource || (acc.lastAccountingSyncAt ? "recorded" : "unavailable"),
        lastAccountingSyncAt: acc.lastAccountingSyncAt || null,
        lastAccountingError: acc.lastAccountingError || null,
        lastConnectedAt: acc.lastConnectedAt || null,
        lastDisconnectedAt: acc.lastDisconnectedAt || null,
        purchasedAt: tx?.createdAt || acc.createdAt || null,
        activatedAt: acc.activatedAt || null,
        expiresAt: acc.expiresAt || null,
      };
    });

    // Also sort active first, then most recent purchase
    const order = { active: 0, pending: 1, exhausted: 2, expired: 3, failed: 4, revoked: 5 };
    packages.sort((a, b) => {
      const oa = order[a.status] ?? 9;
      const ob = order[b.status] ?? 9;
      if (oa !== ob) return oa - ob;
      return new Date(b.purchasedAt || 0).getTime() - new Date(a.purchasedAt || 0).getTime();
    });

    return { packages, transactions, routers };
  }

  async function getCustomerOverview(customerId, now = nowFn()) {
    const { packages } = await buildEnrichedPackages(customerId, now);
    const activePackage = packages.find((p) => p.status === "active") || packages[0] || null;
    const activePackages = packages.filter((p) => p.status === "active");
    const sessions = await effectiveStore.listUsageSessionsByCustomer(customerId, { limit: 20 });
    const liveSessions = sessions.filter((s) => s.active);

    const totals = packages.reduce(
      (acc, p) => {
        if (typeof p.dataLimitBytes === "number" && p.dataLimitBytes > 0) {
          acc.totalPurchasedBytes += p.dataLimitBytes;
          acc.hasAnyLimit = true;
        }
        acc.totalDownloadBytes += p.downloadBytes;
        acc.totalUploadBytes += p.uploadBytes;
        acc.totalConsumedBytes += p.totalBytes;
        return acc;
      },
      {
        totalPurchasedBytes: 0,
        totalDownloadBytes: 0,
        totalUploadBytes: 0,
        totalConsumedBytes: 0,
        hasAnyLimit: false,
      },
    );

    const remainingBytes = totals.hasAnyLimit
      ? Math.max(0, totals.totalPurchasedBytes - totals.totalConsumedBytes)
      : null;

    const latestSync = packages
      .map((p) => (p.lastAccountingSyncAt ? new Date(p.lastAccountingSyncAt) : null))
      .filter(Boolean)
      .sort((a, b) => b.getTime() - a.getTime())[0] ?? null;

    const hasLive = packages.some((p) => p.accountingSource === "live-mikrotik");
    const hasUnavailable = packages.some((p) => p.accountingSource === "unavailable");
    const accountingStatus = hasUnavailable || syncState.available === false
      ? "unavailable"
      : hasLive
        ? "live"
        : "recorded";

    return {
      activePackage,
      activePackageCount: activePackages.length,
      totalPackageCount: packages.length,
      totals: {
        dataLimitBytes: totals.hasAnyLimit ? totals.totalPurchasedBytes : null,
        downloadBytes: totals.totalDownloadBytes,
        uploadBytes: totals.totalUploadBytes,
        totalBytes: totals.totalConsumedBytes,
        remainingBytes,
        percentUsed: totals.hasAnyLimit && totals.totalPurchasedBytes > 0
          ? Math.min(100, Math.round((totals.totalConsumedBytes / totals.totalPurchasedBytes) * 1000) / 10)
          : null,
      },
      session: {
        active: liveSessions.length > 0 || Boolean(activePackage?.sessionActive),
        activeCount: liveSessions.length,
        routerName: activePackage?.routerName || null,
        routerLocation: activePackage?.routerLocation || null,
        lastConnectedAt: activePackage?.lastConnectedAt || liveSessions[0]?.startedAt || null,
      },
      accounting: {
        status: accountingStatus,
        lastSyncAt: latestSync || syncState.lastSuccessAt || null,
        error: activePackage?.lastAccountingError || (accountingStatus === "unavailable" ? syncState.lastError : null),
      },
      notificationsUnreadCount: (
        await effectiveStore.listCustomerNotifications(customerId, { limit: 100 })
      ).filter((n) => !n.readAt).length,
    };
  }

  async function getCustomerUsageSeries(
    customerId,
    { granularity = "daily", from = null, to = null, accountId = null } = {},
    now = nowFn(),
  ) {
    let bucketType = "daily";
    let defaultFrom;
    const endDate = to ? new Date(to) : new Date(now);
    if (Number.isNaN(endDate.getTime())) {
      throw new Error("Invalid end date.");
    }

    switch (granularity) {
      case "hourly":
        bucketType = "hourly";
        defaultFrom = new Date(endDate.getTime() - 24 * HOUR_MS);
        break;
      case "weekly":
        bucketType = "daily";
        defaultFrom = new Date(endDate.getTime() - 12 * 7 * DAY_MS);
        break;
      case "monthly":
        bucketType = "daily";
        defaultFrom = new Date(endDate.getTime() - 180 * DAY_MS);
        break;
      case "custom":
        bucketType = "daily";
        defaultFrom = new Date(endDate.getTime() - 30 * DAY_MS);
        break;
      case "daily":
      default:
        bucketType = "daily";
        defaultFrom = new Date(endDate.getTime() - 30 * DAY_MS);
        break;
    }

    const startDate = from ? new Date(from) : defaultFrom;
    if (Number.isNaN(startDate.getTime())) {
      throw new Error("Invalid start date.");
    }

    const buckets = await effectiveStore.listUsageBuckets({
      customerId,
      bucketType,
      from: bucketType === "hourly" ? floorToHour(startDate) : floorToDay(startDate),
      to: endDate,
      accountId,
    });

    // Aggregate weekly/monthly rollups from daily buckets
    const grouped = new Map();
    for (const b of buckets) {
      const d = new Date(b.bucketStart);
      let key;
      let label;
      if (granularity === "hourly") {
        key = d.toISOString();
        label = `${String(d.getUTCHours()).padStart(2, "0")}:00`;
      } else if (granularity === "weekly") {
        const weekStart = new Date(d);
        const day = weekStart.getUTCDay();
        weekStart.setUTCDate(weekStart.getUTCDate() - ((day + 6) % 7));
        weekStart.setUTCHours(0, 0, 0, 0);
        key = weekStart.toISOString();
        label = weekStart.toISOString().slice(0, 10);
      } else if (granularity === "monthly") {
        key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
        label = key;
      } else {
        key = d.toISOString().slice(0, 10);
        label = key;
      }
      const entry = grouped.get(key) ?? {
        period: key,
        label,
        downloadBytes: 0,
        uploadBytes: 0,
        totalBytes: 0,
        sampleCount: 0,
        source: b.source || "recorded",
      };
      entry.downloadBytes += toNonNegativeInt(b.downloadBytes);
      entry.uploadBytes += toNonNegativeInt(b.uploadBytes);
      entry.totalBytes += toNonNegativeInt(b.totalBytes);
      entry.sampleCount += toNonNegativeInt(b.sampleCount);
      if (b.source === "live-mikrotik") entry.source = "live-mikrotik";
      grouped.set(key, entry);
    }

    const points = [...grouped.values()].sort((a, b) => a.period.localeCompare(b.period));
    const totals = points.reduce(
      (acc, p) => {
        acc.downloadBytes += p.downloadBytes;
        acc.uploadBytes += p.uploadBytes;
        acc.totalBytes += p.totalBytes;
        return acc;
      },
      { downloadBytes: 0, uploadBytes: 0, totalBytes: 0 },
    );

    return {
      granularity,
      from: startDate.toISOString(),
      to: endDate.toISOString(),
      points,
      totals,
      hasData: points.length > 0,
    };
  }

  async function getCustomerHistory(customerId, { limit = 100 } = {}, now = nowFn()) {
    const [{ packages, transactions }, sessions, dailyBuckets] = await Promise.all([
      buildEnrichedPackages(customerId, now),
      effectiveStore.listUsageSessionsByCustomer(customerId, { limit }),
      effectiveStore.listUsageBuckets({
        customerId,
        bucketType: "daily",
        from: new Date(now.getTime() - 90 * DAY_MS),
        to: now,
      }),
    ]);

    return {
      usageByDate: dailyBuckets
        .slice()
        .reverse()
        .map((b) => ({
          date: new Date(b.bucketStart).toISOString().slice(0, 10),
          downloadBytes: toNonNegativeInt(b.downloadBytes),
          uploadBytes: toNonNegativeInt(b.uploadBytes),
          totalBytes: toNonNegativeInt(b.totalBytes),
          source: b.source || "recorded",
        })),
      sessions: sessions.map((s) => ({
        id: String(s._id ?? s.id),
        protocol: s.protocol || "hotspot",
        maskedVoucherRef: maskVoucherReference(s.usernameReference || ""),
        startedAt: s.startedAt,
        lastSeenAt: s.lastSeenAt,
        endedAt: s.endedAt || null,
        active: Boolean(s.active),
        downloadBytes: toNonNegativeInt(s.totalDownloadBytes),
        uploadBytes: toNonNegativeInt(s.totalUploadBytes),
        totalBytes: toNonNegativeInt(s.totalBytes),
        source: s.source || "recorded",
        discrepancyDetected: Boolean(s.discrepancyDetected),
      })),
      purchases: transactions.map((t) => ({
        id: String(t._id ?? t.id),
        reference: t.reference,
        packageName: t.packageSnapshot?.name || "Wi-Fi Package",
        amountPesewas: t.amountPesewas,
        currency: t.currency || "GHS",
        status: t.status,
        activationStatus: t.activationStatus,
        createdAt: t.createdAt,
        dataLimitBytes: t.packageSnapshot?.dataLimitBytes ?? null,
      })),
      packages,
    };
  }

  async function listNotifications(customerId, language = "en") {
    const lang = normalizeLanguage(language);
    const items = await effectiveStore.listCustomerNotifications(customerId, { limit: 50 });
    return items.map((item) => ({
      id: String(item._id ?? item.id),
      type: item.type,
      severity: item.severity || "info",
      title: lang === "fr" ? item.titleFr : item.titleEn,
      message: lang === "fr" ? item.messageFr : item.messageEn,
      titleEn: item.titleEn,
      titleFr: item.titleFr,
      messageEn: item.messageEn,
      messageFr: item.messageFr,
      read: Boolean(item.readAt),
      readAt: item.readAt || null,
      createdAt: item.createdAt,
    }));
  }

  async function getAdminCustomerUsage(customerId, now = nowFn()) {
    const [overview, history] = await Promise.all([
      getCustomerOverview(customerId, now),
      getCustomerHistory(customerId, { limit: 100 }, now),
    ]);
    return {
      overview,
      packages: history.packages,
      usageByDate: history.usageByDate,
      sessions: history.sessions,
      discrepancies: history.sessions.filter((s) => s.discrepancyDetected),
    };
  }

  async function getAdminAccountingStatus() {
    const [health, discrepantSessions] = await Promise.all([
      effectiveStore.countAccountingHealth(),
      effectiveStore.listDiscrepantSessions(30),
    ]);
    return {
      sync: {
        lastRunAt: syncState.lastRunAt,
        lastSuccessAt: syncState.lastSuccessAt,
        lastError: syncState.lastError,
        available: syncState.available,
      },
      health,
      discrepancies: discrepantSessions.map((s) => ({
        id: String(s._id ?? s.id),
        customerId: s.customerId ? String(s.customerId) : null,
        usernameReference: s.usernameReference,
        protocol: s.protocol,
        reason: s.discrepancyReason || "counter_reset",
        totalBytes: toNonNegativeInt(s.totalBytes),
        lastSeenAt: s.lastSeenAt,
      })),
    };
  }

  function startWorker({ intervalMs = 60_000 } = {}) {
    let running = false;
    const run = async () => {
      if (running) return;
      running = true;
      try {
        await syncFromLiveRouter();
      } finally {
        running = false;
      }
    };
    void run();
    const timer = setInterval(run, intervalMs);
    if (typeof timer.unref === "function") timer.unref();
    return timer;
  }

  return {
    notifyCustomer,
    evaluateAccountAlerts,
    reconcileRouterSessions,
    markAccountingUnavailable,
    syncFromLiveRouter,
    buildEnrichedPackages,
    getCustomerOverview,
    getCustomerUsageSeries,
    getCustomerHistory,
    listNotifications,
    markNotificationRead: (customerId, id) => effectiveStore.markNotificationRead(customerId, id, nowFn()),
    markAllNotificationsRead: (customerId) => effectiveStore.markAllNotificationsRead(customerId, nowFn()),
    getAdminCustomerUsage,
    getAdminAccountingStatus,
    startWorker,
    store: effectiveStore,
  };
}
