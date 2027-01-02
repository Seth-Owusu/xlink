import crypto from "node:crypto";
import {
  buildAutomatedSms,
  DEFAULT_SMS_RULES,
  estimateSmsSegments,
  mergeSmsTemplates,
  normalizeGhanaPhone,
  normalizeLanguage,
  renderSmsTemplate,
} from "./smsTemplates.js";

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BATCH_CHUNK_SIZE = 10;
const DEFAULT_BATCH_DELAY_MS = 120;

function isTransientSmsError(error) {
  const message = String(error?.message || "").toLowerCase();
  return (
    message.includes("request failed") ||
    message.includes("timeout") ||
    message.includes("timed out") ||
    message.includes("network") ||
    message.includes("econnreset") ||
    message.includes("fetch failed")
  );
}

function sanitizeIdempotencyKey(value, prefix = "sms") {
  if (typeof value === "string" && /^[\x21-\x7e]{1,128}$/.test(value.trim())) {
    return value.trim();
  }
  const digest = crypto.randomBytes(12).toString("hex");
  return `${prefix}-${digest}`.slice(0, 128);
}

function serializeSmsMessage(doc) {
  return {
    id: String(doc._id || doc.id),
    recipientPhone: doc.recipientPhone,
    customerId: doc.customerId ? String(doc.customerId) : null,
    customerName: doc.customerName || "",
    message: doc.message,
    language: doc.language || "en",
    templateKey: doc.templateKey || "",
    category: doc.category || "custom",
    source: doc.source || "individual",
    batchId: doc.batchId || null,
    reference: doc.reference || null,
    status: doc.status || "queued",
    provider: doc.provider || "moolre",
    providerReference: doc.providerReference || null,
    deliveryConfirmationSupported: false,
    failureReason: doc.failureReason || "",
    attemptCount: Number(doc.attemptCount) || 0,
    attempts: Array.isArray(doc.attempts) ? doc.attempts : [],
    costAmount: typeof doc.costAmount === "number" ? doc.costAmount : null,
    costCurrency: doc.costCurrency || null,
    sentByEmail: doc.sentByEmail || "",
    sentAt: doc.sentAt instanceof Date ? doc.sentAt.toISOString() : doc.sentAt || null,
    createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : doc.createdAt || new Date().toISOString(),
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createSmsService({
  smsSender = undefined,
  SmsMessageModel = null,
  SmsBatchModel = null,
  devStorage = null,
  notificationService = null,
  getSettings = null,
  senderIdConfigured = Boolean(process.env.MOOLRE_SMS_SENDER_ID?.trim()),
  vasKeyConfigured = Boolean(process.env.MOOLRE_SMS_VAS_KEY?.trim()),
  maxRetries = DEFAULT_MAX_RETRIES,
  retryDelayMs = 250,
  batchChunkSize = DEFAULT_BATCH_CHUNK_SIZE,
  batchDelayMs = DEFAULT_BATCH_DELAY_MS,
  logger = console,
} = {}) {
  const inflightKeys = new Set();
  const balanceCacheTtlMs = 60_000;
  let cachedBalance = null;
  let cachedBalanceAt = 0;

  async function resolveSettings() {
    if (typeof getSettings === "function") {
      try {
        return await getSettings();
      } catch {
        return null;
      }
    }
    return null;
  }

  function isBalanceCheckSupported() {
    return Boolean(smsSender && typeof smsSender.getBalance === "function");
  }

  function getProviderStatus() {
    const configured = Boolean(smsSender);
    const balanceCheckSupported = isBalanceCheckSupported();
    const limitations = [
      "Moolre /open/sms/send confirms request acceptance (SMS01), not handset delivery confirmation.",
      "Per-message cost is not returned by the current Moolre send endpoint.",
    ];
    if (!balanceCheckSupported) {
      limitations.push(
        configured
          ? "Live SMS balance check is not supported by the current SMS adapter."
          : "Live SMS bundle balance is unavailable until MOOLRE_SMS_VAS_KEY and MOOLRE_SMS_SENDER_ID are configured.",
      );
    }
    return {
      provider: "moolre",
      configured,
      status: configured ? "configured" : "not_configured",
      vasKeyConfigured: configured ? true : vasKeyConfigured,
      senderIdConfigured: configured ? true : senderIdConfigured,
      deliveryConfirmationSupported: false,
      balanceCheckSupported,
      costReportingSupported: false,
      limitations,
    };
  }

  async function getBalance({ force = false } = {}) {
    const configured = Boolean(smsSender);
    const supported = isBalanceCheckSupported();
    if (!configured) {
      return {
        available: false,
        supported: false,
        configured: false,
        status: "not_configured",
        balance: null,
        unit: "credits",
        checkedAt: new Date().toISOString(),
        error: "Set MOOLRE_SMS_VAS_KEY and MOOLRE_SMS_SENDER_ID on the server to view your live SMS bundle.",
      };
    }
    if (!supported) {
      return {
        available: false,
        supported: false,
        configured: true,
        status: "unsupported",
        balance: null,
        unit: "credits",
        checkedAt: new Date().toISOString(),
        error: "Live SMS bundle balance is not supported by the active SMS adapter.",
      };
    }

    const now = Date.now();
    if (!force && cachedBalance && now - cachedBalanceAt < balanceCacheTtlMs) {
      return cachedBalance;
    }

    try {
      const result = await smsSender.getBalance();
      const snapshot = {
        available: true,
        supported: true,
        configured: true,
        status: "ok",
        balance: Number(result.balance),
        unit: result.unit || "credits",
        checkedAt: result.checkedAt || new Date().toISOString(),
        error: null,
      };
      cachedBalance = snapshot;
      cachedBalanceAt = now;
      return snapshot;
    } catch {
      return {
        available: false,
        supported: true,
        configured: true,
        status: "error",
        balance: null,
        unit: "credits",
        checkedAt: new Date().toISOString(),
        error: "Unable to fetch live SMS bundle balance from Moolre.",
      };
    }
  }

  async function findByIdempotencyKey(idempotencyKey) {
    if (!idempotencyKey) return null;
    if (SmsMessageModel) {
      return SmsMessageModel.findOne({ idempotencyKey }).lean();
    }
    if (devStorage) {
      return devStorage.smsMessages.find((item) => item.idempotencyKey === idempotencyKey) || null;
    }
    return null;
  }

  async function findBatchByIdempotencyKey(idempotencyKey) {
    if (!idempotencyKey) return null;
    if (SmsBatchModel) {
      return SmsBatchModel.findOne({ idempotencyKey }).lean();
    }
    if (devStorage) {
      return devStorage.smsBatches.find((item) => item.idempotencyKey === idempotencyKey) || null;
    }
    return null;
  }

  async function createRecord(data) {
    if (SmsMessageModel) {
      const created = await SmsMessageModel.create(data);
      return created.toObject ? created.toObject() : created;
    }
    if (devStorage) {
      const record = {
        id: `sms-${crypto.randomUUID()}`,
        ...data,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      devStorage.smsMessages.unshift(record);
      if (devStorage.smsMessages.length > 2000) {
        devStorage.smsMessages.length = 2000;
      }
      return record;
    }
    return {
      id: `sms-${crypto.randomUUID()}`,
      ...data,
      createdAt: new Date().toISOString(),
    };
  }

  async function updateRecord(record, patch) {
    Object.assign(record, patch, { updatedAt: new Date().toISOString() });
    if (SmsMessageModel && record._id) {
      await SmsMessageModel.updateOne({ _id: record._id }, { $set: patch });
    }
    return record;
  }

  async function sendSingle({
    to,
    message,
    logMessage = null,
    language = "en",
    customerId = null,
    customerName = "",
    templateKey = "",
    category = "custom",
    source = "individual",
    batchId = null,
    reference = null,
    idempotencyKey = undefined,
    sentBy = null,
    sentByEmail = "",
    skipNotifyOnFailure = false,
  }) {
    const normalizedPhone = normalizeGhanaPhone(to);
    if (!normalizedPhone) {
      const err = new Error("Enter a valid Ghanaian phone number (e.g. 0240000000 or +233240000000).");
      err.status = 400;
      throw err;
    }

    const cleanMessage = typeof message === "string" ? message.trim() : "";
    if (!cleanMessage || cleanMessage.length > 1000) {
      const err = new Error("SMS message must be between 1 and 1000 characters.");
      err.status = 400;
      throw err;
    }

    const storedMessage = typeof logMessage === "string" && logMessage.trim()
      ? logMessage.trim().slice(0, 1000)
      : cleanMessage;

    const lang = normalizeLanguage(language);
    const key = sanitizeIdempotencyKey(idempotencyKey, source);

    if (inflightKeys.has(key)) {
      const existing = await findByIdempotencyKey(key);
      if (existing) return { duplicate: true, record: serializeSmsMessage(existing) };
      const err = new Error("This SMS request is already being processed.");
      err.status = 409;
      throw err;
    }

    const existing = await findByIdempotencyKey(key);
    if (existing) {
      return { duplicate: true, record: serializeSmsMessage(existing) };
    }

    inflightKeys.add(key);
    try {
      const record = await createRecord({
        recipientPhone: normalizedPhone,
        customerId: customerId || null,
        customerName: typeof customerName === "string" ? customerName.trim().slice(0, 120) : "",
        message: storedMessage,
        language: lang,
        templateKey: typeof templateKey === "string" ? templateKey.trim().slice(0, 80) : "",
        category: typeof category === "string" ? category.trim().slice(0, 60) : "custom",
        source: ["individual", "bulk", "automated"].includes(source) ? source : "individual",
        batchId: batchId || null,
        reference: reference || null,
        idempotencyKey: key,
        status: smsSender ? "queued" : "not_configured",
        provider: "moolre",
        providerReference: null,
        deliveryConfirmationSupported: false,
        failureReason: smsSender ? "" : "Moolre SMS credentials (MOOLRE_SMS_VAS_KEY and MOOLRE_SMS_SENDER_ID) are not configured.",
        attempts: [],
        attemptCount: 0,
        costAmount: null,
        costCurrency: null,
        sentBy: sentBy || null,
        sentByEmail: typeof sentByEmail === "string" ? sentByEmail.trim().slice(0, 180) : "",
        sentAt: null,
      });

      if (!smsSender) {
        await updateRecord(record, {
          status: "not_configured",
          attempts: [
            {
              attemptNumber: 1,
              timestamp: new Date(),
              status: "not_configured",
              error: "Moolre SMS provider is not configured on this server.",
            },
          ],
          attemptCount: 1,
        });
        return { duplicate: false, record: serializeSmsMessage(record) };
      }

      const attempts = [];
      let sent = false;
      let lastError = "";
      let providerRef = key;

      for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
        try {
          const result = await smsSender.send({
            to: normalizedPhone,
            message: cleanMessage,
            idempotencyKey: key,
          });
          if (result && typeof result.providerReference === "string" && result.providerReference.trim()) {
            providerRef = result.providerReference.trim().slice(0, 128);
          }
          attempts.push({
            attemptNumber: attempt,
            timestamp: new Date(),
            status: "sent",
            error: "",
          });
          sent = true;
          break;
        } catch (error) {
          lastError = typeof error?.message === "string" && error.message.trim()
            ? error.message.trim().slice(0, 300)
            : "SMS provider request failed.";
          attempts.push({
            attemptNumber: attempt,
            timestamp: new Date(),
            status: "failed",
            error: lastError,
          });
          if (!isTransientSmsError(error) || attempt > maxRetries) {
            break;
          }
          if (retryDelayMs > 0) {
            await delay(retryDelayMs * attempt);
          }
        }
      }

      await updateRecord(record, {
        status: sent ? "sent" : "failed",
        providerReference: sent ? providerRef : null,
        failureReason: sent ? "" : lastError,
        attempts,
        attemptCount: attempts.length,
        sentAt: sent ? new Date() : null,
      });

      if (!sent && !skipNotifyOnFailure && notificationService) {
        await notificationService.create({
          type: "sms_failed",
          severity: "medium",
          title: "SMS delivery failed",
          message: `Could not send ${lang.toUpperCase()} SMS to ${normalizedPhone}. ${lastError || "Provider rejected request."}`,
          link: "/admin/sms?tab=history",
          metadata: { recipientPhone: normalizedPhone, language: lang, category, source, reference },
          recipientRoles: ["owner", "administrator"],
          dedupeKey: `sms-failed-${key}`,
        });
      }

      return { duplicate: false, record: serializeSmsMessage(record) };
    } finally {
      inflightKeys.delete(key);
    }
  }

  async function sendAutomated({
    ruleKey,
    templateKey,
    to,
    language = "en",
    variables = {},
    logVariables = null,
    customerId = null,
    customerName = "",
    reference = null,
    idempotencyKey,
    skipNotifyOnFailure = false,
  }) {
    const settings = await resolveSettings();
    const rules = { ...DEFAULT_SMS_RULES, ...(settings?.smsRules || {}) };
    if (ruleKey && rules[ruleKey] === false) {
      return { skipped: true, reason: "rule_disabled" };
    }

    const message = buildAutomatedSms({
      templates: settings?.smsTemplates,
      key: templateKey,
      language,
      variables: {
        brand: settings?.portalName || settings?.businessName || "XLINK HOTSPOT",
        ...variables,
      },
    });
    if (!message) {
      return { skipped: true, reason: "empty_template" };
    }

    const logMessage = logVariables
      ? buildAutomatedSms({
          templates: settings?.smsTemplates,
          key: templateKey,
          language,
          variables: {
            brand: settings?.portalName || settings?.businessName || "XLINK HOTSPOT",
            ...logVariables,
          },
        })
      : null;

    return sendSingle({
      to,
      message,
      logMessage,
      language,
      customerId,
      customerName,
      templateKey,
      category: templateKey,
      source: "automated",
      reference,
      idempotencyKey,
      skipNotifyOnFailure,
    });
  }

  async function sendBulk({
    recipients,
    languageMode = "customer",
    templateKey = "",
    messageEn = "",
    messageFr = "",
    filters = {},
    idempotencyKey,
    createdBy = null,
    createdByEmail = "",
  }) {
    if (!Array.isArray(recipients) || recipients.length === 0) {
      const err = new Error("Select at least one customer with a valid phone number.");
      err.status = 400;
      throw err;
    }

    const key = sanitizeIdempotencyKey(idempotencyKey, "bulk");
    const existingBatch = await findBatchByIdempotencyKey(key);
    if (existingBatch) {
      return { duplicate: true, batch: existingBatch };
    }

    const settings = await resolveSettings();
    const brand = settings?.portalName || settings?.businessName || "XLINK HOTSPOT";
    const templates = mergeSmsTemplates(settings?.smsTemplates);
    const chosenTemplate = templateKey ? templates.find((t) => t.key === templateKey) : null;

    const batchId = `batch-${crypto.randomBytes(6).toString("hex")}`;
    const seenPhones = new Set();
    const uniqueRecipients = [];
    for (const recipient of recipients) {
      const normalized = normalizeGhanaPhone(recipient.phoneNumber || recipient.phone);
      if (!normalized || seenPhones.has(normalized)) continue;
      seenPhones.add(normalized);
      uniqueRecipients.push({ ...recipient, phoneNumber: normalized });
    }

    if (uniqueRecipients.length === 0) {
      const err = new Error("No recipients have valid Ghanaian phone numbers.");
      err.status = 400;
      throw err;
    }

    const batchDoc = {
      batchId,
      idempotencyKey: key,
      filters,
      languageMode: ["customer", "en", "fr"].includes(languageMode) ? languageMode : "customer",
      templateKey: templateKey || "",
      messageEn: typeof messageEn === "string" ? messageEn.trim().slice(0, 1000) : "",
      messageFr: typeof messageFr === "string" ? messageFr.trim().slice(0, 1000) : "",
      recipientCount: uniqueRecipients.length,
      queuedCount: uniqueRecipients.length,
      sentCount: 0,
      failedCount: 0,
      notConfiguredCount: 0,
      status: "processing",
      createdBy: createdBy || null,
      createdByEmail: typeof createdByEmail === "string" ? createdByEmail.trim().slice(0, 180) : "",
      completedAt: null,
    };

    let storedBatch = batchDoc;
    if (SmsBatchModel) {
      try {
        const created = await SmsBatchModel.create(batchDoc);
        storedBatch = created.toObject ? created.toObject() : created;
      } catch (error) {
        if (error?.code === 11000) {
          const retryExisting = await findBatchByIdempotencyKey(key);
          if (retryExisting) return { duplicate: true, batch: retryExisting };
        }
        throw error;
      }
    } else if (devStorage) {
      storedBatch = { ...batchDoc, id: batchId, createdAt: new Date().toISOString() };
      devStorage.smsBatches.unshift(storedBatch);
    }

    let sentCount = 0;
    let failedCount = 0;
    let notConfiguredCount = 0;
    const results = [];

    for (let i = 0; i < uniqueRecipients.length; i += batchChunkSize) {
      const chunk = uniqueRecipients.slice(i, i + batchChunkSize);
      const chunkResults = await Promise.all(
        chunk.map(async (recipient) => {
          const targetLang =
            batchDoc.languageMode === "customer"
              ? normalizeLanguage(recipient.preferredLanguage)
              : batchDoc.languageMode;
          const rawTemplate =
            targetLang === "fr"
              ? (batchDoc.messageFr || batchDoc.messageEn || chosenTemplate?.fr || chosenTemplate?.en || "")
              : (batchDoc.messageEn || batchDoc.messageFr || chosenTemplate?.en || chosenTemplate?.fr || "");
          const rendered = renderSmsTemplate(rawTemplate, {
            brand,
            name: recipient.name || (targetLang === "fr" ? "client" : "customer"),
            phone: recipient.phoneNumber,
            packageName: recipient.latestPackageName || "",
            reference: recipient.latestReference || "",
            expiresAt: recipient.latestExpiresAt || "",
          });
          if (!rendered) {
            return { record: { status: "failed", recipientPhone: recipient.phoneNumber, failureReason: "Empty message." } };
          }
          const recipientDigest = crypto
            .createHash("sha256")
            .update(`${key}:${recipient.phoneNumber}`)
            .digest("hex")
            .slice(0, 20);
          return sendSingle({
            to: recipient.phoneNumber,
            message: rendered,
            language: targetLang,
            customerId: recipient.id || recipient._id || null,
            customerName: recipient.name || "",
            templateKey: templateKey || "",
            category: templateKey || "bulk",
            source: "bulk",
            batchId,
            idempotencyKey: `blk-${recipientDigest}`,
            sentBy: createdBy,
            sentByEmail: createdByEmail,
            skipNotifyOnFailure: true,
          });
        }),
      );

      for (const item of chunkResults) {
        results.push(item.record);
        if (item.record.status === "sent") sentCount += 1;
        else if (item.record.status === "not_configured") notConfiguredCount += 1;
        else failedCount += 1;
      }

      if (i + batchChunkSize < uniqueRecipients.length && batchDelayMs > 0) {
        await delay(batchDelayMs);
      }
    }

    let finalStatus = "completed";
    if (notConfiguredCount === uniqueRecipients.length) finalStatus = "not_configured";
    else if (failedCount === uniqueRecipients.length) finalStatus = "failed";
    else if (failedCount > 0 || notConfiguredCount > 0) finalStatus = "partial";

    const updatePatch = {
      queuedCount: 0,
      sentCount,
      failedCount,
      notConfiguredCount,
      status: finalStatus,
      completedAt: new Date(),
    };
    Object.assign(storedBatch, updatePatch);
    if (SmsBatchModel && storedBatch._id) {
      await SmsBatchModel.updateOne({ _id: storedBatch._id }, { $set: updatePatch });
    }

    if (failedCount > 0 && notificationService) {
      await notificationService.create({
        type: "sms_failed",
        severity: "medium",
        title: "Bulk SMS had failed recipients",
        message: `Batch ${batchId}: ${sentCount} accepted, ${failedCount} failed, ${notConfiguredCount} unconfigured out of ${uniqueRecipients.length} recipients.`,
        link: "/admin/sms?tab=history",
        metadata: { batchId, sentCount, failedCount, notConfiguredCount },
        recipientRoles: ["owner", "administrator"],
        dedupeKey: `bulk-sms-failed-${batchId}`,
      });
    }

    return {
      duplicate: false,
      batch: {
        ...storedBatch,
        completedAt: storedBatch.completedAt instanceof Date ? storedBatch.completedAt.toISOString() : storedBatch.completedAt,
      },
      results: results.slice(0, 200),
    };
  }

  async function listHistory({ search = "", status = "all", language = "all", source = "all", limit = 100, page = 1 } = {}) {
    const cleanLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const cleanPage = Math.max(Number(page) || 1, 1);
    const skip = (cleanPage - 1) * cleanLimit;
    const queryText = typeof search === "string" ? search.trim().toLowerCase() : "";

    let items = [];
    let total = 0;

    if (SmsMessageModel) {
      const filter = {};
      if (["queued", "sent", "delivered", "failed", "not_configured"].includes(status)) filter.status = status;
      if (["en", "fr"].includes(language)) filter.language = language;
      if (["individual", "bulk", "automated"].includes(source)) filter.source = source;
      if (queryText) {
        const escaped = queryText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const regex = new RegExp(escaped, "i");
        filter.$or = [
          { recipientPhone: regex },
          { customerName: regex },
          { message: regex },
          { providerReference: regex },
          { reference: regex },
        ];
      }
      total = await SmsMessageModel.countDocuments(filter);
      const docs = await SmsMessageModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(cleanLimit).lean();
      items = docs.map(serializeSmsMessage);
    } else if (devStorage) {
      const filtered = devStorage.smsMessages.filter((item) => {
        if (["queued", "sent", "delivered", "failed", "not_configured"].includes(status) && item.status !== status) return false;
        if (["en", "fr"].includes(language) && item.language !== language) return false;
        if (["individual", "bulk", "automated"].includes(source) && item.source !== source) return false;
        if (queryText) {
          const hay = [
            item.recipientPhone,
            item.customerName,
            item.message,
            item.providerReference,
            item.reference,
          ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
          if (!hay.includes(queryText)) return false;
        }
        return true;
      });
      total = filtered.length;
      items = filtered.slice(skip, skip + cleanLimit).map(serializeSmsMessage);
    }

    return {
      items,
      total,
      page: cleanPage,
      limit: cleanLimit,
      pages: Math.max(1, Math.ceil(total / cleanLimit)),
    };
  }

  async function getUsageStats() {
    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);
    const startOfMonth = new Date(Date.UTC(startOfDay.getUTCFullYear(), startOfDay.getUTCMonth(), 1));

    let all = [];
    if (SmsMessageModel) {
      all = await SmsMessageModel.find({}, { status: 1, language: 1, source: 1, createdAt: 1, costAmount: 1, message: 1 }).lean();
    } else if (devStorage) {
      all = devStorage.smsMessages;
    }

    const stats = {
      total: all.length,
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
      balanceSupported: isBalanceCheckSupported(),
      costReportingSupported: false,
    };

    let costSum = 0;
    let hasKnownCost = false;

    for (const item of all) {
      if (item.status === "sent") stats.sent += 1;
      else if (item.status === "delivered") stats.delivered += 1;
      else if (item.status === "failed") stats.failed += 1;
      else if (item.status === "not_configured") stats.notConfigured += 1;
      else stats.queued += 1;

      if (item.language === "fr") stats.byLanguage.fr += 1;
      else stats.byLanguage.en += 1;

      if (item.source === "bulk") stats.bySource.bulk += 1;
      else if (item.source === "automated") stats.bySource.automated += 1;
      else stats.bySource.individual += 1;

      const created = item.createdAt instanceof Date ? item.createdAt : new Date(item.createdAt);
      if (!Number.isNaN(created.getTime())) {
        if (created >= startOfDay) stats.todayCount += 1;
        if (created >= startOfMonth) stats.monthCount += 1;
      }

      stats.estimatedSegments += estimateSmsSegments(item.message || "").segments;
      if (typeof item.costAmount === "number" && Number.isFinite(item.costAmount)) {
        costSum += item.costAmount;
        hasKnownCost = true;
      }
    }

    if (hasKnownCost) {
      stats.totalKnownCost = Number(costSum.toFixed(2));
    }

    return stats;
  }

  return {
    getProviderStatus,
    getBalance,
    sendSingle,
    sendAutomated,
    sendBulk,
    listHistory,
    getUsageStats,
  };
}
