import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import { HttpError } from "./errors.js";
import { decryptAccessCredentials } from "./accessCredentials.js";
import { normalizeLanguage } from "./smsTemplates.js";
import { Customer } from "./models/Customer.js";
import { CustomerOtp } from "./models/CustomerOtp.js";
import { CustomerSession } from "./models/CustomerSession.js";
import { HotspotAccount } from "./models/HotspotAccount.js";
import { Transaction } from "./models/Transaction.js";

export const CUSTOMER_SESSION_COOKIE = "xlink.csid";
export const CUSTOMER_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const OTP_TTL_MS = 10 * 60 * 1000;
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_MAX_REQUESTS_PER_HOUR = 6;

const DUMMY_PASSWORD_HASH = bcrypt.hashSync("xlink-timing-defense-placeholder-value", 10);

export function normalizeGhanaPhone(value) {
  if (typeof value !== "string") {
    throw new HttpError(400, "Enter a valid Ghanaian phone number.");
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 32) {
    throw new HttpError(400, "Enter a valid Ghanaian phone number.");
  }
  const digits = trimmed.replace(/[^\d]/g, "");
  const normalized = digits.startsWith("233")
    ? `+${digits}`
    : digits.startsWith("0")
      ? `+233${digits.slice(1)}`
      : `+233${digits}`;
  if (!/^\+233\d{9}$/.test(normalized)) {
    throw new HttpError(400, "Enter a valid Ghanaian phone number.");
  }
  return normalized;
}

export function normalizeCustomerUsername(value) {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase();
}

export function isValidCustomerUsername(value) {
  return typeof value === "string" && /^[a-z0-9._-]{3,40}$/.test(value);
}

export function maskPhoneNumber(phone) {
  if (typeof phone !== "string" || phone.length < 7) return "";
  const cleaned = phone.trim();
  const visibleStart = cleaned.startsWith("+233") ? 7 : Math.min(4, cleaned.length - 3);
  const visibleEnd = 3;
  if (cleaned.length <= visibleStart + visibleEnd) return cleaned;
  const maskedCount = Math.max(3, cleaned.length - visibleStart - visibleEnd);
  return `${cleaned.slice(0, visibleStart)}${"*".repeat(maskedCount)}${cleaned.slice(-visibleEnd)}`;
}

export function maskVoucherReference(value) {
  if (typeof value !== "string" || value.trim().length === 0) return "";
  const cleaned = value.trim();
  if (cleaned.length <= 4) return `${"*".repeat(cleaned.length)}`;
  return `${cleaned.slice(0, 2)}${"*".repeat(Math.max(3, cleaned.length - 4))}${cleaned.slice(-2)}`;
}

export function hashToken(raw) {
  return createHash("sha256").update(String(raw), "utf8").digest("hex");
}

export function generateSessionToken() {
  return randomBytes(32).toString("base64url");
}

export function generateOtpCode() {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

function safeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length || a.length % 2 !== 0) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

export function parseCookies(cookieHeader) {
  const result = {};
  if (typeof cookieHeader !== "string" || !cookieHeader) return result;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

export function isHttpsRequest(request) {
  if (!request) return false;
  if (request.secure === true) return true;
  const proto = request.get?.("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  return proto === "https";
}

export function buildCustomerCookieOptions(request, { secureCookies = false } = {}) {
  const useSecure = Boolean(secureCookies || isHttpsRequest(request));
  return {
    httpOnly: true,
    secure: useSecure,
    sameSite: useSecure ? "none" : "lax",
    path: "/",
    maxAge: CUSTOMER_SESSION_TTL_MS,
    ...(useSecure ? { partitioned: true } : {}),
  };
}

export function setCustomerSessionCookie(response, request, rawToken, options = {}) {
  response.cookie(
    CUSTOMER_SESSION_COOKIE,
    rawToken,
    buildCustomerCookieOptions(request, options),
  );
}

export function clearCustomerSessionCookie(response, request, options = {}) {
  const cookieOpts = buildCustomerCookieOptions(request, options);
  const { maxAge: _maxAge, ...clearOpts } = cookieOpts;
  response.clearCookie(CUSTOMER_SESSION_COOKIE, clearOpts);
}

export function readCustomerSessionToken(request) {
  const cookies = parseCookies(request?.headers?.cookie);
  const token = cookies[CUSTOMER_SESSION_COOKIE];
  return typeof token === "string" && token.length >= 20 ? token : null;
}

export function serializeCustomer(customer) {
  if (!customer) return null;
  return {
    id: String(customer._id ?? customer.id),
    name: customer.name || "",
    username: customer.username || null,
    phoneNumber: customer.phoneNumber || null,
    maskedPhone: maskPhoneNumber(customer.phoneNumber || ""),
    preferredLanguage: normalizeLanguage(customer.preferredLanguage),
    status: customer.status || "active",
    hasPassword: Boolean(customer.passwordHash || customer.hasPassword),
    passwordUpdatedAt: customer.passwordUpdatedAt || null,
    lastLoginAt: customer.lastLoginAt || null,
    createdAt: customer.createdAt || null,
  };
}

function createMongoCustomerAuthStore({
  CustomerModel = Customer,
  CustomerSessionModel = CustomerSession,
  CustomerOtpModel = CustomerOtp,
  HotspotAccountModel = HotspotAccount,
  TransactionModel = Transaction,
} = {}) {
  return {
    async findCustomerById(id, { includePassword = false } = {}) {
      if (!id || !mongoose.isValidObjectId(id)) return null;
      const query = CustomerModel.findById(id);
      if (includePassword) query.select("+passwordHash");
      return query.lean();
    },
    async findCustomerByUsername(username, { includePassword = false } = {}) {
      const normalized = normalizeCustomerUsername(username);
      if (!normalized) return null;
      const query = CustomerModel.findOne({ username: normalized });
      if (includePassword) query.select("+passwordHash");
      return query.lean();
    },
    async findCustomerByPhone(phoneNumber, { includePassword = false } = {}) {
      const query = CustomerModel.findOne({ phoneNumber });
      if (includePassword) query.select("+passwordHash");
      return query.lean();
    },
    async findOrCreateCustomerByPhone(phoneNumber, preferredLanguage = "en") {
      return CustomerModel.findOneAndUpdate(
        { phoneNumber },
        {
          $setOnInsert: {
            phoneNumber,
            status: "active",
            preferredLanguage: normalizeLanguage(preferredLanguage),
          },
        },
        { returnDocument: "after", upsert: true, setDefaultsOnInsert: true },
      ).lean();
    },
    async updateCustomer(id, update) {
      if (!id || !mongoose.isValidObjectId(id)) return null;
      return CustomerModel.findByIdAndUpdate(
        id,
        { $set: update },
        { returnDocument: "after", runValidators: true },
      )
        .select("+passwordHash")
        .lean();
    },
    async findVoucherCredentialMatch(identifier, password, credentialEncryptionKey) {
      const accessUsername = String(identifier || "").trim().toUpperCase();
      if (!/^[A-Z0-9]{8}$/.test(accessUsername) || !credentialEncryptionKey) {
        return null;
      }
      const tx = await TransactionModel.findOne({
        accessUsername,
        status: "success",
      })
        .select("+accessCredentialsEncrypted")
        .sort({ createdAt: -1 })
        .lean();
      if (!tx || !tx.accessCredentialsEncrypted) return null;
      let creds;
      try {
        creds = decryptAccessCredentials(
          tx.accessCredentialsEncrypted,
          credentialEncryptionKey,
          tx.reference,
        );
      } catch {
        return null;
      }
      const suppliedBuf = Buffer.from(String(password ?? ""), "utf8");
      const expectedBuf = Buffer.from(String(creds.password ?? ""), "utf8");
      if (suppliedBuf.length !== expectedBuf.length || !timingSafeEqual(suppliedBuf, expectedBuf)) {
        return null;
      }
      let customer = null;
      if (tx.customerId) {
        customer = await CustomerModel.findById(tx.customerId).lean();
      }
      if (!customer && (tx.recipientPhone || tx.buyerPhone)) {
        customer = await this.findOrCreateCustomerByPhone(
          tx.recipientPhone || tx.buyerPhone,
          tx.preferredLanguage || "en",
        );
      }
      if (!customer) return null;
      return {
        customer,
        accessUsername,
        transactionId: String(tx._id),
      };
    },
    async createSession(doc) {
      const created = await CustomerSessionModel.create(doc);
      return typeof created?.toObject === "function" ? created.toObject() : created;
    },
    async findActiveSessionByTokenHash(tokenHash, now = new Date()) {
      return CustomerSessionModel.findOne({
        tokenHash,
        revokedAt: null,
        expiresAt: { $gt: now },
      }).lean();
    },
    async touchSession(id, now = new Date()) {
      await CustomerSessionModel.updateOne({ _id: id }, { $set: { lastSeenAt: now } });
    },
    async listSessionsByCustomer(customerId, now = new Date()) {
      return CustomerSessionModel.find({
        customerId,
        revokedAt: null,
        expiresAt: { $gt: now },
      })
        .sort({ lastSeenAt: -1 })
        .limit(25)
        .lean();
    },
    async revokeSessionById(sessionId, customerId, now = new Date()) {
      if (!sessionId || !mongoose.isValidObjectId(sessionId)) return false;
      const result = await CustomerSessionModel.updateOne(
        { _id: sessionId, customerId, revokedAt: null },
        { $set: { revokedAt: now } },
      );
      return (result.modifiedCount ?? 0) > 0;
    },
    async revokeOtherSessions(customerId, keepSessionId, now = new Date()) {
      const filter = { customerId, revokedAt: null };
      if (keepSessionId && mongoose.isValidObjectId(keepSessionId)) {
        filter._id = { $ne: keepSessionId };
      }
      const result = await CustomerSessionModel.updateMany(filter, { $set: { revokedAt: now } });
      return result.modifiedCount ?? 0;
    },
    async revokeSessionByTokenHash(tokenHash, now = new Date()) {
      await CustomerSessionModel.updateOne(
        { tokenHash, revokedAt: null },
        { $set: { revokedAt: now } },
      );
    },
    async findLatestOtp(phoneNumber, purpose) {
      return CustomerOtpModel.findOne({
        phoneNumber,
        purpose,
        consumedAt: null,
      })
        .select("+codeHash")
        .sort({ createdAt: -1 })
        .lean();
    },
    async countRecentOtps(phoneNumber, since) {
      return CustomerOtpModel.countDocuments({
        phoneNumber,
        createdAt: { $gte: since },
      });
    },
    async createOtp(doc) {
      const created = await CustomerOtpModel.create(doc);
      return typeof created?.toObject === "function" ? created.toObject() : created;
    },
    async incrementOtpAttempts(id) {
      const updated = await CustomerOtpModel.findByIdAndUpdate(
        id,
        { $inc: { attempts: 1 } },
        { returnDocument: "after" },
      ).lean();
      return updated;
    },
    async consumeOtp(id, now = new Date()) {
      const updated = await CustomerOtpModel.findOneAndUpdate(
        { _id: id, consumedAt: null },
        { $set: { consumedAt: now } },
        { returnDocument: "after" },
      ).lean();
      return Boolean(updated);
    },
    async invalidatePendingOtps(phoneNumber, purpose, now = new Date()) {
      await CustomerOtpModel.updateMany(
        { phoneNumber, purpose, consumedAt: null },
        { $set: { consumedAt: now } },
      );
    },
  };
}

export function createCustomerAuthService({
  store = null,
  devStorage = null,
  smsService = null,
  credentialEncryptionKey = process.env.ACCESS_CREDENTIAL_ENCRYPTION_KEY,
  nowFn = () => new Date(),
  getSettings = null,
  otpCodeGenerator = generateOtpCode,
} = {}) {
  const effectiveStore = store ?? devStorage?.customerAuthStore ?? createMongoCustomerAuthStore();

  async function issueSession({ customer, authMethod, userAgent = "", ipAddress = "" }) {
    const now = nowFn();
    const rawToken = generateSessionToken();
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(now.getTime() + CUSTOMER_SESSION_TTL_MS);
    const session = await effectiveStore.createSession({
      customerId: customer._id ?? customer.id,
      tokenHash,
      authMethod,
      userAgent: String(userAgent || "").slice(0, 240),
      ipAddress: String(ipAddress || "").slice(0, 64),
      lastSeenAt: now,
      expiresAt,
      revokedAt: null,
    });
    await effectiveStore.updateCustomer(customer._id ?? customer.id, { lastLoginAt: now }).catch(() => {});
    return {
      rawToken,
      session: {
        id: String(session._id ?? session.id),
        authMethod: session.authMethod,
        userAgent: session.userAgent || "",
        ipAddress: session.ipAddress || "",
        lastSeenAt: session.lastSeenAt || now,
        expiresAt: session.expiresAt || expiresAt,
        createdAt: session.createdAt || now,
      },
      customer: serializeCustomer(customer),
    };
  }

  async function loginWithPassword({ identifier, password, userAgent = "", ipAddress = "" }) {
    const rawIdentifier = typeof identifier === "string" ? identifier.trim() : "";
    const rawPassword = typeof password === "string" ? password : "";
    if (!rawIdentifier || rawIdentifier.length > 60 || !rawPassword || rawPassword.length > 128) {
      throw new HttpError(400, "Enter your username and password.");
    }

    // 1. Try portal username + passwordHash
    const normalizedUsername = normalizeCustomerUsername(rawIdentifier);
    const byUsername = await effectiveStore.findCustomerByUsername(normalizedUsername, {
      includePassword: true,
    });
    if (byUsername && byUsername.passwordHash) {
      const ok = await bcrypt.compare(rawPassword, byUsername.passwordHash);
      if (ok) {
        if (byUsername.status === "disabled") {
          throw new HttpError(403, "This customer account is disabled. Please contact support.");
        }
        return issueSession({ customer: byUsername, authMethod: "password", userAgent, ipAddress });
      }
      throw new HttpError(401, "Invalid username or password.");
    }

    // 2. Try matching Ghanaian phone number with portal password (if customer set a password)
    let maybePhone = null;
    try {
      if (/^[+\d\s().-]+$/.test(rawIdentifier) && rawIdentifier.replace(/[^\d]/g, "").length >= 9) {
        maybePhone = normalizeGhanaPhone(rawIdentifier);
      }
    } catch {
      maybePhone = null;
    }
    if (maybePhone) {
      const byPhone = await effectiveStore.findCustomerByPhone(maybePhone, {
        includePassword: true,
      });
      if (byPhone && byPhone.passwordHash) {
        const ok = await bcrypt.compare(rawPassword, byPhone.passwordHash);
        if (ok) {
          if (byPhone.status === "disabled") {
            throw new HttpError(403, "This customer account is disabled. Please contact support.");
          }
          return issueSession({ customer: byPhone, authMethod: "password", userAgent, ipAddress });
        }
        throw new HttpError(401, "Invalid username or password.");
      }
    }

    // 3. Fall back to existing 8-char hotspot voucher/access credentials
    const voucherMatch = await effectiveStore.findVoucherCredentialMatch(
      rawIdentifier,
      rawPassword,
      credentialEncryptionKey,
    );
    if (voucherMatch?.customer) {
      if (voucherMatch.customer.status === "disabled") {
        throw new HttpError(403, "This customer account is disabled. Please contact support.");
      }
      return issueSession({
        customer: voucherMatch.customer,
        authMethod: "voucher",
        userAgent,
        ipAddress,
      });
    }

    // Timing equalization
    await bcrypt.compare(rawPassword, DUMMY_PASSWORD_HASH);
    throw new HttpError(401, "Invalid username or password.");
  }

  async function requestOtp({ phone, purpose = "login", language, ipAddress = "" }) {
    if (!["login", "password_reset"].includes(purpose)) {
      throw new HttpError(400, "Invalid verification purpose.");
    }
    const phoneNumber = normalizeGhanaPhone(phone);
    const now = nowFn();

    // Neutral response used whenever we don't want to enumerate account existence
    const neutralMessage =
      purpose === "password_reset"
        ? "If an account is linked to this mobile number, a verification code has been sent."
        : "If eligible purchases are linked to this mobile number, a verification code has been sent.";

    const latest = await effectiveStore.findLatestOtp(phoneNumber, purpose);
    if (latest?.resendAvailableAt && new Date(latest.resendAvailableAt) > now) {
      const waitSeconds = Math.max(
        1,
        Math.ceil((new Date(latest.resendAvailableAt).getTime() - now.getTime()) / 1000),
      );
      throw new HttpError(429, `Please wait ${waitSeconds} seconds before requesting another code.`);
    }

    const hourAgo = new Date(now.getTime() - 60 * 60 * 1000);
    const recentCount = await effectiveStore.countRecentOtps(phoneNumber, hourAgo);
    if (recentCount >= OTP_MAX_REQUESTS_PER_HOUR) {
      throw new HttpError(429, "Too many verification codes requested. Please try again later.");
    }

    const existingCustomer = await effectiveStore.findCustomerByPhone(phoneNumber);
    const effectiveLang = normalizeLanguage(language ?? existingCustomer?.preferredLanguage);

    // Always record a cooldown row so repeated requests for nonexistent numbers also hit rate limit & cooldown identically
    const code = otpCodeGenerator();
    const expiresAt = new Date(now.getTime() + OTP_TTL_MS);
    const resendAvailableAt = new Date(now.getTime() + OTP_RESEND_COOLDOWN_MS);

    await effectiveStore.invalidatePendingOtps(phoneNumber, purpose, now);
    await effectiveStore.createOtp({
      phoneNumber,
      purpose,
      codeHash: hashToken(`${phoneNumber}:${purpose}:${code}`),
      attempts: 0,
      maxAttempts: OTP_MAX_ATTEMPTS,
      expiresAt,
      resendAvailableAt,
      consumedAt: null,
      ipAddress: String(ipAddress || "").slice(0, 64),
    });

    // Only dispatch SMS if customer exists (and is active) — without revealing this in the API response.
    if (existingCustomer && existingCustomer.status !== "disabled" && smsService?.sendAutomated) {
      const settings = typeof getSettings === "function" ? await getSettings().catch(() => null) : null;
      const brand = settings?.portalName || settings?.businessName || "XLINK HOTSPOT";
      const isReset = purpose === "password_reset";
      await smsService
        .sendAutomated({
          ruleKey: isReset ? "otpPasswordReset" : "otpLogin",
          templateKey: isReset ? "otp_password_reset" : "otp_login",
          to: phoneNumber,
          language: effectiveLang,
          customerId: existingCustomer._id ?? existingCustomer.id,
          customerName: existingCustomer.name || "",
          variables: {
            brand,
            code,
            minutes: Math.round(OTP_TTL_MS / 60_000),
          },
          idempotencyKey: `otp-${purpose}-${phoneNumber}-${now.getTime()}`,
        })
        .catch((err) => {
          console.error("Failed to dispatch OTP SMS.", {
            error: err instanceof Error ? err.name : "Error",
          });
        });
    }

    return {
      ok: true,
      message: neutralMessage,
      cooldownSeconds: Math.round(OTP_RESEND_COOLDOWN_MS / 1000),
      expiresInSeconds: Math.round(OTP_TTL_MS / 1000),
    };
  }

  async function verifyOtpCode({ phone, purpose, code }) {
    const phoneNumber = normalizeGhanaPhone(phone);
    const cleanedCode = String(code ?? "").trim();
    if (!/^\d{6}$/.test(cleanedCode)) {
      throw new HttpError(400, "Enter the 6-digit verification code.");
    }
    const now = nowFn();
    const record = await effectiveStore.findLatestOtp(phoneNumber, purpose);
    if (!record || new Date(record.expiresAt) <= now) {
      throw new HttpError(401, "Verification code is invalid or has expired.");
    }
    if ((record.attempts ?? 0) >= (record.maxAttempts ?? OTP_MAX_ATTEMPTS)) {
      throw new HttpError(429, "Too many incorrect attempts. Please request a new code.");
    }

    const expectedHash = record.codeHash;
    const suppliedHash = hashToken(`${phoneNumber}:${purpose}:${cleanedCode}`);
    if (!safeEqualHex(expectedHash, suppliedHash)) {
      const updated = await effectiveStore.incrementOtpAttempts(record._id ?? record.id);
      const remaining = Math.max(0, (record.maxAttempts ?? OTP_MAX_ATTEMPTS) - (updated?.attempts ?? record.attempts + 1));
      if (remaining === 0) {
        await effectiveStore.consumeOtp(record._id ?? record.id, now);
        throw new HttpError(429, "Too many incorrect attempts. Please request a new code.");
      }
      throw new HttpError(401, `Verification code is incorrect. ${remaining} attempt(s) remaining.`);
    }

    const consumed = await effectiveStore.consumeOtp(record._id ?? record.id, now);
    if (!consumed) {
      throw new HttpError(401, "Verification code has already been used.");
    }
    return { phoneNumber };
  }

  async function verifyOtpAndLogin({ phone, code, userAgent = "", ipAddress = "" }) {
    const { phoneNumber } = await verifyOtpCode({ phone, purpose: "login", code });
    const customer = await effectiveStore.findCustomerByPhone(phoneNumber);
    if (!customer) {
      throw new HttpError(401, "No eligible customer account was found for this mobile number.");
    }
    if (customer.status === "disabled") {
      throw new HttpError(403, "This customer account is disabled. Please contact support.");
    }
    return issueSession({ customer, authMethod: "otp", userAgent, ipAddress });
  }

  async function confirmPasswordReset({ phone, code, newPassword, username }) {
    if (typeof newPassword !== "string" || newPassword.length < 8 || newPassword.length > 72) {
      throw new HttpError(400, "Choose a password between 8 and 72 characters.");
    }
    const { phoneNumber } = await verifyOtpCode({ phone, purpose: "password_reset", code });
    const customer = await effectiveStore.findCustomerByPhone(phoneNumber);
    if (!customer) {
      throw new HttpError(401, "Unable to reset password for this mobile number.");
    }
    if (customer.status === "disabled") {
      throw new HttpError(403, "This customer account is disabled. Please contact support.");
    }

    const update = {
      passwordHash: await bcrypt.hash(newPassword, 12),
      passwordUpdatedAt: nowFn(),
    };

    if (username !== undefined && username !== null && String(username).trim() !== "") {
      const normalized = normalizeCustomerUsername(username);
      if (!isValidCustomerUsername(normalized)) {
        throw new HttpError(400, "Username must be 3 to 40 characters using letters, numbers, dots, underscores, or hyphens.");
      }
      const existingOwner = await effectiveStore.findCustomerByUsername(normalized);
      if (existingOwner && String(existingOwner._id ?? existingOwner.id) !== String(customer._id ?? customer.id)) {
        throw new HttpError(409, "That username is already in use.");
      }
      update.username = normalized;
    }

    const updated = await effectiveStore.updateCustomer(customer._id ?? customer.id, update);
    await effectiveStore.revokeOtherSessions(customer._id ?? customer.id, null, nowFn());
    return {
      ok: true,
      customer: serializeCustomer(updated),
    };
  }

  async function authenticateRequest(request) {
    const rawToken = readCustomerSessionToken(request);
    if (!rawToken) return null;
    const now = nowFn();
    const session = await effectiveStore.findActiveSessionByTokenHash(hashToken(rawToken), now);
    if (!session) return null;
    const customer = await effectiveStore.findCustomerById(session.customerId);
    if (!customer || customer.status === "disabled") return null;
    // Update lastSeenAt softly without blocking fast reads
    void effectiveStore.touchSession(session._id ?? session.id, now).catch(() => {});
    return {
      session: {
        id: String(session._id ?? session.id),
        authMethod: session.authMethod,
        userAgent: session.userAgent || "",
        ipAddress: session.ipAddress || "",
        lastSeenAt: now,
        expiresAt: session.expiresAt,
        createdAt: session.createdAt,
      },
      customer,
      rawToken,
    };
  }

  async function updateProfile(customerId, input) {
    const update = {};
    if (input.name !== undefined) {
      if (typeof input.name !== "string" || input.name.trim().length > 120) {
        throw new HttpError(400, "Name must be 120 characters or fewer.");
      }
      update.name = input.name.trim();
    }
    if (input.preferredLanguage !== undefined) {
      if (!["en", "fr"].includes(input.preferredLanguage)) {
        throw new HttpError(400, "Select English or French.");
      }
      update.preferredLanguage = input.preferredLanguage;
    }
    if (input.username !== undefined) {
      const normalized = normalizeCustomerUsername(input.username);
      if (normalized === "") {
        throw new HttpError(400, "Username must be 3 to 40 characters using letters, numbers, dots, underscores, or hyphens.");
      }
      if (!isValidCustomerUsername(normalized)) {
        throw new HttpError(400, "Username must be 3 to 40 characters using letters, numbers, dots, underscores, or hyphens.");
      }
      const existingOwner = await effectiveStore.findCustomerByUsername(normalized);
      if (existingOwner && String(existingOwner._id ?? existingOwner.id) !== String(customerId)) {
        throw new HttpError(409, "That username is already in use.");
      }
      update.username = normalized;
    }
    if (Object.keys(update).length === 0) {
      const current = await effectiveStore.findCustomerById(customerId, { includePassword: true });
      return serializeCustomer(current);
    }
    const updated = await effectiveStore.updateCustomer(customerId, update);
    if (!updated) throw new HttpError(404, "Customer account not found.");
    return serializeCustomer(updated);
  }

  async function changePassword(customerId, { currentPassword, newPassword }, currentSessionId = null) {
    if (typeof newPassword !== "string" || newPassword.length < 8 || newPassword.length > 72) {
      throw new HttpError(400, "Choose a new password between 8 and 72 characters.");
    }
    const customer = await effectiveStore.findCustomerById(customerId, { includePassword: true });
    if (!customer) throw new HttpError(404, "Customer account not found.");

    // Require currentPassword if the customer already has a portal password set
    if (customer.passwordHash) {
      if (typeof currentPassword !== "string" || !currentPassword) {
        throw new HttpError(400, "Enter your current password.");
      }
      const ok = await bcrypt.compare(currentPassword, customer.passwordHash);
      if (!ok) {
        throw new HttpError(401, "Current password is incorrect.");
      }
    }

    const updated = await effectiveStore.updateCustomer(customerId, {
      passwordHash: await bcrypt.hash(newPassword, 12),
      passwordUpdatedAt: nowFn(),
    });
    await effectiveStore.revokeOtherSessions(customerId, currentSessionId, nowFn());
    return serializeCustomer(updated);
  }

  async function listSessions(customerId, currentSessionId = null) {
    const sessions = await effectiveStore.listSessionsByCustomer(customerId, nowFn());
    return sessions.map((session) => ({
      id: String(session._id ?? session.id),
      authMethod: session.authMethod,
      userAgent: session.userAgent || "",
      ipAddress: session.ipAddress || "",
      lastSeenAt: session.lastSeenAt,
      expiresAt: session.expiresAt,
      createdAt: session.createdAt,
      current: currentSessionId ? String(session._id ?? session.id) === String(currentSessionId) : false,
    }));
  }

  async function revokeSession(customerId, sessionId) {
    const ok = await effectiveStore.revokeSessionById(sessionId, customerId, nowFn());
    if (!ok) throw new HttpError(404, "Session not found.");
    return { revoked: true };
  }

  async function revokeOtherSessions(customerId, currentSessionId) {
    const count = await effectiveStore.revokeOtherSessions(customerId, currentSessionId, nowFn());
    return { revokedCount: count };
  }

  async function logout(rawToken) {
    if (!rawToken) return;
    await effectiveStore.revokeSessionByTokenHash(hashToken(rawToken), nowFn());
  }

  return {
    loginWithPassword,
    requestOtp,
    verifyOtpAndLogin,
    confirmPasswordReset,
    authenticateRequest,
    updateProfile,
    changePassword,
    listSessions,
    revokeSession,
    revokeOtherSessions,
    logout,
    store: effectiveStore,
  };
}
