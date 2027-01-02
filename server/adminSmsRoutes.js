import express from "express";
import mongoose from "mongoose";
import { AuditLog } from "./models/AuditLog.js";
import { Customer } from "./models/Customer.js";
import { HotspotAccount } from "./models/HotspotAccount.js";
import { SiteSettings } from "./models/SiteSettings.js";
import { Transaction } from "./models/Transaction.js";
import { HttpError } from "./errors.js";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  DEFAULT_SMS_PERMISSIONS,
  DEFAULT_SMS_RULES,
  mergeSmsTemplates,
  normalizeGhanaPhone,
  normalizeLanguage,
} from "./smsTemplates.js";

function requireSmsSendPermission(admin, permissions, { bulk = false } = {}) {
  const role = admin?.role;
  if (role === "owner") return;
  const effective = { ...DEFAULT_SMS_PERMISSIONS, ...(permissions || {}) };
  if (bulk && !effective.allowBulkSend) {
    throw new HttpError(403, "Bulk SMS sending is restricted to the owner.");
  }
  if (role === "administrator" && !effective.allowAdministratorSend) {
    throw new HttpError(403, "SMS sending is currently disabled for administrators.");
  }
  if (role === "support" && !effective.allowSupportSend) {
    throw new HttpError(403, "Support accounts do not have permission to send SMS.");
  }
  if (!["owner", "administrator", "support"].includes(role)) {
    throw new HttpError(403, "You do not have permission to send SMS.");
  }
}

export function validateSmsAndLanguageSettings(body) {
  if (body.defaultLanguage !== undefined && !["en", "fr"].includes(body.defaultLanguage)) {
    throw new HttpError(400, "Default language must be 'en' or 'fr'.");
  }
  if (body.supportedLanguages !== undefined) {
    if (
      !Array.isArray(body.supportedLanguages) ||
      body.supportedLanguages.length === 0 ||
      body.supportedLanguages.some((lang) => !["en", "fr"].includes(lang))
    ) {
      throw new HttpError(400, "Supported languages must contain 'en' and/or 'fr'.");
    }
  }
  if (body.smsPermissions !== undefined) {
    const perms = body.smsPermissions;
    const allowed = new Set(["allowAdministratorSend", "allowSupportSend", "allowBulkSend"]);
    if (
      typeof perms !== "object" ||
      perms === null ||
      Array.isArray(perms) ||
      Object.keys(perms).some((key) => !allowed.has(key) || typeof perms[key] !== "boolean")
    ) {
      throw new HttpError(400, "Provide valid SMS permission toggles.");
    }
  }
  if (body.smsRules !== undefined) {
    const rules = body.smsRules;
    const allowed = new Set(Object.keys(DEFAULT_SMS_RULES));
    if (
      typeof rules !== "object" ||
      rules === null ||
      Array.isArray(rules) ||
      Object.keys(rules).some((key) => !allowed.has(key) || typeof rules[key] !== "boolean")
    ) {
      throw new HttpError(400, "Provide valid automated SMS rule toggles.");
    }
  }
  if (body.notificationPreferences !== undefined) {
    const prefs = body.notificationPreferences;
    const boolKeys = new Set([
      "paymentSuccess",
      "paymentFailed",
      "customerNew",
      "voucherGenerated",
      "voucherLow",
      "routerOnline",
      "routerOffline",
      "gatewayDisconnected",
      "routerConnectionFailed",
      "subscriptionExpiry",
      "smsFailed",
      "systemErrors",
    ]);
    const numericLimits = {
      lowVoucherThreshold: [1, 1000],
      lowSmsBalanceThreshold: [0, 100000],
      expiryReminderHours: [1, 168],
    };
    if (typeof prefs !== "object" || prefs === null || Array.isArray(prefs)) {
      throw new HttpError(400, "Provide valid notification preferences.");
    }
    for (const [key, value] of Object.entries(prefs)) {
      if (boolKeys.has(key)) {
        if (typeof value !== "boolean") {
          throw new HttpError(400, `Notification preference '${key}' must be true or false.`);
        }
      } else if (Object.prototype.hasOwnProperty.call(numericLimits, key)) {
        const [min, max] = numericLimits[key];
        if (!Number.isSafeInteger(value) || value < min || value > max) {
          throw new HttpError(400, `${key} must be an integer between ${min} and ${max}.`);
        }
      } else {
        throw new HttpError(400, `Unsupported notification preference '${key}'.`);
      }
    }
  }
  if (body.smsTemplates !== undefined) {
    if (!Array.isArray(body.smsTemplates) || body.smsTemplates.length > 50) {
      throw new HttpError(400, "SMS templates must be an array.");
    }
    for (const template of body.smsTemplates) {
      if (
        typeof template !== "object" ||
        template === null ||
        typeof template.key !== "string" ||
        template.key.trim().length < 1 ||
        template.key.length > 80 ||
        typeof template.en !== "string" ||
        template.en.trim().length < 1 ||
        template.en.length > 1000 ||
        typeof template.fr !== "string" ||
        template.fr.trim().length < 1 ||
        template.fr.length > 1000
      ) {
        throw new HttpError(400, "Each SMS template must include a key, English text, and French text (up to 1000 chars).");
      }
    }
  }
}

export function mountAdminSmsAndNotificationRoutes({
  router,
  isDbReady,
  devStorage,
  smsService,
  notificationService,
  getSettings,
  saveSettingsPatch,
  auditRepository,
}) {
  async function loadCurrentSettings() {
    if (typeof getSettings === "function") return getSettings();
    if (!isDbReady() && devStorage?.devData) {
      return devStorage.devData.getSettings().settings;
    }
    const doc = await SiteSettings.findOne({ key: "default" }).lean();
    return doc || {};
  }

  async function listEnrichedCustomers({
    search = "",
    subscription = "all",
    packageId = "",
    paymentStatus = "all",
    language = "all",
    ids = null,
  } = {}) {
    let rows = [];
    if (!isDbReady() && devStorage?.devData) {
      const { customers } = devStorage.devData.getCustomers();
      rows = customers.map((customer) => ({
        id: String(customer.id),
        phoneNumber: customer.phoneNumber || "",
        name: customer.name || "",
        preferredLanguage: normalizeLanguage(customer.preferredLanguage),
        status: customer.status || "active",
        activeSessions: Number(customer.activeSessions) || 0,
        purchaseCount: Number(customer.purchaseCount) || 0,
        hasPaid: Boolean(customer.hasPaid || customer.purchaseCount > 0),
        latestPackageId: customer.latestPackageId ? String(customer.latestPackageId) : "",
        latestPackageName: customer.latestPackageName || "",
        latestReference: customer.latestReference || "",
        latestExpiresAt: customer.latestExpiresAt || "",
        createdAt: customer.createdAt,
      }));
    } else {
      const now = new Date();
      const customers = await Customer.find({}).sort({ createdAt: -1 }).limit(2000).lean();
      const customerIds = customers.map((c) => c._id);
      const [txList, accList] = await Promise.all([
        Transaction.find({ customerId: { $in: customerIds } })
          .sort({ createdAt: -1 })
          .select("customerId status packageId packageSnapshot reference amountPesewas createdAt")
          .lean(),
        HotspotAccount.find({ customerId: { $in: customerIds } })
          .sort({ expiresAt: -1 })
          .select("customerId accessStatus expiresAt packageName")
          .lean(),
      ]);

      const txByCustomer = new Map();
      for (const tx of txList) {
        const key = String(tx.customerId);
        if (!txByCustomer.has(key)) txByCustomer.set(key, []);
        txByCustomer.get(key).push(tx);
      }
      const accByCustomer = new Map();
      for (const acc of accList) {
        const key = String(acc.customerId);
        if (!accByCustomer.has(key)) accByCustomer.set(key, []);
        accByCustomer.get(key).push(acc);
      }

      rows = customers.map((customer) => {
        const key = String(customer._id);
        const customerTx = txByCustomer.get(key) || [];
        const successfulTx = customerTx.filter((t) => t.status === "success");
        const customerAcc = accByCustomer.get(key) || [];
        const activeCount = customerAcc.filter(
          (a) => a.accessStatus === "active" && a.expiresAt && new Date(a.expiresAt) > now,
        ).length;
        const latestTx = successfulTx[0] || customerTx[0] || null;
        const latestAcc = customerAcc[0] || null;
        return {
          id: key,
          phoneNumber: customer.phoneNumber || "",
          name: customer.name || "",
          preferredLanguage: normalizeLanguage(customer.preferredLanguage),
          status: customer.status || "active",
          activeSessions: activeCount,
          purchaseCount: successfulTx.length,
          hasPaid: successfulTx.length > 0,
          hasFailedPayment: customerTx.some((t) => t.status === "failed"),
          latestPackageId: latestTx?.packageId ? String(latestTx.packageId) : "",
          latestPackageName: latestTx?.packageSnapshot?.name || latestAcc?.packageName || "",
          latestReference: latestTx?.reference || "",
          latestExpiresAt: latestAcc?.expiresAt ? new Date(latestAcc.expiresAt).toISOString() : "",
          packageIds: Array.from(new Set(successfulTx.map((t) => String(t.packageId)))),
          createdAt: customer.createdAt,
        };
      });
    }

    const idSet = Array.isArray(ids) && ids.length > 0 ? new Set(ids.map(String)) : null;
    const queryText = typeof search === "string" ? search.trim().toLowerCase() : "";

    return rows.filter((row) => {
      if (!row.phoneNumber || !normalizeGhanaPhone(row.phoneNumber)) return false;
      if (idSet && !idSet.has(row.id)) return false;
      if (subscription === "active" && row.activeSessions <= 0) return false;
      if (subscription === "expired" && row.activeSessions > 0) return false;
      if (paymentStatus === "paid" && !row.hasPaid) return false;
      if (paymentStatus === "unpaid" && row.hasPaid) return false;
      if (paymentStatus === "failed" && !row.hasFailedPayment) return false;
      if (["en", "fr"].includes(language) && row.preferredLanguage !== language) return false;
      if (packageId && packageId !== "all") {
        const matchesLatest = row.latestPackageId === String(packageId);
        const matchesHistory = Array.isArray(row.packageIds) && row.packageIds.includes(String(packageId));
        if (!matchesLatest && !matchesHistory) return false;
      }
      if (queryText) {
        const hay = `${row.phoneNumber} ${row.name}`.toLowerCase();
        if (!hay.includes(queryText)) return false;
      }
      return true;
    });
  }

  // Enhanced Notification endpoints (SSE stream + per-admin read/archive/delete)
  router.get("/notifications/stream", (request, response) => {
    response.setHeader("Content-Type", "text/event-stream");
    response.setHeader("Cache-Control", "no-cache, no-transform");
    response.setHeader("Connection", "keep-alive");
    response.setHeader("X-Accel-Buffering", "no");
    if (typeof response.flushHeaders === "function") response.flushHeaders();

    let closed = false;
    const sendSnapshot = async () => {
      if (closed || !notificationService) return;
      try {
        const unreadCount = await notificationService.getUnreadCount(request.admin);
        response.write(`event: notifications\ndata: ${JSON.stringify({ unreadCount, timestamp: Date.now() })}\n\n`);
      } catch {
        // Ignore transient write errors on closed connections.
      }
    };

    void sendSnapshot();
    const unsubscribe = notificationService ? notificationService.subscribe(() => void sendSnapshot()) : () => {};
    const heartbeat = setInterval(() => {
      if (closed) return;
      try {
        response.write(": ping\n\n");
      } catch {
        closed = true;
      }
    }, 25_000);
    if (typeof heartbeat.unref === "function") heartbeat.unref();

    request.on("close", () => {
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  router.post("/notifications/mark-all-read", async (request, response, next) => {
    try {
      if (!notificationService) {
        throw new HttpError(503, "Notification service unavailable.");
      }
      const result = await notificationService.markAllRead(request.admin);
      response.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.patch("/notifications/:id/archive", async (request, response, next) => {
    try {
      if (!notificationService) {
        throw new HttpError(503, "Notification service unavailable.");
      }
      const archived = request.body?.archived !== false;
      const updated = await notificationService.archive(request.params.id, request.admin, archived);
      if (!updated) throw new HttpError(404, "Notification not found.");
      response.json({ notification: updated });
    } catch (error) {
      next(error);
    }
  });

  // SMS Status & Usage
  router.get("/sms/status", async (request, response, next) => {
    try {
      const settings = await loadCurrentSettings();
      const permissions = { ...DEFAULT_SMS_PERMISSIONS, ...(settings.smsPermissions || {}) };
      const role = request.admin.role;
      const canSendIndividual =
        role === "owner" ||
        (role === "administrator" && permissions.allowAdministratorSend) ||
        (role === "support" && permissions.allowSupportSend);
      const canSendBulk = canSendIndividual && (role === "owner" || permissions.allowBulkSend);
      const providerStatus = smsService
        ? smsService.getProviderStatus()
        : {
            provider: "moolre",
            configured: false,
            status: "not_configured",
            vasKeyConfigured: Boolean(process.env.MOOLRE_SMS_VAS_KEY?.trim()),
            senderIdConfigured: Boolean(process.env.MOOLRE_SMS_SENDER_ID?.trim()),
            deliveryConfirmationSupported: false,
            balanceCheckSupported: false,
            costReportingSupported: false,
            limitations: [
              "Moolre /open/sms/send confirms request acceptance (SMS01), not handset delivery confirmation.",
              "Live SMS balance and per-message cost are not returned by the current Moolre send endpoint.",
            ],
          };
      response.json({
        ...providerStatus,
        permissions: {
          ...permissions,
          canSendIndividual,
          canSendBulk,
          canManageTemplates: ["owner", "administrator"].includes(role),
        },
        lowSmsBalanceThreshold:
          settings.notificationPreferences?.lowSmsBalanceThreshold ??
          DEFAULT_NOTIFICATION_PREFERENCES.lowSmsBalanceThreshold,
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/sms/usage", async (_request, response, next) => {
    try {
      if (!smsService) {
        response.json({
          total: 0,
          sent: 0,
          delivered: 0,
          failed: 0,
          queued: 0,
          notConfigured: 0,
          todayCount: 0,
          monthCount: 0,
          estimatedSegments: 0,
          byLanguage: { en: 0, fr: 0 },
          bySource: { individual: 0, bulk: 0, automated: 0 },
          totalKnownCost: null,
          balanceSupported: false,
          costReportingSupported: false,
        });
        return;
      }
      response.json(await smsService.getUsageStats());
    } catch (error) {
      next(error);
    }
  });

  router.get("/sms/balance", async (request, response, next) => {
    try {
      const settings = await loadCurrentSettings();
      const threshold =
        settings.notificationPreferences?.lowSmsBalanceThreshold ??
        DEFAULT_NOTIFICATION_PREFERENCES.lowSmsBalanceThreshold;
      const force = request.query.refresh === "1" || request.query.refresh === "true";

      if (!smsService || typeof smsService.getBalance !== "function") {
        response.json({
          available: false,
          supported: false,
          configured: false,
          status: "not_configured",
          balance: null,
          unit: "credits",
          checkedAt: new Date().toISOString(),
          lowBalanceThreshold: threshold,
          isLow: false,
          error: "Set MOOLRE_SMS_VAS_KEY and MOOLRE_SMS_SENDER_ID on the server to view your live SMS bundle.",
        });
        return;
      }

      const result = await smsService.getBalance({ force });
      const isLow =
        result.available === true &&
        typeof result.balance === "number" &&
        Number.isFinite(result.balance) &&
        result.balance <= threshold;

      response.json({
        ...result,
        lowBalanceThreshold: threshold,
        isLow,
      });
    } catch (error) {
      next(error);
    }
  });

  // SMS Templates
  router.get("/sms/templates", async (_request, response, next) => {
    try {
      const settings = await loadCurrentSettings();
      response.json({ templates: mergeSmsTemplates(settings.smsTemplates) });
    } catch (error) {
      next(error);
    }
  });

  router.put("/sms/templates", async (request, response, next) => {
    try {
      if (!["owner", "administrator"].includes(request.admin.role)) {
        throw new HttpError(403, "Only owners and administrators can edit SMS templates.");
      }
      const { templates } = request.body ?? {};
      validateSmsAndLanguageSettings({ smsTemplates: templates });
      const merged = mergeSmsTemplates(templates);
      if (typeof saveSettingsPatch === "function") {
        await saveSettingsPatch({ smsTemplates: merged }, request.admin.id, request.ip);
      } else if (!isDbReady() && devStorage?.devData) {
        devStorage.devData.updateSettings({ smsTemplates: merged }, request.admin.id);
      } else {
        await SiteSettings.findOneAndUpdate(
          { key: "default" },
          { $set: { smsTemplates: merged } },
          { returnDocument: "after", upsert: true, runValidators: true, setDefaultsOnInsert: true },
        );
        await AuditLog.create({
          actorId: request.admin.id,
          action: "sms.templates.update",
          resourceType: "settings",
          resourceId: "smsTemplates",
          ipAddress: request.ip,
        });
      }
      response.json({ templates: merged });
    } catch (error) {
      next(error);
    }
  });

  // Customer search / filter for SMS hub
  router.get("/sms/customers", async (request, response, next) => {
    try {
      const { search = "", subscription = "all", packageId = "all", paymentStatus = "all", language = "all" } = request.query;
      const customers = await listEnrichedCustomers({
        search: String(search || ""),
        subscription: String(subscription || "all"),
        packageId: String(packageId || "all"),
        paymentStatus: String(paymentStatus || "all"),
        language: String(language || "all"),
      });
      response.json({ customers, count: customers.length });
    } catch (error) {
      next(error);
    }
  });

  // Send individual SMS
  router.post("/sms/send", async (request, response, next) => {
    try {
      const settings = await loadCurrentSettings();
      requireSmsSendPermission(request.admin, settings.smsPermissions, { bulk: false });
      if (!smsService) {
        throw new HttpError(503, "SMS service is not available.");
      }

      const {
        customerId = null,
        phone,
        customerName = "",
        message,
        language = "en",
        templateKey = "",
        idempotencyKey,
      } = request.body ?? {};

      let resolvedPhone = phone;
      let resolvedName = customerName;
      let resolvedLang = language;

      if (customerId && (!resolvedPhone || language === "customer")) {
        if (!isDbReady() && devStorage?.devData) {
          const detail = devStorage.devData.getCustomerDetail(String(customerId));
          if (detail?.customer) {
            resolvedPhone = resolvedPhone || detail.customer.phoneNumber;
            resolvedName = resolvedName || detail.customer.name || "";
            if (language === "customer") resolvedLang = detail.customer.preferredLanguage || "en";
          }
        } else if (mongoose.isValidObjectId(customerId)) {
          const customer = await Customer.findById(customerId).lean();
          if (customer) {
            resolvedPhone = resolvedPhone || customer.phoneNumber;
            resolvedName = resolvedName || customer.name || "";
            if (language === "customer") resolvedLang = customer.preferredLanguage || "en";
          }
        }
      }

      const finalLang = normalizeLanguage(resolvedLang === "customer" ? "en" : resolvedLang);
      const outcome = await smsService.sendSingle({
        to: resolvedPhone,
        message,
        language: finalLang,
        customerId: customerId && mongoose.isValidObjectId(customerId) ? customerId : null,
        customerName: resolvedName,
        templateKey: typeof templateKey === "string" ? templateKey : "",
        category: templateKey || "individual",
        source: "individual",
        idempotencyKey,
        sentBy: mongoose.isValidObjectId(request.admin.id) ? request.admin.id : null,
        sentByEmail: request.admin.email || "",
      });

      if (auditRepository?.create && mongoose.isValidObjectId(request.admin.id)) {
        await auditRepository.create({
          actorId: request.admin.id,
          action: "sms.send.individual",
          resourceType: "sms",
          resourceId: outcome.record.id,
          metadata: {
            recipientPhone: outcome.record.recipientPhone,
            language: outcome.record.language,
            status: outcome.record.status,
          },
          ipAddress: request.ip,
        }).catch(() => {});
      }

      if (outcome.record.status === "failed") {
        response.status(502).json({
          ...outcome,
          error: {
            status: 502,
            code: "sms_delivery_failed",
            message: outcome.record.failureReason || "Moolre did not accept the SMS request.",
          },
        });
        return;
      }

      response.status(200).json(outcome);
    } catch (error) {
      next(error);
    }
  });

  // Bulk SMS preview (counts matching recipients before confirmation)
  router.post("/sms/bulk/preview", async (request, response, next) => {
    try {
      const settings = await loadCurrentSettings();
      requireSmsSendPermission(request.admin, settings.smsPermissions, { bulk: true });
      const { filters = {}, selectedCustomerIds = [] } = request.body ?? {};
      const recipients = await listEnrichedCustomers({
        search: String(filters?.search || ""),
        subscription: String(filters?.subscription || "all"),
        packageId: String(filters?.packageId || "all"),
        paymentStatus: String(filters?.paymentStatus || "all"),
        language: String(filters?.language || "all"),
        ids: Array.isArray(selectedCustomerIds) && selectedCustomerIds.length > 0
          ? selectedCustomerIds
          : null,
      });
      response.json({
        count: recipients.length,
        enCount: recipients.filter((r) => r.preferredLanguage === "en").length,
        frCount: recipients.filter((r) => r.preferredLanguage === "fr").length,
        recipients: recipients.slice(0, 100),
      });
    } catch (error) {
      next(error);
    }
  });

  // Send Bulk SMS (requires explicit confirmed: true + idempotencyKey)
  router.post("/sms/bulk", async (request, response, next) => {
    try {
      const settings = await loadCurrentSettings();
      requireSmsSendPermission(request.admin, settings.smsPermissions, { bulk: true });
      if (!smsService) {
        throw new HttpError(503, "SMS service is not available.");
      }

      const {
        filters = {},
        selectedCustomerIds = [],
        selectAllMatching = false,
        languageMode = "customer",
        templateKey = "",
        messageEn = "",
        messageFr = "",
        confirmed = false,
        idempotencyKey,
      } = request.body ?? {};

      if (confirmed !== true) {
        throw new HttpError(400, "Confirmation is required before sending bulk SMS.");
      }
      if (!idempotencyKey || typeof idempotencyKey !== "string" || idempotencyKey.trim().length < 6) {
        throw new HttpError(400, "A unique idempotency key is required for bulk SMS.");
      }
      if (!["customer", "en", "fr"].includes(languageMode)) {
        throw new HttpError(400, "Invalid language mode.");
      }
      if (!selectAllMatching && (!Array.isArray(selectedCustomerIds) || selectedCustomerIds.length === 0)) {
        throw new HttpError(400, "Select recipients or choose all matching customers.");
      }

      const recipients = await listEnrichedCustomers({
        search: String(filters?.search || ""),
        subscription: String(filters?.subscription || "all"),
        packageId: String(filters?.packageId || "all"),
        paymentStatus: String(filters?.paymentStatus || "all"),
        language: String(filters?.language || "all"),
        ids: selectAllMatching ? null : selectedCustomerIds,
      });

      if (recipients.length === 0) {
        throw new HttpError(400, "No matching customers with valid phone numbers.");
      }
      if (recipients.length > 500) {
        throw new HttpError(400, "Bulk SMS is limited to 500 recipients per batch. Narrow your filters.");
      }

      const result = await smsService.sendBulk({
        recipients,
        languageMode,
        templateKey,
        messageEn,
        messageFr,
        filters,
        idempotencyKey: idempotencyKey.trim(),
        createdBy: mongoose.isValidObjectId(request.admin.id) ? request.admin.id : null,
        createdByEmail: request.admin.email || "",
      });

      if (auditRepository?.create && mongoose.isValidObjectId(request.admin.id)) {
        await auditRepository.create({
          actorId: request.admin.id,
          action: "sms.send.bulk",
          resourceType: "sms-batch",
          resourceId: result.batch?.batchId || idempotencyKey,
          metadata: {
            recipientCount: result.batch?.recipientCount ?? recipients.length,
            sentCount: result.batch?.sentCount ?? 0,
            failedCount: result.batch?.failedCount ?? 0,
            languageMode,
          },
          ipAddress: request.ip,
        }).catch(() => {});
      }

      response.status(200).json(result);
    } catch (error) {
      next(error);
    }
  });

  // SMS History
  router.get("/sms/history", async (request, response, next) => {
    try {
      if (!smsService) {
        response.json({ items: [], total: 0, page: 1, limit: 50, pages: 1 });
        return;
      }
      const { search = "", status = "all", language = "all", source = "all", limit = 50, page = 1 } = request.query;
      const history = await smsService.listHistory({
        search: String(search || ""),
        status: String(status || "all"),
        language: String(language || "all"),
        source: String(source || "all"),
        limit: Number(limit) || 50,
        page: Number(page) || 1,
      });
      response.json(history);
    } catch (error) {
      next(error);
    }
  });
}
