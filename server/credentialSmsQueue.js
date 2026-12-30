import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import mongoose from "mongoose";
import { CredentialSmsJob } from "./models/CredentialSmsJob.js";
import { Customer } from "./models/Customer.js";
import { buildAutomatedSms, normalizeLanguage } from "./smsTemplates.js";

const DEFAULT_MAX_ATTEMPTS = 5;
const JOB_TTL_MS = 24 * 60 * 60 * 1000;
const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 2 * 60 * 60_000];

const EPHEMERAL_FALLBACK_KEY = randomBytes(32);

function deriveKey(secret) {
  if (typeof secret === "string" && secret.length >= 16) {
    return createHash("sha256").update(secret, "utf8").digest();
  }
  return EPHEMERAL_FALLBACK_KEY;
}

function encryptPayload(payload, keyBuffer, context) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyBuffer, iv);
  cipher.setAAD(Buffer.from(String(context), "utf8"));
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

function decryptPayload(token, keyBuffer, context) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new Error("Invalid encrypted credential payload.");
  const [ivB64, tagB64, dataB64] = parts;
  const decipher = createDecipheriv("aes-256-gcm", keyBuffer, Buffer.from(ivB64, "base64url"));
  decipher.setAAD(Buffer.from(String(context), "utf8"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64url")),
    decipher.final(),
  ]);
  return JSON.parse(decrypted.toString("utf8"));
}

function sanitizeErrorMessage(error) {
  const raw = typeof error?.message === "string" ? error.message : String(error || "SMS delivery failed.");
  // Strip any accidental long token/password-like substrings
  return raw.replace(/Password\s*:\s*\S+/gi, "Password: [redacted]").slice(0, 200);
}

function createMongoCredentialSmsStore({
  JobModel = CredentialSmsJob,
  CustomerModel = Customer,
} = {}) {
  return {
    async createJob(doc) {
      const created = await JobModel.create(doc);
      return typeof created?.toObject === "function" ? created.toObject() : created;
    },
    async findJobByIdempotencyKey(idempotencyKey) {
      return JobModel.findOne({ idempotencyKey }).select("+encryptedPayload").lean();
    },
    async findDueJobs(now, limit = 20) {
      return JobModel.find({
        status: "queued",
        nextAttemptAt: { $lte: now },
        expiresAt: { $gt: now },
      })
        .select("+encryptedPayload")
        .sort({ nextAttemptAt: 1 })
        .limit(limit)
        .lean();
    },
    async claimJob(id, now) {
      return JobModel.findOneAndUpdate(
        { _id: id, status: "queued", nextAttemptAt: { $lte: now } },
        { $set: { status: "processing" } },
        { returnDocument: "after" },
      )
        .select("+encryptedPayload")
        .lean();
    },
    async updateJob(id, patch) {
      return JobModel.findByIdAndUpdate(id, { $set: patch }, { returnDocument: "after" }).lean();
    },
    async listJobsForCustomer(customerId, limit = 20) {
      if (!customerId || !mongoose.isValidObjectId(customerId)) return [];
      return JobModel.find({ customerId })
        .sort({ createdAt: -1 })
        .limit(limit)
        .lean();
    },
    async updateCustomerDelivery(customerId, patch) {
      if (!customerId || !mongoose.isValidObjectId(customerId)) return null;
      return CustomerModel.updateOne({ _id: customerId }, { $set: patch });
    },
  };
}

export function createCredentialSmsQueue({
  store = null,
  devStorage = null,
  smsService = null,
  smsSender = null,
  getSettings = null,
  encryptionKey = process.env.ACCESS_CREDENTIAL_ENCRYPTION_KEY,
  nowFn = () => new Date(),
  logger = console,
} = {}) {
  const keyBuffer = deriveKey(encryptionKey);
  const effectiveStore = store ?? devStorage?.credentialSmsStore ?? createMongoCredentialSmsStore();
  let workerTimer = null;

  async function resolveBrandAndTemplates() {
    let settings = null;
    if (typeof getSettings === "function") {
      try {
        settings = await getSettings();
      } catch {
        settings = null;
      }
    }
    return {
      brand: settings?.portalName || settings?.businessName || "XLINK HOTSPOT",
      templates: settings?.smsTemplates,
    };
  }

  function purposeToTemplate(purpose) {
    if (purpose === "password_recovery") {
      return { templateKey: "account_recovery_credentials", ruleKey: "accountRecovery" };
    }
    return { templateKey: "account_credentials", ruleKey: "accountCredentials" };
  }

  async function dispatchOnce({ recipientPhone, customerId, purpose, language, reference, idempotencyKey, username, password, attemptNumber }) {
    const lang = normalizeLanguage(language);
    const { brand, templates } = await resolveBrandAndTemplates();
    const { templateKey, ruleKey } = purposeToTemplate(purpose);
    const variables = { brand, username, password };
    const logVariables = { brand, username, password: "[hidden]" };

    if (smsService?.sendAutomated) {
      const outcome = await smsService.sendAutomated({
        ruleKey,
        templateKey,
        to: recipientPhone,
        language: lang,
        customerId,
        reference,
        idempotencyKey: `${idempotencyKey}-a${attemptNumber}`,
        variables,
        logVariables,
        skipNotifyOnFailure: true,
      });
      if (outcome?.skipped) return { status: "sent", error: "" };
      const status = outcome?.record?.status || "failed";
      if (status === "sent" || status === "delivered") {
        return { status: "sent", error: "" };
      }
      if (status === "not_configured") {
        return { status: "not_configured", error: "SMS provider is not configured." };
      }
      return { status: "failed", error: outcome?.record?.failureReason || "SMS delivery failed." };
    }

    if (smsSender?.send) {
      const text = buildAutomatedSms({ templates, key: templateKey, language: lang, variables });
      const res = await smsSender.send({
        to: recipientPhone,
        message: text,
        idempotencyKey: `${idempotencyKey}-a${attemptNumber}`,
      });
      if (res === true || res?.sent === true) {
        return { status: "sent", error: "" };
      }
      return { status: "failed", error: "SMS provider did not accept the message." };
    }

    return { status: "not_configured", error: "SMS provider is not configured." };
  }

  async function enqueueAndSend({
    customerId,
    recipientPhone,
    username,
    temporaryPassword,
    purpose = "account_setup",
    language = "en",
    reference = null,
    idempotencyKey = null,
  }) {
    const cid = customerId ? String(customerId) : null;
    if (!cid || !recipientPhone || !/^\+233\d{9}$/.test(recipientPhone) || !username || !temporaryPassword) {
      return { status: "failed", queued: false, error: "Missing recipient phone or credentials." };
    }
    const lang = normalizeLanguage(language);
    const key = idempotencyKey || `cred-${purpose}-${cid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
    const now = nowFn();
    const expiresAt = new Date(now.getTime() + JOB_TTL_MS);

    const existing = await effectiveStore.findJobByIdempotencyKey(key).catch(() => null);
    if (existing) {
      return {
        status: existing.status,
        queued: existing.status === "queued",
        jobId: String(existing._id ?? existing.id),
      };
    }

    const encryptedPayload = encryptPayload(
      { username, password: temporaryPassword },
      keyBuffer,
      key,
    );

    const job = await effectiveStore.createJob({
      customerId: cid,
      recipientPhone,
      purpose,
      language: lang,
      reference,
      idempotencyKey: key,
      encryptedPayload,
      status: "processing",
      attempts: 1,
      maxAttempts: DEFAULT_MAX_ATTEMPTS,
      nextAttemptAt: now,
      lastError: "",
      sentAt: null,
      expiresAt,
    });
    const jobId = String(job._id ?? job.id);

    let outcome;
    try {
      outcome = await dispatchOnce({
        recipientPhone,
        customerId: cid,
        purpose,
        language: lang,
        reference,
        idempotencyKey: key,
        username,
        password: temporaryPassword,
        attemptNumber: 1,
      });
    } catch (error) {
      outcome = { status: "failed", error: sanitizeErrorMessage(error) };
    }

    if (outcome.status === "sent") {
      await effectiveStore.updateJob(jobId, {
        status: "sent",
        sentAt: now,
        lastError: "",
        // Clear encrypted payload once delivered
        encryptedPayload: encryptPayload({ redacted: true }, keyBuffer, key),
      }).catch(() => {});
      await effectiveStore.updateCustomerDelivery(cid, {
        credentialsSmsStatus: "sent",
        credentialsSmsSentAt: now,
        credentialsSmsError: "",
        credentialsSmsAttempts: 1,
      }).catch(() => {});
      return { status: "sent", queued: false, jobId };
    }

    if (outcome.status === "not_configured") {
      await effectiveStore.updateJob(jobId, {
        status: "not_configured",
        lastError: outcome.error,
      }).catch(() => {});
      await effectiveStore.updateCustomerDelivery(cid, {
        credentialsSmsStatus: "not_configured",
        credentialsSmsError: outcome.error.slice(0, 200),
        credentialsSmsAttempts: 1,
      }).catch(() => {});
      return { status: "not_configured", queued: false, jobId, error: outcome.error };
    }

    const nextAttemptAt = new Date(now.getTime() + BACKOFF_MS[0]);
    await effectiveStore.updateJob(jobId, {
      status: "queued",
      nextAttemptAt,
      lastError: outcome.error.slice(0, 240),
    }).catch(() => {});
    await effectiveStore.updateCustomerDelivery(cid, {
      credentialsSmsStatus: "queued",
      credentialsSmsError: outcome.error.slice(0, 200),
      credentialsSmsAttempts: 1,
    }).catch(() => {});
    logger.warn?.("Credential SMS queued for retry.", {
      jobId,
      purpose,
      customerId: cid,
      nextAttemptAt: nextAttemptAt.toISOString(),
    });
    return { status: "queued", queued: true, jobId, error: outcome.error };
  }

  async function processDueJobs({ limit = 20 } = {}) {
    const now = nowFn();
    const due = await effectiveStore.findDueJobs(now, limit);
    const results = { processed: 0, sent: 0, requeued: 0, failed: 0 };

    for (const candidate of due) {
      const id = String(candidate._id ?? candidate.id);
      const job = await effectiveStore.claimJob(id, now);
      if (!job) continue;
      results.processed += 1;

      if (new Date(job.expiresAt) <= now) {
        await effectiveStore.updateJob(id, { status: "expired", lastError: "Retry window expired." });
        await effectiveStore.updateCustomerDelivery(job.customerId, {
          credentialsSmsStatus: "failed",
          credentialsSmsError: "Credential SMS retry window expired.",
        });
        results.failed += 1;
        continue;
      }

      let payload;
      try {
        payload = decryptPayload(job.encryptedPayload, keyBuffer, job.idempotencyKey);
      } catch {
        await effectiveStore.updateJob(id, { status: "failed", lastError: "Encrypted payload could not be read." });
        await effectiveStore.updateCustomerDelivery(job.customerId, {
          credentialsSmsStatus: "failed",
          credentialsSmsError: "Credential SMS payload could not be decrypted.",
        });
        results.failed += 1;
        continue;
      }

      const nextAttempt = (job.attempts || 0) + 1;
      let outcome;
      try {
        outcome = await dispatchOnce({
          recipientPhone: job.recipientPhone,
          customerId: String(job.customerId),
          purpose: job.purpose,
          language: job.language,
          reference: job.reference,
          idempotencyKey: job.idempotencyKey,
          username: payload.username,
          password: payload.password,
          attemptNumber: nextAttempt,
        });
      } catch (error) {
        outcome = { status: "failed", error: sanitizeErrorMessage(error) };
      }

      if (outcome.status === "sent") {
        await effectiveStore.updateJob(id, {
          status: "sent",
          attempts: nextAttempt,
          sentAt: now,
          lastError: "",
          encryptedPayload: encryptPayload({ redacted: true }, keyBuffer, job.idempotencyKey),
        });
        await effectiveStore.updateCustomerDelivery(job.customerId, {
          credentialsSmsStatus: "sent",
          credentialsSmsSentAt: now,
          credentialsSmsError: "",
          credentialsSmsAttempts: nextAttempt,
        });
        results.sent += 1;
      } else if (outcome.status === "not_configured") {
        await effectiveStore.updateJob(id, {
          status: "not_configured",
          attempts: nextAttempt,
          lastError: outcome.error,
        });
        await effectiveStore.updateCustomerDelivery(job.customerId, {
          credentialsSmsStatus: "not_configured",
          credentialsSmsError: outcome.error.slice(0, 200),
          credentialsSmsAttempts: nextAttempt,
        });
        results.failed += 1;
      } else if (nextAttempt >= (job.maxAttempts || DEFAULT_MAX_ATTEMPTS)) {
        await effectiveStore.updateJob(id, {
          status: "failed",
          attempts: nextAttempt,
          lastError: outcome.error.slice(0, 240),
        });
        await effectiveStore.updateCustomerDelivery(job.customerId, {
          credentialsSmsStatus: "failed",
          credentialsSmsError: outcome.error.slice(0, 200),
          credentialsSmsAttempts: nextAttempt,
        });
        results.failed += 1;
      } else {
        const delayMs = BACKOFF_MS[Math.min(nextAttempt - 1, BACKOFF_MS.length - 1)];
        await effectiveStore.updateJob(id, {
          status: "queued",
          attempts: nextAttempt,
          nextAttemptAt: new Date(now.getTime() + delayMs),
          lastError: outcome.error.slice(0, 240),
        });
        await effectiveStore.updateCustomerDelivery(job.customerId, {
          credentialsSmsStatus: "queued",
          credentialsSmsError: outcome.error.slice(0, 200),
          credentialsSmsAttempts: nextAttempt,
        });
        results.requeued += 1;
      }
    }
    return results;
  }

  async function listDeliveryHistory(customerId, limit = 20) {
    const jobs = await effectiveStore.listJobsForCustomer(customerId, limit);
    return jobs.map((job) => ({
      id: String(job._id ?? job.id),
      purpose: job.purpose,
      recipientPhone: job.recipientPhone,
      language: job.language,
      status: job.status,
      attempts: job.attempts ?? 0,
      maxAttempts: job.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      lastError: job.lastError || "",
      reference: job.reference || null,
      nextAttemptAt: job.nextAttemptAt || null,
      sentAt: job.sentAt || null,
      createdAt: job.createdAt || null,
    }));
  }

  function startWorker({ intervalMs = 60_000 } = {}) {
    if (workerTimer) return;
    workerTimer = setInterval(() => {
      processDueJobs().catch((err) => {
        logger.warn?.("Credential SMS retry worker failed.", {
          error: err instanceof Error ? err.name : "Error",
        });
      });
    }, intervalMs);
    if (typeof workerTimer.unref === "function") workerTimer.unref();
  }

  function stopWorker() {
    if (workerTimer) {
      clearInterval(workerTimer);
      workerTimer = null;
    }
  }

  return {
    enqueueAndSend,
    processDueJobs,
    listDeliveryHistory,
    startWorker,
    stopWorker,
    store: effectiveStore,
  };
}
