import {
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import mongoose from "mongoose";
import QRCode from "qrcode";
import { HttpError } from "./errors.js";
import { createAccessCredentials } from "./accessCredentials.js";
import { AuditLog } from "./models/AuditLog.js";
import { Customer } from "./models/Customer.js";
import { HotspotAccount } from "./models/HotspotAccount.js";
import { Package } from "./models/Package.js";
import { Router } from "./models/Router.js";
import { Voucher } from "./models/Voucher.js";
import { Transaction } from "./models/Transaction.js";

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_CHARSETS = {
  alphanumeric: "ABCDEFGHJKLMNPQRSTUVWXYZ23456789",
  numeric: "0123456789",
  letters: "ABCDEFGHJKLMNPQRSTUVWXYZ",
  hex: "0123456789ABCDEF",
};
const VALID_CODE_FORMATS = new Set(Object.keys(CODE_CHARSETS));
const DEFAULT_QR_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_QR_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days max
const MAX_REDEMPTION_ATTEMPTS = 25;
const MAX_CODE_GENERATION_ATTEMPTS = 500;

export function hashSecret(value) {
  return createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

function safeEqualString(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export function normalizeVoucherCode(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function formatVoucherCode(raw) {
  const clean = normalizeVoucherCode(raw);
  if (clean.startsWith("XL") && clean.length === 10) {
    return `XL-${clean.slice(2, 6)}-${clean.slice(6, 10)}`;
  }
  return String(raw ?? "").trim().toUpperCase();
}

export function normalizeTicketFormatOptions({
  codePrefix = "XL",
  codeFormat = "alphanumeric",
  codeLength = 8,
  codeSeparator = "-",
  passwordFormat = null,
  passwordLength = null,
} = {}) {
  const rawPrefix = codePrefix === null || codePrefix === undefined ? "XL" : String(codePrefix);
  const cleanPrefix = rawPrefix.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (cleanPrefix.length > 8) {
    throw new HttpError(400, "Ticket prefix must be 8 characters or fewer (letters and numbers only).");
  }

  const normalizedFormat = String(codeFormat || "alphanumeric").trim().toLowerCase();
  if (!VALID_CODE_FORMATS.has(normalizedFormat)) {
    throw new HttpError(400, "Invalid ticket code format. Choose alphanumeric, numeric, letters, or hex.");
  }

  const parsedLength = Number(codeLength);
  if (!Number.isSafeInteger(parsedLength) || parsedLength < 4 || parsedLength > 16) {
    throw new HttpError(400, "Ticket code length must be a whole number from 4 to 16.");
  }

  const normalizedSeparator = codeSeparator === "" || codeSeparator === "none" ? "" : "-";

  let normalizedPasswordFormat = null;
  let parsedPasswordLength = null;
  if (passwordFormat !== null && passwordFormat !== undefined && passwordFormat !== "") {
    const pf = String(passwordFormat).trim().toLowerCase();
    if (!VALID_CODE_FORMATS.has(pf)) {
      throw new HttpError(400, "Invalid password format. Choose alphanumeric, numeric, letters, or hex.");
    }
    normalizedPasswordFormat = pf;
  }
  if (passwordLength !== null && passwordLength !== undefined && passwordLength !== "") {
    const pl = Number(passwordLength);
    if (!Number.isSafeInteger(pl) || pl < 4 || pl > 16) {
      throw new HttpError(400, "Password length must be a whole number from 4 to 16.");
    }
    parsedPasswordLength = pl;
  }

  return {
    codePrefix: cleanPrefix,
    codeFormat: normalizedFormat,
    codeLength: parsedLength,
    codeSeparator: normalizedSeparator,
    passwordFormat: normalizedPasswordFormat,
    passwordLength: parsedPasswordLength,
  };
}

function randomFromCharset(length, charset) {
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += charset[randomInt(charset.length)];
  }
  return out;
}

export function generateVoucherCode({
  prefix = "XL",
  length = 8,
  format = "alphanumeric",
  separator = "-",
} = {}) {
  const charset = CODE_CHARSETS[format] || CODE_ALPHABET;
  const body = randomFromCharset(length, charset);
  if (!separator) {
    return `${prefix}${body}`;
  }
  const chunks = [];
  for (let i = 0; i < body.length; i += 4) {
    chunks.push(body.slice(i, i + 4));
  }
  return prefix ? `${prefix}-${chunks.join("-")}` : chunks.join("-");
}

function generateCustomPassword({ length, format = "alphanumeric" }) {
  const charset = CODE_CHARSETS[format] || CODE_ALPHABET;
  return randomFromCharset(length, charset);
}

export function computeVoucherStatus(voucher, now = new Date()) {
  if (!voucher) return "disabled";
  if (voucher.revokedAt) return "revoked";
  if (voucher.disabled) return "disabled";
  const expiresAt = voucher.expiresAt ? new Date(voucher.expiresAt) : null;
  if (expiresAt && !Number.isNaN(expiresAt.getTime()) && expiresAt <= now) {
    return "expired";
  }
  const usageLimit = Number(voucher.usageLimit ?? 1);
  const usageCount = Number(voucher.usageCount ?? (voucher.usedAt ? 1 : 0));
  if (voucher.accountStatus === "exhausted") return "exhausted";
  if (voucher.accountStatus === "expired") return "expired";
  if (voucher.accountStatus === "revoked") return "revoked";
  if (voucher.source === "purchase") {
    return voucher.accountStatus === "active" || usageCount > 0 ? "active" : "unused";
  }
  if (usageCount >= usageLimit) {
    return voucher.accountStatus === "active" ? "active" : "used";
  }
  return voucher.redeemedAt || voucher.usedAt ? "active" : "unused";
}

export function buildPackageSnapshot(plan) {
  return {
    name: String(plan?.name ?? "Wi-Fi Package").slice(0, 120),
    durationSeconds: Number(plan?.durationSeconds ?? 86400),
    dataLimitBytes: plan?.dataLimitBytes != null ? Number(plan.dataLimitBytes) : null,
    pricePesewas: Number(plan?.pricePesewas ?? 0),
    currency: "GHS",
    uploadKbps: plan?.speedLimits?.uploadKbps != null ? Number(plan.speedLimits.uploadKbps) : null,
    downloadKbps: plan?.speedLimits?.downloadKbps != null ? Number(plan.speedLimits.downloadKbps) : null,
    deviceLimit: plan?.deviceLimit != null ? Number(plan.deviceLimit) : null,
    sessionPolicy: plan?.sessionPolicy === "multiple" ? "multiple" : "single",
  };
}

export function serializeVoucher(voucher, { customer = null, packageDoc = null, account = null, now = new Date() } = {}) {
  const pkgSnap = voucher.packageSnapshot && voucher.packageSnapshot.name
    ? voucher.packageSnapshot
    : packageDoc
      ? buildPackageSnapshot(packageDoc)
      : {};
  const expiresAt = voucher.expiresAt ?? account?.expiresAt ?? null;
  const redeemedAt = voucher.redeemedAt ?? voucher.usedAt ?? null;
  const qrExpiresAt = voucher.qrExpiresAt ? new Date(voucher.qrExpiresAt) : null;
  const qrAvailable = Boolean(
    !voucher.disabled &&
      !voucher.revokedAt &&
      !voucher.qrRevokedAt &&
      !voucher.qrUsedAt &&
      voucher.qrTokenId &&
      qrExpiresAt &&
      qrExpiresAt > now &&
      (!expiresAt || new Date(expiresAt) > now),
  );
  const status = computeVoucherStatus(
    {
      ...voucher,
      expiresAt,
      accountStatus: account?.accessStatus ?? voucher.accountStatus ?? null,
    },
    now,
  );
  return {
    id: String(voucher._id ?? voucher.id ?? voucher.voucherCode ?? voucher.username),
    voucherCode: voucher.voucherCode || null,
    username: voucher.username || null,
    customerId: voucher.customerId ? String(voucher.customerId._id ?? voucher.customerId) : null,
    customerPhone: customer?.phoneNumber ?? voucher.customerId?.phoneNumber ?? null,
    customerName: customer?.name ?? voucher.customerId?.name ?? "",
    transactionId: voucher.transactionId ? String(voucher.transactionId) : null,
    hotspotAccountId: voucher.hotspotAccountId ? String(voucher.hotspotAccountId) : null,
    packageId: String(voucher.packageId?._id ?? voucher.packageId ?? ""),
    packageName: pkgSnap.name || voucher.packageId?.name || packageDoc?.name || null,
    dataLimitBytes: pkgSnap.dataLimitBytes ?? packageDoc?.dataLimitBytes ?? null,
    durationSeconds: pkgSnap.durationSeconds ?? packageDoc?.durationSeconds ?? null,
    speedLimits: {
      uploadKbps: pkgSnap.uploadKbps ?? null,
      downloadKbps: pkgSnap.downloadKbps ?? null,
    },
    deviceLimit: pkgSnap.deviceLimit ?? null,
    sessionPolicy: pkgSnap.sessionPolicy ?? "single",
    pricePesewas: Number(voucher.pricePesewas ?? pkgSnap.pricePesewas ?? packageDoc?.pricePesewas ?? 0),
    currency: voucher.currency || "GHS",
    source: voucher.source || "admin",
    status,
    usageCount: Number(voucher.usageCount ?? (voucher.usedAt ? 1 : 0)),
    usageLimit: Number(voucher.usageLimit ?? 1),
    createdAt: voucher.createdAt ?? new Date(),
    redeemedAt,
    expiresAt,
    revokedAt: voucher.revokedAt ?? null,
    qrAvailable,
    qrTokenVersion: Number(voucher.qrTokenVersion ?? 1),
    qrExpiresAt: voucher.qrExpiresAt ?? null,
    qrRevoked: Boolean(voucher.qrRevokedAt),
    qrUsedAt: voucher.qrUsedAt ?? null,
    qrStatus: voucher.qrRevokedAt
      ? "revoked"
      : voucher.qrUsedAt
        ? "used"
        : qrExpiresAt && qrExpiresAt <= now
          ? "expired"
          : qrAvailable
            ? "active"
            : "unavailable",
    redemptionAttempts: Array.isArray(voucher.redemptionAttempts)
      ? voucher.redemptionAttempts.slice(-20).map((a) => ({
          method: a.method,
          outcome: a.outcome,
          reason: a.reason || "",
          ipAddress: a.ipAddress || "",
          attemptedAt: a.attemptedAt,
        }))
      : [],
  };
}

export function createVoucherService({
  signingSecret,
  portalBaseUrl = "",
  devStorage = null,
  isDbReady = () => mongoose.connection.readyState === 1,
  accessProvisioning = null,
  customerAuthService = null,
  smsService = null,
  notificationService = null,
  getSettings = null,
  qrTtlMs = DEFAULT_QR_TTL_MS,
  paymentRouterId = null,
} = {}) {
  const effectiveSecret =
    typeof signingSecret === "string" && signingSecret.length >= 32
      ? signingSecret
      : randomBytes(32).toString("hex");
  const safeQrTtlMs = Math.min(MAX_QR_TTL_MS, Math.max(5 * 60 * 1000, Number(qrTtlMs) || DEFAULT_QR_TTL_MS));

  function signPayload(encodedPayload) {
    return createHmac("sha256", effectiveSecret)
      .update(encodedPayload, "utf8")
      .digest("base64url");
  }

  function mintQrToken({ voucherId, version, voucherExpiresAt = null, now = new Date() }) {
    const jti = randomBytes(16).toString("base64url");
    const maxExpMs = now.getTime() + safeQrTtlMs;
    const voucherExpMs = voucherExpiresAt ? new Date(voucherExpiresAt).getTime() : maxExpMs;
    const expMs = Math.min(maxExpMs, Math.max(now.getTime() + 60 * 1000, voucherExpMs));
    const expiresAt = new Date(expMs);
    const payload = {
      v: 1,
      vid: String(voucherId),
      jti,
      ver: Number(version),
      exp: Math.floor(expMs / 1000),
    };
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const sig = signPayload(encoded);
    const token = `${encoded}.${sig}`;
    return {
      token,
      tokenId: jti,
      tokenHash: hashSecret(token),
      expiresAt,
      version: Number(version),
    };
  }

  function verifyQrTokenSignature(rawToken) {
    if (typeof rawToken !== "string" || rawToken.length < 30 || rawToken.length > 512) {
      return null;
    }
    const parts = rawToken.trim().split(".");
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    if (!encoded || !sig) return null;
    const expectedSig = signPayload(encoded);
    if (!safeEqualString(sig, expectedSig)) return null;
    let payload;
    try {
      payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    } catch {
      return null;
    }
    if (
      !payload ||
      payload.v !== 1 ||
      typeof payload.vid !== "string" ||
      !payload.vid ||
      typeof payload.jti !== "string" ||
      !payload.jti ||
      !Number.isSafeInteger(payload.ver) ||
      payload.ver < 1 ||
      !Number.isSafeInteger(payload.exp)
    ) {
      return null;
    }
    return payload;
  }

  function buildQrPortalUrl(token, originOverride = "") {
    const base = (originOverride || portalBaseUrl || "").replace(/\/+$/, "");
    const path = `/hotspot-login?qr=${encodeURIComponent(token)}`;
    if (base && /^https?:\/\//i.test(base)) {
      return `${base}${path}`;
    }
    return path;
  }

  async function renderQrDataUrl(content) {
    return QRCode.toDataURL(content, {
      errorCorrectionLevel: "M",
      margin: 2,
      width: 320,
      color: {
        dark: "#111827",
        light: "#FFFFFF",
      },
    });
  }

  function isUsingDevStorage() {
    return !isDbReady() && Boolean(devStorage?.devData);
  }

  function appendAttempt(record, entry) {
    if (!Array.isArray(record.redemptionAttempts)) {
      record.redemptionAttempts = [];
    }
    record.redemptionAttempts.push({
      method: entry.method,
      outcome: entry.outcome,
      reason: String(entry.reason || "").slice(0, 120),
      ipAddress: String(entry.ipAddress || "").slice(0, 64),
      attemptedAt: entry.attemptedAt ?? new Date(),
    });
    if (record.redemptionAttempts.length > MAX_REDEMPTION_ATTEMPTS) {
      record.redemptionAttempts = record.redemptionAttempts.slice(-MAX_REDEMPTION_ATTEMPTS);
    }
  }

  async function recordAuditEvent({ actorId = "system", action, resourceId, metadata = {}, ipAddress = "" }) {
    if (isUsingDevStorage()) {
      devStorage.devData.recordVoucherAudit?.({ actorId, action, resourceId, metadata, ipAddress });
      return;
    }
    try {
      await AuditLog.create({
        actorId: String(actorId),
        action,
        resourceType: "voucher",
        resourceId: String(resourceId),
        metadata,
        ipAddress: String(ipAddress || ""),
      });
    } catch {
      // Do not fail caller if audit write encounters a transient issue
    }
  }

  async function resolvePackageForVoucher(packageId) {
    if (isUsingDevStorage()) {
      return devStorage.adminPackageRepository?.findById(String(packageId)) ?? null;
    }
    if (!mongoose.isValidObjectId(packageId)) return null;
    return Package.findById(packageId).lean();
  }

  async function generateVoucherBatch({
    packageId,
    quantity = 1,
    expiresAt = null,
    usageLimit = 1,
    codePrefix = "XL",
    codeFormat = "alphanumeric",
    codeLength = 8,
    codeSeparator = "-",
    passwordFormat = null,
    passwordLength = null,
    actorId = "admin",
    origin = "",
    ipAddress = "",
  }) {
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 100) {
      throw new HttpError(400, "Quantity must be a whole number from 1 to 100.");
    }
    if (!Number.isSafeInteger(usageLimit) || usageLimit < 1 || usageLimit > 50) {
      throw new HttpError(400, "Usage limit must be a whole number from 1 to 50.");
    }
    const formatOpts = normalizeTicketFormatOptions({
      codePrefix,
      codeFormat,
      codeLength,
      codeSeparator,
      passwordFormat,
      passwordLength,
    });
    const plan = await resolvePackageForVoucher(packageId);
    if (!plan || !plan.enabled) {
      throw new HttpError(404, "Package not found or disabled.");
    }
    const expiryDate = expiresAt ? new Date(expiresAt) : null;
    if (expiryDate && (Number.isNaN(expiryDate.getTime()) || expiryDate <= new Date())) {
      throw new HttpError(400, "Voucher expiry must be in the future.");
    }
    const packageSnapshot = buildPackageSnapshot(plan);
    const issued = [];
    const usesCustomCode =
      formatOpts.codePrefix !== "XL" ||
      formatOpts.codeFormat !== "alphanumeric" ||
      formatOpts.codeLength !== 8 ||
      formatOpts.codeSeparator !== "-";

    for (let i = 0; i < quantity; i += 1) {
      const credentials = createAccessCredentials();
      const ticketPassword = formatOpts.passwordLength
        ? generateCustomPassword({
            length: formatOpts.passwordLength,
            format: formatOpts.passwordFormat || "alphanumeric",
          })
        : credentials.password;
      let voucherCode;
      let voucher;
      const now = new Date();

      if (isUsingDevStorage()) {
        if (usesCustomCode) {
          let attempts = 0;
          do {
            attempts += 1;
            if (attempts > MAX_CODE_GENERATION_ATTEMPTS) {
              throw new HttpError(400, "Could not generate enough unique codes with this format and length. Increase the code length or change the prefix.");
            }
            voucherCode = generateVoucherCode({
              prefix: formatOpts.codePrefix,
              length: formatOpts.codeLength,
              format: formatOpts.codeFormat,
              separator: formatOpts.codeSeparator,
            });
          } while (
            devStorage.devData.findRawVoucherByCode(voucherCode) ||
            devStorage.devData.findRawVoucherByUsername(voucherCode)
          );
        } else {
          voucherCode = devStorage.devData.createUniqueVoucherCode();
        }
        const passwordHash = hashSecret(ticketPassword);
        const tokenHash = hashSecret(voucherCode);
        const record = devStorage.devData.insertVoucherRecord({
          voucherCode,
          tokenHash,
          username: voucherCode,
          passwordHash,
          packageId: String(plan._id ?? plan.id),
          packageSnapshot,
          pricePesewas: packageSnapshot.pricePesewas,
          currency: "GHS",
          source: "admin",
          usageLimit,
          usageCount: 0,
          disabled: false,
          revokedAt: null,
          expiresAt: expiryDate,
          createdBy: String(actorId),
          createdAt: now,
        });
        const minted = mintQrToken({
          voucherId: record.id,
          version: 1,
          voucherExpiresAt: expiryDate,
          now,
        });
        devStorage.devData.updateVoucherQr({
          id: record.id,
          qrTokenId: minted.tokenId,
          qrTokenVersion: minted.version,
          qrTokenHash: minted.tokenHash,
          qrExpiresAt: minted.expiresAt,
          qrRevokedAt: null,
          qrUsedAt: null,
        });
        const qrLoginUrl = buildQrPortalUrl(minted.token, origin);
        const qrDataUrl = await renderQrDataUrl(qrLoginUrl);
        issued.push({
          id: record.id,
          code: voucherCode,
          voucherCode,
          username: voucherCode,
          password: ticketPassword,
          packageId: String(plan._id ?? plan.id),
          packageName: packageSnapshot.name,
          dataLimitBytes: packageSnapshot.dataLimitBytes,
          durationSeconds: packageSnapshot.durationSeconds,
          speedLimits: {
            uploadKbps: packageSnapshot.uploadKbps,
            downloadKbps: packageSnapshot.downloadKbps,
          },
          deviceLimit: packageSnapshot.deviceLimit,
          pricePesewas: packageSnapshot.pricePesewas,
          currency: "GHS",
          expiresAt: expiryDate ? expiryDate.toISOString() : null,
          createdAt: now.toISOString(),
          status: "unused",
          qrAvailable: true,
          qrExpiresAt: minted.expiresAt.toISOString(),
          qrLoginUrl,
          qrDataUrl,
        });
        voucher = record;
      } else {
        let tokenHash;
        let attempts = 0;
        do {
          attempts += 1;
          if (attempts > MAX_CODE_GENERATION_ATTEMPTS) {
            throw new HttpError(400, "Could not generate enough unique codes with this format and length. Increase the code length or change the prefix.");
          }
          voucherCode = generateVoucherCode({
            prefix: formatOpts.codePrefix,
            length: formatOpts.codeLength,
            format: formatOpts.codeFormat,
            separator: formatOpts.codeSeparator,
          });
          tokenHash = hashSecret(voucherCode);
        } while (await Voucher.exists({ $or: [{ tokenHash }, { voucherCode }] }));
        const passwordHash = hashSecret(ticketPassword);
        const created = await Voucher.create({
          tokenHash,
          voucherCode,
          username: voucherCode,
          passwordHash,
          packageId: plan._id,
          packageSnapshot,
          pricePesewas: packageSnapshot.pricePesewas,
          currency: "GHS",
          source: "admin",
          usageLimit,
          usageCount: 0,
          disabled: false,
          revokedAt: null,
          expiresAt: expiryDate,
          qrTokenVersion: 1,
          createdBy: String(actorId),
        });
        const minted = mintQrToken({
          voucherId: created._id,
          version: 1,
          voucherExpiresAt: expiryDate,
          now,
        });
        await Voucher.findByIdAndUpdate(created._id, {
          $set: {
            qrTokenId: minted.tokenId,
            qrTokenVersion: minted.version,
            qrTokenHash: minted.tokenHash,
            qrExpiresAt: minted.expiresAt,
            qrRevokedAt: null,
            qrUsedAt: null,
          },
        });
        const qrLoginUrl = buildQrPortalUrl(minted.token, origin);
        const qrDataUrl = await renderQrDataUrl(qrLoginUrl);
        issued.push({
          id: String(created._id),
          code: voucherCode,
          voucherCode,
          username: voucherCode,
          password: ticketPassword,
          packageId: String(plan._id),
          packageName: packageSnapshot.name,
          dataLimitBytes: packageSnapshot.dataLimitBytes,
          durationSeconds: packageSnapshot.durationSeconds,
          speedLimits: {
            uploadKbps: packageSnapshot.uploadKbps,
            downloadKbps: packageSnapshot.downloadKbps,
          },
          deviceLimit: packageSnapshot.deviceLimit,
          pricePesewas: packageSnapshot.pricePesewas,
          currency: "GHS",
          expiresAt: expiryDate ? expiryDate.toISOString() : null,
          createdAt: now.toISOString(),
          status: "unused",
          qrAvailable: true,
          qrExpiresAt: minted.expiresAt.toISOString(),
          qrLoginUrl,
          qrDataUrl,
        });
        voucher = created;
      }
      void voucher;
    }

    await recordAuditEvent({
      actorId,
      action: "voucher.generate",
      resourceId: `${quantity}-vouchers`,
      metadata: { packageId: String(plan._id ?? plan.id), quantity },
      ipAddress,
    });
    if (notificationService) {
      void notificationService.create({
        type: "voucher_generated",
        severity: "low",
        title: "Vouchers generated",
        message: `${quantity} voucher(s) with QR codes generated for ${packageSnapshot.name}.`,
        link: "/admin/vouchers",
        metadata: { packageId: String(plan._id ?? plan.id), quantity },
        recipientRoles: ["owner", "administrator"],
      });
    }
    return { vouchers: issued };
  }

  async function issueVoucherForPurchase({
    customerId = null,
    transactionId = null,
    hotspotAccountId = null,
    packageId,
    packageDoc = null,
    credentials,
    amountPesewas,
    expiresAt,
    origin = "",
  }) {
    const plan = packageDoc ?? (await resolvePackageForVoucher(packageId));
    const packageSnapshot = buildPackageSnapshot({
      ...(plan ?? {}),
      pricePesewas: amountPesewas ?? plan?.pricePesewas ?? 0,
    });
    const now = new Date();
    const expiryDate = expiresAt
      ? new Date(expiresAt)
      : new Date(now.getTime() + packageSnapshot.durationSeconds * 1000);
    const passwordHash = hashSecret(credentials.password);

    if (isUsingDevStorage()) {
      const voucherCode = devStorage.devData.createUniqueVoucherCode();
      const tokenHash = hashSecret(voucherCode);
      const record = devStorage.devData.insertVoucherRecord({
        voucherCode,
        tokenHash,
        username: credentials.username,
        passwordHash,
        customerId: customerId ? String(customerId) : null,
        transactionId: transactionId ? String(transactionId) : null,
        hotspotAccountId: hotspotAccountId ? String(hotspotAccountId) : null,
        packageId: String(packageId),
        packageSnapshot,
        pricePesewas: Number(amountPesewas ?? packageSnapshot.pricePesewas ?? 0),
        currency: "GHS",
        source: "purchase",
        usageLimit: 1,
        usageCount: 1,
        disabled: false,
        revokedAt: null,
        redeemedAt: now,
        expiresAt: expiryDate,
        createdBy: "system:purchase",
        createdAt: now,
      });
      const minted = mintQrToken({
        voucherId: record.id,
        version: 1,
        voucherExpiresAt: expiryDate,
        now,
      });
      devStorage.devData.updateVoucherQr({
        id: record.id,
        qrTokenId: minted.tokenId,
        qrTokenVersion: minted.version,
        qrTokenHash: minted.tokenHash,
        qrExpiresAt: minted.expiresAt,
        qrRevokedAt: null,
        qrUsedAt: null,
      });
      const qrLoginUrl = buildQrPortalUrl(minted.token, origin);
      const qrDataUrl = await renderQrDataUrl(qrLoginUrl);
      return {
        id: record.id,
        voucherCode,
        username: credentials.username,
        packageName: packageSnapshot.name,
        dataLimitBytes: packageSnapshot.dataLimitBytes,
        durationSeconds: packageSnapshot.durationSeconds,
        pricePesewas: Number(amountPesewas ?? packageSnapshot.pricePesewas ?? 0),
        currency: "GHS",
        expiresAt: expiryDate.toISOString(),
        status: "active",
        qrAvailable: true,
        qrExpiresAt: minted.expiresAt.toISOString(),
        qrLoginUrl,
        qrDataUrl,
      };
    }

    let voucherCode;
    let tokenHash;
    do {
      voucherCode = generateVoucherCode();
      tokenHash = hashSecret(voucherCode);
    } while (await Voucher.exists({ $or: [{ tokenHash }, { voucherCode }] }));

    const created = await Voucher.create({
      tokenHash,
      voucherCode,
      username: credentials.username,
      passwordHash,
      customerId: customerId && mongoose.isValidObjectId(customerId) ? customerId : null,
      transactionId: transactionId && mongoose.isValidObjectId(transactionId) ? transactionId : null,
      hotspotAccountId: hotspotAccountId && mongoose.isValidObjectId(hotspotAccountId) ? hotspotAccountId : null,
      packageId,
      packageSnapshot,
      pricePesewas: Number(amountPesewas ?? packageSnapshot.pricePesewas ?? 0),
      currency: "GHS",
      source: "purchase",
      usageLimit: 1,
      usageCount: 1,
      disabled: false,
      revokedAt: null,
      redeemedAt: now,
      expiresAt: expiryDate,
      qrTokenVersion: 1,
      createdBy: "system:purchase",
    });
    const minted = mintQrToken({
      voucherId: created._id,
      version: 1,
      voucherExpiresAt: expiryDate,
      now,
    });
    await Voucher.findByIdAndUpdate(created._id, {
      $set: {
        qrTokenId: minted.tokenId,
        qrTokenVersion: minted.version,
        qrTokenHash: minted.tokenHash,
        qrExpiresAt: minted.expiresAt,
      },
    });
    const qrLoginUrl = buildQrPortalUrl(minted.token, origin);
    const qrDataUrl = await renderQrDataUrl(qrLoginUrl);
    return {
      id: String(created._id),
      voucherCode,
      username: credentials.username,
      packageName: packageSnapshot.name,
      dataLimitBytes: packageSnapshot.dataLimitBytes,
      durationSeconds: packageSnapshot.durationSeconds,
      pricePesewas: Number(amountPesewas ?? packageSnapshot.pricePesewas ?? 0),
      currency: "GHS",
      expiresAt: expiryDate.toISOString(),
      status: "active",
      qrAvailable: true,
      qrExpiresAt: minted.expiresAt.toISOString(),
      qrLoginUrl,
      qrDataUrl,
    };
  }

  async function listVouchers({ search = "", status = "all", packageId = "all" } = {}) {
    const now = new Date();
    let rows = [];
    if (isUsingDevStorage()) {
      rows = devStorage.devData.listRichVouchers(now);
    } else {
      const docs = await Voucher.find()
        .sort({ createdAt: -1 })
        .populate("packageId", "name durationSeconds dataLimitBytes pricePesewas speedLimits deviceLimit sessionPolicy")
        .populate("customerId", "phoneNumber name status")
        .populate("hotspotAccountId", "accessStatus expiresAt totalBytes dataLimitBytes")
        .limit(500)
        .lean();
      rows = docs.map((doc) =>
        serializeVoucher(doc, {
          customer: doc.customerId && typeof doc.customerId === "object" ? doc.customerId : null,
          packageDoc: doc.packageId && typeof doc.packageId === "object" ? doc.packageId : null,
          account: doc.hotspotAccountId && typeof doc.hotspotAccountId === "object" ? doc.hotspotAccountId : null,
          now,
        }),
      );
    }

    const q = String(search ?? "").trim().toLowerCase();
    const filtered = rows.filter((row) => {
      const matchSearch =
        !q ||
        String(row.voucherCode ?? "").toLowerCase().includes(q) ||
        String(row.username ?? "").toLowerCase().includes(q) ||
        String(row.packageName ?? "").toLowerCase().includes(q) ||
        String(row.customerPhone ?? "").toLowerCase().includes(q) ||
        String(row.customerName ?? "").toLowerCase().includes(q) ||
        String(row.id ?? "").toLowerCase().includes(q);
      const matchStatus = !status || status === "all" || row.status === status;
      const matchPkg = !packageId || packageId === "all" || String(row.packageId) === String(packageId);
      return matchSearch && matchStatus && matchPkg;
    });
    return { vouchers: filtered };
  }

  async function getVoucherDetail(id) {
    const now = new Date();
    if (isUsingDevStorage()) {
      const row = devStorage.devData.getRichVoucherById(id, now);
      if (!row) throw new HttpError(404, "Voucher not found.");
      return { voucher: row };
    }
    if (!mongoose.isValidObjectId(id)) {
      throw new HttpError(400, "Invalid voucher identifier.");
    }
    const doc = await Voucher.findById(id)
      .populate("packageId", "name durationSeconds dataLimitBytes pricePesewas speedLimits deviceLimit sessionPolicy")
      .populate("customerId", "phoneNumber name status")
      .populate("hotspotAccountId", "accessStatus expiresAt totalBytes dataLimitBytes")
      .lean();
    if (!doc) throw new HttpError(404, "Voucher not found.");
    return {
      voucher: serializeVoucher(doc, {
        customer: doc.customerId && typeof doc.customerId === "object" ? doc.customerId : null,
        packageDoc: doc.packageId && typeof doc.packageId === "object" ? doc.packageId : null,
        account: doc.hotspotAccountId && typeof doc.hotspotAccountId === "object" ? doc.hotspotAccountId : null,
        now,
      }),
    };
  }

  async function revokeVoucher({ id, actorId, ipAddress = "" }) {
    const now = new Date();
    if (isUsingDevStorage()) {
      const updated = devStorage.devData.revokeVoucher(id, actorId, now);
      if (!updated) throw new HttpError(404, "Voucher not found.");
      return { revoked: true, voucher: updated };
    }
    if (!mongoose.isValidObjectId(id)) {
      throw new HttpError(400, "Invalid voucher identifier.");
    }
    const doc = await Voucher.findById(id);
    if (!doc) throw new HttpError(404, "Voucher not found.");
    doc.disabled = true;
    doc.revokedAt = now;
    doc.qrRevokedAt = now;
    doc.qrTokenId = null;
    doc.qrTokenHash = null;
    await doc.save();
    await recordAuditEvent({
      actorId,
      action: "voucher.revoke",
      resourceId: String(doc._id),
      metadata: { voucherCode: doc.voucherCode || null },
      ipAddress,
    });
    return { revoked: true, voucher: serializeVoucher(doc.toObject(), { now }) };
  }

  async function revokeQrToken({ id, actorId, ipAddress = "" }) {
    const now = new Date();
    if (isUsingDevStorage()) {
      const updated = devStorage.devData.updateVoucherQr({
        id,
        qrTokenId: null,
        qrTokenHash: null,
        qrRevokedAt: now,
      });
      if (!updated) throw new HttpError(404, "Voucher not found.");
      await recordAuditEvent({ actorId, action: "voucher.qr_revoke", resourceId: String(id), ipAddress });
      return { qrRevoked: true, voucher: devStorage.devData.getRichVoucherById(id, now) };
    }
    if (!mongoose.isValidObjectId(id)) {
      throw new HttpError(400, "Invalid voucher identifier.");
    }
    const doc = await Voucher.findByIdAndUpdate(
      id,
      {
        $set: { qrRevokedAt: now, qrTokenId: null, qrTokenHash: null },
        $inc: { qrTokenVersion: 1 },
      },
      { returnDocument: "after", runValidators: true },
    ).lean();
    if (!doc) throw new HttpError(404, "Voucher not found.");
    await recordAuditEvent({
      actorId,
      action: "voucher.qr_revoke",
      resourceId: String(doc._id),
      metadata: { voucherCode: doc.voucherCode || null },
      ipAddress,
    });
    return { qrRevoked: true, voucher: serializeVoucher(doc, { now }) };
  }

  async function regenerateQrToken({ id, actorId, origin = "", ipAddress = "" }) {
    const now = new Date();
    let doc;
    let nextVersion;
    if (isUsingDevStorage()) {
      const existing = devStorage.devData.getRawVoucherById(id);
      if (!existing) throw new HttpError(404, "Voucher not found.");
      const status = computeVoucherStatus(existing, now);
      if (["disabled", "revoked", "expired", "exhausted"].includes(status)) {
        throw new HttpError(409, `Cannot regenerate QR code for a ${status} voucher.`);
      }
      nextVersion = Number(existing.qrTokenVersion ?? 1) + 1;
      const minted = mintQrToken({
        voucherId: existing.id,
        version: nextVersion,
        voucherExpiresAt: existing.expiresAt,
        now,
      });
      devStorage.devData.updateVoucherQr({
        id: existing.id,
        qrTokenId: minted.tokenId,
        qrTokenVersion: minted.version,
        qrTokenHash: minted.tokenHash,
        qrExpiresAt: minted.expiresAt,
        qrRevokedAt: null,
        qrUsedAt: null,
      });
      const qrLoginUrl = buildQrPortalUrl(minted.token, origin);
      const qrDataUrl = await renderQrDataUrl(qrLoginUrl);
      await recordAuditEvent({
        actorId,
        action: "voucher.qr_regenerate",
        resourceId: String(existing.id),
        metadata: { version: nextVersion },
        ipAddress,
      });
      return {
        voucher: devStorage.devData.getRichVoucherById(existing.id, now),
        qrDataUrl,
        qrLoginUrl,
        qrExpiresAt: minted.expiresAt.toISOString(),
        qrTokenVersion: nextVersion,
      };
    }

    if (!mongoose.isValidObjectId(id)) {
      throw new HttpError(400, "Invalid voucher identifier.");
    }
    doc = await Voucher.findById(id).lean();
    if (!doc) throw new HttpError(404, "Voucher not found.");
    const status = computeVoucherStatus(doc, now);
    if (["disabled", "revoked", "expired", "exhausted"].includes(status)) {
      throw new HttpError(409, `Cannot regenerate QR code for a ${status} voucher.`);
    }
    nextVersion = Number(doc.qrTokenVersion ?? 1) + 1;
    const minted = mintQrToken({
      voucherId: doc._id,
      version: nextVersion,
      voucherExpiresAt: doc.expiresAt,
      now,
    });
    const updated = await Voucher.findByIdAndUpdate(
      doc._id,
      {
        $set: {
          qrTokenId: minted.tokenId,
          qrTokenVersion: minted.version,
          qrTokenHash: minted.tokenHash,
          qrExpiresAt: minted.expiresAt,
          qrRevokedAt: null,
          qrUsedAt: null,
        },
      },
      { returnDocument: "after", runValidators: true },
    ).lean();
    const qrLoginUrl = buildQrPortalUrl(minted.token, origin);
    const qrDataUrl = await renderQrDataUrl(qrLoginUrl);
    await recordAuditEvent({
      actorId,
      action: "voucher.qr_regenerate",
      resourceId: String(doc._id),
      metadata: { voucherCode: doc.voucherCode || null, version: nextVersion },
      ipAddress,
    });
    return {
      voucher: serializeVoucher(updated, { now }),
      qrDataUrl,
      qrLoginUrl,
      qrExpiresAt: minted.expiresAt.toISOString(),
      qrTokenVersion: nextVersion,
    };
  }

  async function resendVoucherSms({ id, phoneOverride = "", actorId, origin = "", ipAddress = "" }) {
    const detail = await getVoucherDetail(id);
    const v = detail.voucher;
    if (["disabled", "revoked", "expired", "exhausted"].includes(v.status)) {
      throw new HttpError(409, `Cannot send SMS for a ${v.status} voucher.`);
    }
    const targetPhone = String(phoneOverride || v.customerPhone || "").trim();
    if (!targetPhone) {
      throw new HttpError(400, "Enter a recipient phone number to send voucher information.");
    }
    const digits = targetPhone.replace(/[^\d]/g, "");
    const normalizedPhone = digits.startsWith("233")
      ? `+${digits}`
      : digits.startsWith("0")
        ? `+233${digits.slice(1)}`
        : `+233${digits}`;
    if (!/^\+233\d{9}$/.test(normalizedPhone)) {
      throw new HttpError(400, "Enter a valid Ghanaian phone number.");
    }
    const regenerated = await regenerateQrToken({ id, actorId, origin, ipAddress });
    let brand = "XLINK HOTSPOT";
    if (typeof getSettings === "function") {
      try {
        const s = await getSettings();
        brand = s?.portalName || s?.businessName || brand;
      } catch {
        // default brand
      }
    }
    const message = `${brand}: Voucher ${v.voucherCode || v.username} (${v.packageName || "Wi-Fi"}). Scan/open to connect: ${regenerated.qrLoginUrl} . Need your password? Use Forgot password on the portal.`;
    if (!smsService?.sendSingle) {
      await recordAuditEvent({
        actorId,
        action: "voucher.sms_resend_skipped",
        resourceId: String(id),
        metadata: { reason: "sms_not_configured" },
        ipAddress,
      });
      return {
        ok: true,
        status: "not_configured",
        message: "SMS provider is not configured. A fresh QR login link was regenerated below.",
        qrDataUrl: regenerated.qrDataUrl,
        qrLoginUrl: regenerated.qrLoginUrl,
        qrExpiresAt: regenerated.qrExpiresAt,
      };
    }
    const outcome = await smsService.sendSingle({
      to: normalizedPhone,
      message,
      language: "en",
      customerId: v.customerId || null,
      templateKey: "voucher_info",
      category: "voucher",
      source: "individual",
      reference: v.voucherCode || String(id),
      idempotencyKey: `voucher-resend-${id}-${Date.now()}`,
      sentByAdminId: actorId,
    });
    await recordAuditEvent({
      actorId,
      action: "voucher.sms_resend",
      resourceId: String(id),
      metadata: { status: outcome?.record?.status || "unknown" },
      ipAddress,
    });
    return {
      ok: true,
      status: outcome?.record?.status || "sent",
      qrDataUrl: regenerated.qrDataUrl,
      qrLoginUrl: regenerated.qrLoginUrl,
      qrExpiresAt: regenerated.qrExpiresAt,
    };
  }

  async function ensureLinkedEntitlementAndSession({
    voucher,
    authMethod,
    ipAddress = "",
    userAgent = "",
    chapId = null,
    chapChallenge = null,
    rawPasswordForChap = null,
    now = new Date(),
  }) {
    const pkgDuration = Number(voucher.packageSnapshot?.durationSeconds || 86400);
    const pkgName = voucher.packageSnapshot?.name || "Wi-Fi Package";
    const dataLimitBytes = voucher.packageSnapshot?.dataLimitBytes ?? null;
    const isPurchase = voucher.source === "purchase";
    let accountExpiresAt = voucher.expiresAt ? new Date(voucher.expiresAt) : new Date(now.getTime() + pkgDuration * 1000);
    let routerConfirmed = false;
    let routerMode = isUsingDevStorage() ? "local-simulation" : "unconfigured";

    // MikroTik integration — enforce live router confirmation whenever configured in live mode
    if (
      !isUsingDevStorage() &&
      accessProvisioning &&
      typeof accessProvisioning.isConfigured === "function" &&
      accessProvisioning.isConfigured()
    ) {
      routerMode = accessProvisioning.getTransportMode?.() || "remote";
      if (!isPurchase && voucher.usageCount === 0 && rawPasswordForChap) {
        const routerId = paymentRouterId || accessProvisioning.getConfiguredRouterId?.();
        if (routerId && mongoose.isValidObjectId(routerId)) {
          const routerDoc = await Router.findOne({ _id: routerId, enabled: true, vendor: "mikrotik" }).lean();
          if (routerDoc) {
            const activation = await accessProvisioning.activate(
              {
                _id: voucher._id,
                routerId: routerDoc._id,
                packageId: voucher.packageId,
                packageSnapshot: {
                  name: pkgName,
                  durationSeconds: pkgDuration,
                  dataLimitBytes,
                },
              },
              {
                username: voucher.username || voucher.voucherCode,
                password: rawPasswordForChap,
              },
              { sourceType: "voucher", sourceId: String(voucher._id) },
            );
            if (activation && activation.active === true) {
              routerConfirmed = true;
            } else {
              throw new HttpError(503, "Hotspot router did not confirm the session. Please try again.");
            }
          }
        }
      } else if (isPurchase) {
        // Purchased entitlements are already activated at webhook; verify active status
        const acct = voucher.hotspotAccountId
          ? await HotspotAccount.findById(voucher.hotspotAccountId).lean()
          : null;
        if (acct && acct.accessStatus === "active") {
          routerConfirmed = true;
        }
      }
    }

    if (isUsingDevStorage()) {
      const result = devStorage.devData.redeemVoucherEntitlement({
        voucherId: voucher.id,
        authMethod,
        ipAddress,
        now,
      });
      let sessionResult = null;
      if (customerAuthService?.issueSessionForCustomer && result.customer) {
        sessionResult = await customerAuthService.issueSessionForCustomer(result.customer, {
          authMethod,
          userAgent,
          ipAddress,
        });
      }
      return {
        authenticated: true,
        mode: "local-simulation",
        authMethod,
        routerConfirmed: false,
        routerNotice: "Local test mode active — no physical MikroTik router connected.",
        voucher: {
          id: result.voucher.id,
          voucherCode: result.voucher.voucherCode,
          username: result.voucher.username,
          packageName: pkgName,
          dataLimitBytes,
          durationSeconds: pkgDuration,
          pricePesewas: Number(result.voucher.pricePesewas ?? 0),
          expiresAt: result.account.expiresAt,
          status: result.voucher.status,
        },
        account: {
          id: String(result.account._id),
          username: result.account.username,
          packageName: result.account.packageName,
          status: result.account.accessStatus,
          expiresAt: result.account.expiresAt,
          dataLimitBytes: result.account.dataLimitBytes ?? null,
          totalBytes: result.account.totalBytes ?? 0,
        },
        customer: sessionResult?.customer ?? null,
        session: sessionResult?.session ?? null,
        rawToken: sessionResult?.rawToken ?? null,
        ...(chapId && chapChallenge && rawPasswordForChap
          ? {
              chapResponse: createHash("md5")
                .update(`${chapId}${rawPasswordForChap}${chapChallenge}`, "utf8")
                .digest("hex"),
            }
          : {}),
      };
    }

    // MongoDB path
    let customer = null;
    if (voucher.customerId) {
      customer = await Customer.findById(voucher.customerId).lean();
      if (customer && customer.status === "disabled") {
        throw new HttpError(403, "This customer account is suspended.");
      }
    }
    if (!customer) {
      const createdCustomer = await Customer.create({
        phoneNumber: undefined,
        name: "",
        preferredLanguage: "en",
        status: "active",
      });
      customer = createdCustomer.toObject();
    }

    let account = voucher.hotspotAccountId
      ? await HotspotAccount.findById(voucher.hotspotAccountId).lean()
      : null;
    if (account) {
      if (account.accessStatus === "revoked") {
        throw new HttpError(403, "This internet entitlement has been revoked.");
      }
      if (account.accessStatus === "expired" || (account.expiresAt && new Date(account.expiresAt) <= now)) {
        throw new HttpError(403, "This package has expired.");
      }
      if (
        account.accessStatus === "exhausted" ||
        (account.dataLimitBytes != null && Number(account.totalBytes ?? 0) >= Number(account.dataLimitBytes))
      ) {
        throw new HttpError(403, "Your data allowance for this package has been exhausted.");
      }
      accountExpiresAt = account.expiresAt || accountExpiresAt;
    } else {
      const targetRouterId = paymentRouterId && mongoose.isValidObjectId(paymentRouterId)
        ? paymentRouterId
        : (await Router.findOne({ enabled: true }).select("_id").lean())?._id;
      if (targetRouterId) {
        const createdAccount = await HotspotAccount.create({
          customerId: customer._id,
          transactionId: voucher.transactionId || null,
          routerId: targetRouterId,
          usernameReference: voucher.username || voucher.voucherCode,
          packageId: voucher.packageId,
          activatedAt: now,
          expiresAt: accountExpiresAt,
          accessStatus: "active",
          dataLimitBytes,
        });
        account = createdAccount.toObject();
      }
    }

    const updatedVoucher = await Voucher.findByIdAndUpdate(
      voucher._id,
      {
        $set: {
          customerId: customer._id,
          ...(account?._id ? { hotspotAccountId: account._id } : {}),
          redeemedAt: voucher.redeemedAt || now,
          expiresAt: accountExpiresAt,
          ...(authMethod === "qr" ? { qrUsedAt: now } : {}),
        },
        ...(isPurchase
          ? {}
          : {
              $inc: { usageCount: 1 },
              $push: {
                redemptions: {
                  customerId: customer._id,
                  redeemedAt: now,
                  transactionId: voucher.transactionId || null,
                },
              },
            }),
      },
      { returnDocument: "after", runValidators: true },
    ).lean();

    await Voucher.findByIdAndUpdate(voucher._id, {
      $push: {
        redemptionAttempts: {
          $each: [
            {
              method: authMethod,
              outcome: "success",
              reason: "authenticated",
              ipAddress: String(ipAddress || "").slice(0, 64),
              attemptedAt: now,
            },
          ],
          $slice: -MAX_REDEMPTION_ATTEMPTS,
        },
      },
    });

    await recordAuditEvent({
      actorId: String(customer._id),
      action: `voucher.redeem.${authMethod}`,
      resourceId: String(voucher._id),
      metadata: { voucherCode: voucher.voucherCode || null, authMethod },
      ipAddress,
    });

    let sessionResult = null;
    if (customerAuthService?.issueSessionForCustomer) {
      sessionResult = await customerAuthService.issueSessionForCustomer(customer, {
        authMethod,
        userAgent,
        ipAddress,
      });
    }

    return {
      authenticated: true,
      mode: routerMode,
      authMethod,
      routerConfirmed,
      voucher: serializeVoucher(updatedVoucher, { customer, account, now }),
      account: account
        ? {
            id: String(account._id),
            username: account.usernameReference,
            packageName: pkgName,
            status: account.accessStatus,
            expiresAt: account.expiresAt,
            dataLimitBytes: account.dataLimitBytes ?? null,
            totalBytes: account.totalBytes ?? 0,
          }
        : null,
      customer: sessionResult?.customer ?? null,
      session: sessionResult?.session ?? null,
      rawToken: sessionResult?.rawToken ?? null,
      ...(chapId && chapChallenge && rawPasswordForChap
        ? {
            chapResponse: createHash("md5")
              .update(`${chapId}${rawPasswordForChap}${chapChallenge}`, "utf8")
              .digest("hex"),
          }
        : {}),
    };
  }

  async function logDeniedAttempt(voucherId, method, reason, ipAddress = "") {
    const now = new Date();
    if (isUsingDevStorage()) {
      devStorage.devData.logVoucherAttempt(voucherId, { method, outcome: "denied", reason, ipAddress, attemptedAt: now });
    } else if (voucherId && mongoose.isValidObjectId(voucherId)) {
      await Voucher.findByIdAndUpdate(voucherId, {
        $push: {
          redemptionAttempts: {
            $each: [{ method, outcome: "denied", reason, ipAddress: String(ipAddress || "").slice(0, 64), attemptedAt: now }],
            $slice: -MAX_REDEMPTION_ATTEMPTS,
          },
        },
      }).catch(() => {});
    }
    await recordAuditEvent({
      actorId: "anonymous",
      action: `voucher.auth_denied.${method}`,
      resourceId: String(voucherId || "unknown"),
      metadata: { reason },
      ipAddress,
    });
  }

  async function validateVoucherEligibility(voucher, method, ipAddress, now = new Date()) {
    if (!voucher) {
      throw new HttpError(401, "Invalid voucher credentials.");
    }
    if (voucher.revokedAt) {
      await logDeniedAttempt(voucher._id ?? voucher.id, method, "voucher_revoked", ipAddress);
      throw new HttpError(403, "This voucher has been revoked.");
    }
    if (voucher.disabled) {
      await logDeniedAttempt(voucher._id ?? voucher.id, method, "voucher_disabled", ipAddress);
      throw new HttpError(403, "This voucher has been disabled.");
    }
    if (voucher.expiresAt && new Date(voucher.expiresAt) <= now) {
      await logDeniedAttempt(voucher._id ?? voucher.id, method, "voucher_expired", ipAddress);
      throw new HttpError(403, "This voucher has expired.");
    }
    if (voucher.source !== "purchase") {
      const usageCount = Number(voucher.usageCount ?? (voucher.usedAt ? 1 : 0));
      const usageLimit = Number(voucher.usageLimit ?? 1);
      if (usageCount >= usageLimit) {
        await logDeniedAttempt(voucher._id ?? voucher.id, method, "voucher_already_redeemed", ipAddress);
        throw new HttpError(409, "This single-use voucher has already been redeemed.");
      }
    }
    if (voucher.accountStatus === "exhausted") {
      await logDeniedAttempt(voucher._id ?? voucher.id, method, "data_exhausted", ipAddress);
      throw new HttpError(403, "Your data allowance for this voucher has been exhausted.");
    }
    if (voucher.accountStatus === "expired") {
      await logDeniedAttempt(voucher._id ?? voucher.id, method, "package_expired", ipAddress);
      throw new HttpError(403, "This package has expired.");
    }
    if (voucher.accountStatus === "revoked") {
      await logDeniedAttempt(voucher._id ?? voucher.id, method, "entitlement_revoked", ipAddress);
      throw new HttpError(403, "This entitlement has been revoked.");
    }
  }

  async function authenticateWithVoucherCode({
    voucherCode,
    password,
    ipAddress = "",
    userAgent = "",
    chapId = null,
    chapChallenge = null,
  }) {
    const cleanInput = normalizeVoucherCode(voucherCode);
    const formatted = formatVoucherCode(voucherCode);
    if (!cleanInput || cleanInput.length < 6 || cleanInput.length > 24 || typeof password !== "string" || password.length < 6) {
      throw new HttpError(400, "Enter a valid voucher code and password.");
    }
    const now = new Date();
    let voucher = null;
    if (isUsingDevStorage()) {
      voucher = devStorage.devData.findRawVoucherByCode(formatted) || devStorage.devData.findRawVoucherByCode(cleanInput);
    } else {
      voucher = await Voucher.findOne({
        $or: [{ voucherCode: formatted }, { voucherCode: cleanInput }, { tokenHash: hashSecret(cleanInput) }, { tokenHash: hashSecret(formatted) }],
      })
        .select("+passwordHash +tokenHash")
        .lean();
      if (voucher?.hotspotAccountId) {
        const acct = await HotspotAccount.findById(voucher.hotspotAccountId).select("accessStatus totalBytes dataLimitBytes expiresAt").lean();
        if (acct) {
          voucher.accountStatus =
            acct.accessStatus === "active" && acct.dataLimitBytes != null && acct.totalBytes >= acct.dataLimitBytes
              ? "exhausted"
              : acct.accessStatus;
          if (acct.expiresAt && !voucher.expiresAt) voucher.expiresAt = acct.expiresAt;
        }
      }
    }

    if (!voucher) {
      await logDeniedAttempt(null, "voucher", "not_found", ipAddress);
      throw new HttpError(401, "Invalid voucher code or password.");
    }

    // Verify password using constant-time comparison
    const expectedHash = voucher.passwordHash || voucher.tokenHash;
    const suppliedHash = hashSecret(password.trim().toUpperCase());
    const suppliedRawHash = hashSecret(password);
    if (!safeEqualString(suppliedHash, expectedHash) && !safeEqualString(suppliedRawHash, expectedHash)) {
      await logDeniedAttempt(voucher._id ?? voucher.id, "voucher", "invalid_password", ipAddress);
      throw new HttpError(401, "Invalid voucher code or password.");
    }

    await validateVoucherEligibility(voucher, "voucher", ipAddress, now);

    return ensureLinkedEntitlementAndSession({
      voucher,
      authMethod: "voucher",
      ipAddress,
      userAgent,
      chapId,
      chapChallenge,
      rawPasswordForChap: password.trim().toUpperCase(),
      now,
    });
  }

  async function authenticateWithUsernamePassword({
    username,
    password,
    ipAddress = "",
    userAgent = "",
    chapId = null,
    chapChallenge = null,
  }) {
    const rawUser = String(username ?? "").trim();
    if (!rawUser || typeof password !== "string" || password.length < 4) {
      throw new HttpError(400, "Enter your username and password.");
    }
    const now = new Date();
    const upperUser = rawUser.toUpperCase();
    const cleanCode = normalizeVoucherCode(rawUser);
    const formattedCode = formatVoucherCode(rawUser);

    // First check voucher-linked username or voucher code (username acts as voucher code)
    let voucher = null;
    if (isUsingDevStorage()) {
      voucher =
        devStorage.devData.findRawVoucherByUsername(upperUser) ||
        (cleanCode ? devStorage.devData.findRawVoucherByCode(formattedCode) : null) ||
        (cleanCode ? devStorage.devData.findRawVoucherByCode(cleanCode) : null);
    } else {
      const orFilters = [{ username: upperUser }];
      if (formattedCode) orFilters.push({ voucherCode: formattedCode }, { tokenHash: hashSecret(formattedCode) });
      if (cleanCode && cleanCode !== formattedCode) orFilters.push({ voucherCode: cleanCode }, { tokenHash: hashSecret(cleanCode) });
      voucher = await Voucher.findOne({ $or: orFilters }).select("+passwordHash +tokenHash").lean();
      if (voucher?.hotspotAccountId) {
        const acct = await HotspotAccount.findById(voucher.hotspotAccountId).select("accessStatus totalBytes dataLimitBytes expiresAt").lean();
        if (acct) {
          voucher.accountStatus =
            acct.accessStatus === "active" && acct.dataLimitBytes != null && acct.totalBytes >= acct.dataLimitBytes
              ? "exhausted"
              : acct.accessStatus;
        }
      }
    }

    if (voucher) {
      const suppliedUpper = hashSecret(password.trim().toUpperCase());
      const suppliedExact = hashSecret(password);
      if (safeEqualString(suppliedUpper, voucher.passwordHash) || safeEqualString(suppliedExact, voucher.passwordHash)) {
        await validateVoucherEligibility(voucher, "username", ipAddress, now);
        return ensureLinkedEntitlementAndSession({
          voucher,
          authMethod: "voucher",
          ipAddress,
          userAgent,
          chapId,
          chapChallenge,
          rawPasswordForChap: password.trim().toUpperCase(),
          now,
        });
      }
      await logDeniedAttempt(voucher._id ?? voucher.id, "username", "invalid_password", ipAddress);
      throw new HttpError(401, "Invalid username or password.");
    }

    // Fall back to unified Customer Account login (same auth system!)
    if (customerAuthService?.loginWithPassword) {
      const login = await customerAuthService.loginWithPassword({
        identifier: rawUser,
        password,
        userAgent,
        ipAddress,
      });
      return {
        authenticated: true,
        mode: isUsingDevStorage() ? "local-simulation" : "live",
        authMethod: "password",
        routerConfirmed: false,
        customer: login.customer,
        session: login.session,
        rawToken: login.rawToken,
      };
    }

    throw new HttpError(401, "Invalid username or password.");
  }

  async function authenticateWithQrToken({
    token,
    ipAddress = "",
    userAgent = "",
  }) {
    const raw = typeof token === "string" ? token.trim() : "";
    // Support scanning full URL containing ?qr=...
    let extractedToken = raw;
    if (/^https?:\/\//i.test(raw) || raw.startsWith("/")) {
      try {
        const parsed = new URL(raw, "https://xlink.local");
        const param = parsed.searchParams.get("qr");
        if (param) extractedToken = param;
      } catch {
        // leave extractedToken as raw
      }
    }
    const payload = verifyQrTokenSignature(extractedToken);
    if (!payload) {
      await logDeniedAttempt(null, "qr", "invalid_signature", ipAddress);
      throw new HttpError(401, "This QR code is invalid or tampered with.");
    }
    const now = new Date();
    if (payload.exp * 1000 <= now.getTime()) {
      await logDeniedAttempt(payload.vid, "qr", "qr_expired", ipAddress);
      throw new HttpError(403, "This QR login code has expired. Please use your voucher code or request a new QR code.");
    }

    const presentedHash = hashSecret(extractedToken);
    let voucher = null;
    if (isUsingDevStorage()) {
      voucher = devStorage.devData.findRawVoucherById(payload.vid);
    } else if (mongoose.isValidObjectId(payload.vid)) {
      voucher = await Voucher.findById(payload.vid).select("+qrTokenHash +passwordHash").lean();
      if (voucher?.hotspotAccountId) {
        const acct = await HotspotAccount.findById(voucher.hotspotAccountId).select("accessStatus totalBytes dataLimitBytes expiresAt").lean();
        if (acct) {
          voucher.accountStatus =
            acct.accessStatus === "active" && acct.dataLimitBytes != null && acct.totalBytes >= acct.dataLimitBytes
              ? "exhausted"
              : acct.accessStatus;
          if (acct.expiresAt && !voucher.expiresAt) voucher.expiresAt = acct.expiresAt;
        }
      }
    }

    if (!voucher) {
      await logDeniedAttempt(payload.vid, "qr", "voucher_not_found", ipAddress);
      throw new HttpError(404, "Voucher linked to this QR code was not found.");
    }
    if (voucher.qrRevokedAt) {
      await logDeniedAttempt(voucher._id ?? voucher.id, "qr", "qr_revoked", ipAddress);
      throw new HttpError(403, "This QR code has been revoked by an administrator.");
    }
    if (Number(voucher.qrTokenVersion ?? 1) !== Number(payload.ver) || voucher.qrTokenId !== payload.jti) {
      await logDeniedAttempt(voucher._id ?? voucher.id, "qr", "qr_superseded", ipAddress);
      throw new HttpError(403, "This QR code is no longer valid because a newer one was generated.");
    }
    if (voucher.qrTokenHash && !safeEqualString(presentedHash, voucher.qrTokenHash)) {
      await logDeniedAttempt(voucher._id ?? voucher.id, "qr", "qr_hash_mismatch", ipAddress);
      throw new HttpError(401, "This QR code could not be verified.");
    }
    if (voucher.qrUsedAt) {
      await logDeniedAttempt(voucher._id ?? voucher.id, "qr", "qr_replay_blocked", ipAddress);
      throw new HttpError(409, "This single-use QR login code has already been used.");
    }
    if (voucher.qrExpiresAt && new Date(voucher.qrExpiresAt) <= now) {
      await logDeniedAttempt(voucher._id ?? voucher.id, "qr", "qr_expired", ipAddress);
      throw new HttpError(403, "This QR login code has expired.");
    }

    await validateVoucherEligibility(voucher, "qr", ipAddress, now);

    // Atomically mark QR as consumed (replay protection) in MongoDB
    if (!isUsingDevStorage()) {
      const claimed = await Voucher.findOneAndUpdate(
        {
          _id: voucher._id,
          qrTokenId: payload.jti,
          qrTokenVersion: payload.ver,
          qrUsedAt: null,
          qrRevokedAt: null,
          disabled: false,
        },
        { $set: { qrUsedAt: now } },
        { returnDocument: "after" },
      ).lean();
      if (!claimed) {
        await logDeniedAttempt(voucher._id, "qr", "qr_replay_race", ipAddress);
        throw new HttpError(409, "This single-use QR login code has already been used.");
      }
      voucher = claimed;
    }

    return ensureLinkedEntitlementAndSession({
      voucher,
      authMethod: "qr",
      ipAddress,
      userAgent,
      now,
    });
  }

  return {
    generateVoucherBatch,
    issueVoucherForPurchase,
    listVouchers,
    getVoucherDetail,
    revokeVoucher,
    revokeQrToken,
    regenerateQrToken,
    resendVoucherSms,
    authenticateWithVoucherCode,
    authenticateWithUsernamePassword,
    authenticateWithQrToken,
    verifyQrTokenSignature,
    renderQrDataUrl,
    buildQrPortalUrl,
  };
}
