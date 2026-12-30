import express from "express";
import bcrypt from "bcryptjs";
import { HttpError } from "./errors.js";
import { requireAdmin } from "./admin.js";

export function createLocalRouter({
  localRepository,
  userRepository,
  customerAuthService = null,
  credentialSmsQueue = null,
  voucherService = null,
}) {
  const router = express.Router();
  const requireLocalAdmin = requireAdmin(userRepository);

  router.post("/checkout", async (request, response, next) => {
    try {
      const { packageId, phone, recipientPhone, promotionCode, language } = request.body ?? {};
      if (
        typeof packageId !== "string" ||
        typeof phone !== "string" ||
        (recipientPhone !== undefined && typeof recipientPhone !== "string") ||
        (promotionCode !== undefined && typeof promotionCode !== "string") ||
        (language !== undefined && !["en", "fr"].includes(language)) ||
        Object.keys(request.body ?? {}).some(
          (key) => !["packageId", "phone", "recipientPhone", "promotionCode", "language"].includes(key),
        )
      ) {
        throw new HttpError(400, "Choose a package and enter a valid Mobile Money number and recipient.");
      }
      const result = await localRepository.createPurchase({ packageId, phone, recipientPhone, promotionCode, language });
      let accountProvisioned = false;
      let credentialsSmsStatus = "not_needed";
      if (customerAuthService?.ensureCustomerAccount) {
        try {
          const targetPhone = recipientPhone || phone;
          const ensured = await customerAuthService.ensureCustomerAccount({
            phoneNumber: targetPhone,
            preferredLanguage: language || "en",
          });
          accountProvisioned = Boolean(ensured?.issuedCredentials);
          if (ensured?.issuedCredentials && credentialSmsQueue?.enqueueAndSend) {
            const delivery = await credentialSmsQueue.enqueueAndSend({
              customerId: ensured.customer._id ?? ensured.customer.id,
              recipientPhone: ensured.customer.phoneNumber,
              username: ensured.issuedCredentials.username,
              temporaryPassword: ensured.issuedCredentials.temporaryPassword,
              purpose: "account_setup",
              language: language || "en",
              reference: result.reference,
              idempotencyKey: `setup-${result.reference}`,
            });
            credentialsSmsStatus = delivery?.status || "queued";
          }
        } catch {
          // Do not fail a completed purchase if credential SMS cannot be sent
        }
      }
      let voucher = null;
      if (voucherService?.issueVoucherForPurchase) {
        try {
          const originHeader = request.get("origin");
          const forwardedHost = request.get("x-forwarded-host")?.split(",")[0]?.trim();
          const host = forwardedHost || request.get("host");
          const proto = request.get("x-forwarded-proto")?.split(",")[0]?.trim() || request.protocol || "https";
          const origin = originHeader && /^https?:\/\//i.test(originHeader)
            ? originHeader.replace(/\/+$/, "")
            : host
              ? `${proto}://${host}`
              : "";
          voucher = await voucherService.issueVoucherForPurchase({
            customerId: result.customerId,
            transactionId: result.transactionId,
            hotspotAccountId: result.hotspotAccountId,
            packageId: result.packageId || packageId,
            credentials: { username: result.username, password: result.password },
            amountPesewas: result.amountPesewas,
            expiresAt: result.expiresAt,
            origin,
          });
        } catch {
          // Do not fail completed purchase if QR voucher rendering hits an unexpected error
        }
      }
      response.status(201).json({
        ...result,
        ...(voucher ? { voucher: { ...voucher, password: result.password } } : {}),
        mode: "local-simulation",
        accountProvisioned,
        credentialsSmsStatus,
      });
    } catch (error) {
      next(asClientError(error));
    }
  });

  router.post("/customer/access", async (request, response, next) => {
    try {
      const { username, password } = request.body ?? {};
      if (
        typeof username !== "string" ||
        typeof password !== "string" ||
        Object.keys(request.body ?? {}).some((key) => !["username", "password"].includes(key))
      ) {
        throw new HttpError(400, "Enter your username and password.");
      }
      response.json(await localRepository.lookupCustomerAccess({ username, password }));
    } catch (error) {
      next(asClientError(error, 401));
    }
  });

  router.get("/admin/workspace", requireLocalAdmin, async (_request, response, next) => {
    try {
      response.json(await localRepository.getWorkspace());
    } catch (error) {
      next(error);
    }
  });

  router.post("/admin/vouchers", requireLocalAdmin, async (request, response, next) => {
    try {
      const { packageId, count, expiresAt } = request.body ?? {};
      if (
        typeof packageId !== "string" ||
        (count !== undefined && (!Number.isSafeInteger(count) || count < 1 || count > 100)) ||
        (expiresAt !== undefined &&
          (typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt)))) ||
        Object.keys(request.body ?? {}).some(
          (key) => !["packageId", "count", "expiresAt"].includes(key),
        )
      ) {
        throw new HttpError(400, "Provide an enabled package, a voucher count from 1 to 100, and a valid optional expiry.");
      }
      const vouchers = await localRepository.createVoucher({
        packageId,
        count,
        expiresAt,
        actorId: request.admin.id,
      });
      response.status(201).json({ vouchers });
    } catch (error) {
      next(asClientError(error));
    }
  });

  router.post("/admin/promotions", requireLocalAdmin, async (request, response, next) => {
    try {
      const { code, percentOff } = request.body ?? {};
      if (
        typeof code !== "string" ||
        !/^[A-Za-z0-9_-]{3,20}$/.test(code) ||
        !Number.isSafeInteger(percentOff) ||
        percentOff < 1 ||
        percentOff > 90 ||
        Object.keys(request.body ?? {}).some((key) => !["code", "percentOff"].includes(key))
      ) {
        throw new HttpError(400, "Enter a 3–20 character promotion code and a discount from 1% to 90%.");
      }
      const promotion = await localRepository.createPromotion({
        code,
        percentOff,
        actorId: request.admin.id,
      });
      response.status(201).json({ promotion });
    } catch (error) {
      next(asClientError(error));
    }
  });

  router.delete(
    "/admin/promotions/:code",
    requireLocalAdmin,
    async (request, response, next) => {
      try {
        const disabled = await localRepository.disablePromotion(
          request.params.code,
          request.admin.id,
        );
        if (!disabled) throw new HttpError(404, "Promotion not found.");
        response.json({ disabled: true });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post("/admin/staff", requireLocalAdmin, async (request, response, next) => {
    try {
      if (request.admin.role !== "owner") {
        throw new HttpError(403, "Only the owner can add local staff accounts.");
      }
      const { email, password, role } = request.body ?? {};
      if (
        typeof email !== "string" ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        email.length > 254 ||
        typeof password !== "string" ||
        password.length < 14 ||
        password.length > 72 ||
        !["administrator", "support"].includes(role) ||
        Object.keys(request.body ?? {}).some(
          (key) => !["email", "password", "role"].includes(key),
        )
      ) {
        throw new HttpError(400, "Provide a valid email, a 14–72 character password, and a staff role.");
      }
      const staff = await localRepository.createStaff({
        email: email.trim().toLowerCase(),
        passwordHash: await bcrypt.hash(password, 12),
        role,
        actorId: request.admin.id,
      });
      response.status(201).json({ staff });
    } catch (error) {
      next(asClientError(error));
    }
  });

  router.delete(
    "/admin/staff/:id",
    requireLocalAdmin,
    async (request, response, next) => {
      try {
        if (request.admin.role !== "owner") {
          throw new HttpError(403, "Only the owner can disable local staff accounts.");
        }
        const disabled = await localRepository.disableStaff(
          request.params.id,
          request.admin.id,
        );
        if (!disabled) throw new HttpError(404, "Active staff account not found.");
        response.json({ disabled: true });
      } catch (error) {
        next(error);
      }
    },
  );

  router.delete(
    "/admin/vouchers/:code",
    requireLocalAdmin,
    async (request, response, next) => {
      try {
        const disabled = await localRepository.disableVoucher(
          request.params.code,
          request.admin.id,
        );
        if (!disabled) throw new HttpError(404, "Voucher not found.");
        response.json({ disabled: true });
      } catch (error) {
        next(error);
      }
    },
  );

  router.put("/admin/settings", requireLocalAdmin, async (request, response, next) => {
    try {
      const { support, images } = request.body ?? {};
      const allowedKeys = ["support", "images"];
      if (
        Object.keys(request.body ?? {}).some((key) => !allowedKeys.includes(key)) ||
        !isSettingsRecord(support, ["phone", "hours"]) ||
        !isSettingsRecord(images, ["heroUrl", "packagesUrl"])
      ) {
        throw new HttpError(400, "Provide valid support details and image URLs.");
      }
      response.json({
        settings: await localRepository.updateSettings(
          { support, images },
          request.admin.id,
        ),
      });
    } catch (error) {
      next(asClientError(error));
    }
  });

  return router;
}

function isSettingsRecord(value, allowedFields) {
  if (value === undefined) return true;
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).every(
      (key) => allowedFields.includes(key) && typeof value[key] === "string" && value[key].length <= 500,
    )
  );
}

function asClientError(error, status = 400) {
  return error instanceof HttpError
    ? error
    : new HttpError(status, error instanceof Error ? error.message : "The local request failed.");
}
