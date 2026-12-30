import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import express from "express";
import mongoose from "mongoose";
import { Customer } from "./models/Customer.js";
import { Package } from "./models/Package.js";
import { Router } from "./models/Router.js";
import { SiteSettings } from "./models/SiteSettings.js";
import { Transaction } from "./models/Transaction.js";
import { HttpError } from "./errors.js";
import {
  createAccessCredentials,
  decryptAccessCredentials,
  encryptAccessCredentials,
} from "./accessCredentials.js";
import {
  assertHotspotAccountIdentity,
  createMongoHotspotAccountRepository,
  extractHotspotAccountIdentity,
  syncPaidHotspotAccount,
} from "./hotspotAccounts.js";
import {
  buildAutomatedSms,
  formatSmsAmount,
  normalizeLanguage,
} from "./smsTemplates.js";

const paystackBaseUrl = "https://api.paystack.co";

export function createPaymentRouter({
  paymentRepository = {
    create: (input) => Transaction.create(input),
    findByReference: (reference) =>
      Transaction.findOne({ reference }).select("+accessCredentialsEncrypted"),
    updatePending: (reference, update) =>
      Transaction.findOneAndUpdate(
        { reference, status: "pending" },
        { $set: update },
        { returnDocument: "after", runValidators: true },
      ),
    markPaid: (reference, verifiedAt, credentialData) =>
      Transaction.findOneAndUpdate(
        { reference, status: "pending" },
        { $set: { status: "success", verifiedAt, ...credentialData } },
        { returnDocument: "after", runValidators: true },
      ).select("+accessCredentialsEncrypted"),
    markActivation: (id, status, errorCode = null, lastCommandId = undefined) =>
      Transaction.findByIdAndUpdate(
        id,
        {
          $set: {
            activationStatus: status,
            errorCode,
            ...(lastCommandId !== undefined ? { lastCommandId } : {}),
          },
          $inc: { activationAttempts: 1 },
        },
        { returnDocument: "after", runValidators: true },
      ),
    markSms: (id, status, errorCode = null) =>
      Transaction.findByIdAndUpdate(
        id,
        { $set: { smsStatus: status, smsErrorCode: errorCode } },
        { returnDocument: "after", runValidators: true },
      ),
    consumeAutoConnect: (reference, tokenHash) =>
      Transaction.findOneAndUpdate(
        {
          reference,
          status: "success",
          activationStatus: "active",
          autoConnectTokenHash: tokenHash,
          autoConnectUsedAt: null,
        },
        {
          $set: { autoConnectUsedAt: new Date() },
          $unset: { autoConnectTokenHash: 1 },
        },
        { returnDocument: "after", runValidators: true },
      ).select("+accessCredentialsEncrypted"),
  },
  packageRepository = {
    findEnabledById: (id) => Package.findOne({ _id: id, enabled: true }).lean(),
  },
  paymentRouterId = process.env.ROUTER_CONNECTOR_ROUTER_ID,
  paymentRouterRepository = {
    findEnabledMikroTikById: (id) =>
      Router.findOne({ _id: id, enabled: true, vendor: "mikrotik" }).lean(),
  },
  customerRepository = {
    findOrCreate: (phoneNumber, preferredLanguage = "en") =>
      Customer.findOneAndUpdate(
        { phoneNumber },
        {
          $setOnInsert: { phoneNumber, status: "active", preferredLanguage: normalizeLanguage(preferredLanguage) },
        },
        { returnDocument: "after", upsert: true, setDefaultsOnInsert: true },
      ),
  },
  hotspotAccountRepository = createMongoHotspotAccountRepository(),
  compensationSettingsRepository = {
    async getCustomerCompensationRatePercent() {
      if (mongoose.connection.readyState !== 1) return 0;
      const settings = await SiteSettings.findOne({ key: "default" })
        .select("customerCompensationRatePercent")
        .lean();
      return settings?.customerCompensationRatePercent ?? 0;
    },
  },
  accessProvisioning,
  smsSender,
  smsService = null,
  notificationService = null,
  usageAccountingService = null,
  customerAuthService = null,
  credentialSmsQueue = null,
  voucherService = null,
  getSettings = null,
  paystackSecretKey = process.env.PAYSTACK_SECRET_KEY,
  credentialEncryptionKey = process.env.ACCESS_CREDENTIAL_ENCRYPTION_KEY,
  callbackUrl = process.env.PAYSTACK_CALLBACK_URL,
  fetchImpl = globalThis.fetch,
} = {}) {
  const router = express.Router();

  router.post("/initialize", express.json({ limit: "16kb", strict: true }), async (request, response, next) => {
    try {
      const {
        packageId,
        phone,
        recipientPhone,
        buyingForSomeoneElse,
        email,
        autoConnectToken,
        language,
      } = request.body ?? {};
      const suppliedEmail = typeof email === "string" ? email.trim() : "";
      if (
        Object.keys(request.body ?? {}).some((key) =>
          !["packageId", "phone", "recipientPhone", "buyingForSomeoneElse", "email", "autoConnectToken", "language"].includes(key),
        ) ||
        typeof packageId !== "string" ||
        !mongoose.isValidObjectId(packageId) ||
        typeof phone !== "string" ||
        typeof buyingForSomeoneElse !== "boolean" ||
        (buyingForSomeoneElse && typeof recipientPhone !== "string") ||
        (recipientPhone !== undefined && typeof recipientPhone !== "string") ||
        (language !== undefined && !["en", "fr"].includes(language)) ||
        (autoConnectToken !== undefined &&
          (typeof autoConnectToken !== "string" || !/^[a-f0-9]{64}$/i.test(autoConnectToken))) ||
        (email !== undefined && email !== null && typeof email !== "string") ||
        (suppliedEmail.length > 0 &&
          (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(suppliedEmail) || suppliedEmail.length > 254))
      ) {
        throw new HttpError(400, "Provide a valid package, buyer mobile number, and purchase recipient.");
      }
      const preferredLanguage = normalizeLanguage(language);

      const buyerPhone = normalizeGhanaPhone(phone);
      const accessPhone = buyingForSomeoneElse
        ? normalizeGhanaPhone(recipientPhone)
        : buyerPhone;
      if (
        !accessProvisioning ||
        typeof accessProvisioning.isReady !== "function" ||
        typeof accessProvisioning.activate !== "function"
      ) {
        throw new HttpError(503, "Online checkout is disabled until a live hotspot router is configured.");
      }
      const plan = await packageRepository.findEnabledById(packageId);
      if (!plan) throw new HttpError(404, "The selected package is unavailable.");

      if (!mongoose.isValidObjectId(paymentRouterId)) {
        throw new HttpError(503, "Online checkout is disabled until its RouterOS target is configured.");
      }
      const paymentRouter = await paymentRouterRepository.findEnabledMikroTikById(paymentRouterId);
      if (!paymentRouter) {
        throw new HttpError(503, "The configured payment router is unavailable or disabled.");
      }
      if (!(await accessProvisioning.isReady(plan, paymentRouter))) {
        throw new HttpError(503, "Online checkout is disabled until a live hotspot router is configured.");
      }
      if (!smsSender || typeof smsSender.send !== "function") {
        throw new HttpError(503, "Online checkout is disabled until purchase SMS delivery is configured.");
      }
      if (typeof credentialEncryptionKey !== "string" || credentialEncryptionKey.length < 32) {
        throw new HttpError(503, "Online checkout is disabled until access credential encryption is configured.");
      }
      if (!paystackSecretKey || !callbackUrl) {
        throw new HttpError(503, "Online checkout is not configured. No payment has been taken.");
      }
      if (typeof fetchImpl !== "function") {
        throw new HttpError(503, "Payment service is unavailable.");
      }

      let callback;
      try {
        callback = new URL(callbackUrl);
      } catch {
        throw new HttpError(503, "The payment return URL is invalid.");
      }
      if (
        callback.protocol !== "https:" &&
        !(callback.protocol === "http:" && ["localhost", "127.0.0.1", "::1"].includes(callback.hostname))
      ) {
        throw new HttpError(503, "The payment return URL must use HTTPS.");
      }

      const compensationRatePercent =
        await compensationSettingsRepository.getCustomerCompensationRatePercent();
      if (
        typeof compensationRatePercent !== "number" ||
        !Number.isFinite(compensationRatePercent) ||
        compensationRatePercent < 0 ||
        compensationRatePercent > 100
      ) {
        throw new HttpError(500, "Customer compensation settings are invalid.");
      }

      const customer = await customerRepository.findOrCreate(accessPhone, preferredLanguage);
      if (customer && language && customer.preferredLanguage !== preferredLanguage && typeof customer.save === "function") {
        customer.preferredLanguage = preferredLanguage;
        await customer.save().catch(() => {});
      }
      if (notificationService && customer?.createdAt && Date.now() - new Date(customer.createdAt).getTime() < 5000) {
        void notificationService.create({
          type: "customer_new",
          severity: "low",
          title: "New customer registered",
          message: `Customer ${accessPhone} (${preferredLanguage.toUpperCase()}) initiated a checkout for ${plan.name}.`,
          link: "/admin/customers",
          metadata: { customerId: String(customer._id ?? customer.id), phoneNumber: accessPhone, preferredLanguage },
          dedupeKey: `customer-new-${String(customer._id ?? customer.id)}`,
        });
      }
      const reference = `XL-${Date.now()}-${randomBytes(8).toString("hex")}`;
      const transaction = await paymentRepository.create({
        reference,
        customerId: customer._id ?? customer.id,
        buyerPhone,
        recipientPhone: accessPhone,
        buyingForSomeoneElse,
        packageId: plan._id ?? plan.id,
        routerId: paymentRouter._id ?? paymentRouter.id,
        packageSnapshot: {
          name: plan.name,
          durationSeconds: plan.durationSeconds,
          dataLimitBytes: plan.dataLimitBytes ?? null,
        },
        amountPesewas: plan.pricePesewas,
        compensationRatePercent,
        compensationPesewas: 0,
        preferredLanguage,
        ...(autoConnectToken
          ? {
              autoConnectTokenHash: createHash("sha256")
                .update(autoConnectToken, "utf8")
                .digest("hex"),
            }
          : {}),
        currency: "GHS",
        provider: "paystack",
        status: "pending",
        activationStatus: "pending",
        smsStatus: "pending",
      });

      let providerResponse;
      try {
        providerResponse = await fetchImpl(`${paystackBaseUrl}/transaction/initialize`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${paystackSecretKey}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            email: suppliedEmail || `${buyerPhone.replace(/^\+/, "")}@customers.xlinkhotspot.com`,
            amount: plan.pricePesewas,
            currency: "GHS",
            reference,
            callback_url: callback.toString(),
            metadata: {
              buyerPhone,
              recipientPhone: accessPhone,
              buyingForSomeoneElse,
              packageId: String(plan._id ?? plan.id),
              language: preferredLanguage,
            },
          }),
          signal: AbortSignal.timeout(10000),
        });
      } catch {
        await paymentRepository.updatePending(reference, {
          status: "failed",
          errorCode: "provider_unavailable",
        });
        throw new HttpError(503, "Payment service is temporarily unavailable. No payment was taken.");
      }

      const providerPayload = await readProviderJson(providerResponse);
      let authorizationUrl;
      try {
        authorizationUrl = new URL(providerPayload?.data?.authorization_url);
      } catch {
        authorizationUrl = null;
      }
      if (
        !providerResponse.ok ||
        providerPayload?.status !== true ||
        authorizationUrl?.protocol !== "https:" ||
        authorizationUrl?.hostname !== "checkout.paystack.com" ||
        typeof providerPayload?.data?.reference !== "string"
      ) {
        await paymentRepository.updatePending(reference, {
          status: "failed",
          errorCode: "initialization_failed",
        });
        throw new HttpError(502, "The payment provider could not start checkout.");
      }
      if (providerPayload.data.reference !== reference) {
        await paymentRepository.updatePending(reference, {
          status: "failed",
          errorCode: "reference_mismatch",
        });
        throw new HttpError(502, "The payment provider returned an invalid checkout reference.");
      }

      await paymentRepository.updatePending(reference, {
        providerReference: providerPayload.data.reference,
      });
      response.status(201).json({
        authorizationUrl: authorizationUrl.toString(),
        reference,
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/status/:reference", async (request, response, next) => {
    try {
      const { reference } = request.params;
      if (typeof reference !== "string" || !/^XL-\d{13}-[a-f0-9]{16}$/.test(reference)) {
        throw new HttpError(400, "Invalid payment reference.");
      }
      const transaction = await paymentRepository.findByReference(reference);
      if (!transaction) throw new HttpError(404, "Payment record not found.");
      response.json({
        reference: transaction.reference,
        status: transaction.status,
        activationStatus: transaction.activationStatus,
        smsStatus: transaction.smsStatus ?? "not_configured",
        packageName: transaction.packageSnapshot.name,
      });
    } catch (error) {
      next(error);
    }
  });

  router.post(
    "/auto-connect/:reference",
    express.json({ limit: "4kb", strict: true }),
    async (request, response, next) => {
      try {
        const { reference } = request.params;
        const { token, chapId, chapChallenge } = request.body ?? {};
        if (
          typeof reference !== "string" ||
          !/^XL-\d{13}-[a-f0-9]{16}$/.test(reference) ||
          Object.keys(request.body ?? {}).some(
            (key) => !["token", "chapId", "chapChallenge"].includes(key),
          ) ||
          typeof token !== "string" ||
          !/^[a-f0-9]{64}$/i.test(token) ||
          typeof chapId !== "string" ||
          !/^(?:0|[1-9]\d{0,2})$/.test(chapId) ||
          Number(chapId) > 255 ||
          typeof chapChallenge !== "string" ||
          !/^[a-f0-9]{32}$/i.test(chapChallenge)
        ) {
          throw new HttpError(400, "Automatic hotspot sign-in details are invalid.");
        }
        if (typeof paymentRepository.consumeAutoConnect !== "function") {
          throw new HttpError(503, "Automatic hotspot sign-in is unavailable.");
        }
        const transaction = await paymentRepository.consumeAutoConnect(
          reference,
          createHash("sha256").update(token, "utf8").digest("hex"),
        );
        if (!transaction) {
          throw new HttpError(404, "Automatic hotspot sign-in is unavailable or already used.");
        }
        const credentials = transaction.accessCredentialsEncrypted
          ? decryptAccessCredentials(
              transaction.accessCredentialsEncrypted,
              credentialEncryptionKey,
              transaction.reference,
            )
          : null;
        if (!credentials) {
          throw new HttpError(500, "Hotspot credentials could not be loaded.");
        }
        const chapResponse = createHash("md5")
          .update(`${chapId}${credentials.password}${chapChallenge}`, "utf8")
          .digest("hex");
        response.json({ username: credentials.username, chapResponse });
      } catch (error) {
        next(error);
      }
    },
  );

  router.post("/webhook", express.raw({ type: "application/json", limit: "64kb" }), async (request, response, next) => {
    try {
      if (!paystackSecretKey || !Buffer.isBuffer(request.body)) {
        throw new HttpError(400, "Invalid payment notification.");
      }
      const signature = request.get("x-paystack-signature");
      if (!isValidPaystackSignature(request.body, signature, paystackSecretKey)) {
        throw new HttpError(401, "Invalid payment notification signature.");
      }

      let event;
      try {
        event = JSON.parse(request.body.toString("utf8"));
      } catch {
        throw new HttpError(400, "Invalid payment notification.");
      }
      if (event?.event !== "charge.success" || typeof event?.data?.reference !== "string") {
        response.status(200).json({ received: true });
        return;
      }

      const transaction = await paymentRepository.findByReference(event.data.reference);
      if (!transaction) throw new HttpError(404, "Payment record not found.");
      if (transaction.status === "success") {
        if (transaction.activationStatus === "failed" && accessProvisioning?.activate) {
          let credentials = null;
          try {
            credentials = transaction.accessCredentialsEncrypted
              ? decryptAccessCredentials(
                  transaction.accessCredentialsEncrypted,
                  credentialEncryptionKey,
                  transaction.reference,
                )
              : null;
          } catch {
            credentials = null;
          }
          if (credentials) {
            try {
              const identity = extractHotspotAccountIdentity(transaction, credentials);
              assertHotspotAccountIdentity(identity, { requireDuration: true });
              const existingAccount = await hotspotAccountRepository.findForTransaction(identity);
              if (
                existingAccount?.transactionId &&
                String(existingAccount.transactionId) !== String(identity.transactionId)
              ) {
                throw new HttpError(
                  409,
                  "A hotspot account for this router and username is already linked to another transaction.",
                );
              }
              if (existingAccount && ["expired", "revoked"].includes(existingAccount.accessStatus)) {
                if (!existingAccount.transactionId) {
                  await hotspotAccountRepository.backfillTransactionId(
                    existingAccount._id ?? existingAccount.id,
                    identity.transactionId,
                  );
                }
              } else if (existingAccount && existingAccount.accessStatus === "active") {
                if (!existingAccount.transactionId) {
                  await hotspotAccountRepository.backfillTransactionId(
                    existingAccount._id ?? existingAccount.id,
                    identity.transactionId,
                  );
                }
                await paymentRepository.markActivation(transaction._id ?? transaction.id, "active");
                transaction.activationStatus = "active";
              } else {
                const activation = await accessProvisioning.activate(transaction, credentials);
                if (
                  activation === true ||
                  (typeof activation === "object" && activation !== null && activation.active === true)
                ) {
                  const synced = await syncPaidHotspotAccount({
                    transaction,
                    credentials,
                    status: "active",
                    activatedAt: new Date(),
                    hotspotAccountRepository,
                  });
                  if (!["expired", "revoked"].includes(synced.account.accessStatus)) {
                    const cmdId = typeof activation === "object" ? activation.commandId ?? undefined : undefined;
                    await paymentRepository.markActivation(
                      transaction._id ?? transaction.id,
                      "active",
                      null,
                      cmdId,
                    );
                    transaction.activationStatus = "active";
                    transaction.errorCode = null;
                    if (cmdId !== undefined) transaction.lastCommandId = cmdId;
                  }
                }
              }
            } catch (error) {
              const isUncertain = error?.uncertain === true || error?.errorCode === "activation_uncertain";
              const errorCode = isUncertain ? "activation_uncertain" : "activation_failed";
              const cmdId = error?.commandId ?? undefined;
              await paymentRepository.markActivation(
                transaction._id ?? transaction.id,
                "failed",
                errorCode,
                cmdId,
              );
              transaction.errorCode = errorCode;
              if (cmdId !== undefined) transaction.lastCommandId = cmdId;
              console.error("Paid hotspot purchase retry could not be completed.", {
                transactionId: String(transaction._id ?? transaction.id),
                error: error instanceof Error ? error.name : "Error",
                errorCode,
              });
              // Activation remains failed and can be reconciled/retried safely from the admin module.
            }
          }
        }
        const smsStatus = await sendPurchaseSms({
          transaction,
          smsSender,
          smsService,
          paymentRepository,
          credentialEncryptionKey,
          notificationService,
          getSettings,
        });
        response.status(200).json({
          received: true,
          smsStatus,
          ...(transaction.errorCode === "activation_uncertain" && transaction.activationStatus !== "active"
            ? { activationUncertain: true }
            : {}),
        });
        return;
      }
      if (transaction.status !== "pending") {
        response.status(200).json({ received: true });
        return;
      }

      const verified = await verifyWithPaystack({
        reference: transaction.providerReference ?? transaction.reference,
        paystackSecretKey,
        fetchImpl,
      });
      if (
        verified?.status !== true ||
        verified?.data?.status !== "success" ||
        verified.data.amount !== transaction.amountPesewas ||
        verified.data.currency !== "GHS" ||
        verified.data.reference !== (transaction.providerReference ?? transaction.reference)
      ) {
        throw new HttpError(400, "Payment verification did not match the stored transaction.");
      }

      const credentials = createAccessCredentials();
      const encryptedCredentials = encryptAccessCredentials(
        credentials,
        credentialEncryptionKey,
        transaction.reference,
      );
      const paidTransaction = await paymentRepository.markPaid(transaction.reference, new Date(), {
        accessUsername: credentials.username,
        accessCredentialsEncrypted: encryptedCredentials,
        compensationPesewas: Math.round(
          transaction.amountPesewas * (transaction.compensationRatePercent ?? 0) / 100,
        ),
      });
      if (!paidTransaction) {
        response.status(200).json({ received: true });
        return;
      }

      let activationStatus = "failed";
      let routerActivated = false;
      let activationUncertain = false;
      try {
        const activation = await accessProvisioning.activate(paidTransaction, credentials);
        if (
          activation !== true &&
          (typeof activation !== "object" || activation === null || activation.active !== true)
        ) {
          throw new Error("Hotspot provisioning did not confirm activation.");
        }
        routerActivated = true;
        const cmdId = typeof activation === "object" ? activation.commandId ?? undefined : undefined;
        const synced = await syncPaidHotspotAccount({
          transaction: paidTransaction,
          credentials,
          status: "active",
          activatedAt: new Date(),
          hotspotAccountRepository,
        });
        await paymentRepository.markActivation(
          paidTransaction._id ?? paidTransaction.id,
          "active",
          null,
          cmdId,
        );
        activationStatus = "active";
        if (voucherService?.issueVoucherForPurchase) {
          try {
            await voucherService.issueVoucherForPurchase({
              customerId: paidTransaction.customerId ?? null,
              transactionId: paidTransaction._id ?? paidTransaction.id,
              hotspotAccountId: synced?.account?._id ?? synced?.account?.id ?? null,
              packageId: paidTransaction.packageId,
              credentials,
              amountPesewas: paidTransaction.amountPesewas,
              expiresAt: synced?.account?.expiresAt ?? null,
            });
          } catch (voucherErr) {
            console.error("Could not issue voucher for paid transaction.", {
              transactionId: String(paidTransaction._id ?? paidTransaction.id),
              error: voucherErr instanceof Error ? voucherErr.name : "Error",
            });
          }
        }
      } catch (error) {
        activationUncertain =
          !routerActivated &&
          (error?.uncertain === true || error?.errorCode === "activation_uncertain");
        const errorCode = routerActivated
          ? "account_record_failed"
          : activationUncertain
            ? "activation_uncertain"
            : "activation_failed";
        const cmdId = error?.commandId ?? undefined;
        console.error("Paid hotspot purchase could not be activated.", {
          transactionId: String(paidTransaction._id ?? paidTransaction.id),
          error: error instanceof Error ? error.name : "Error",
          errorCode,
        });
        if (!routerActivated) {
          try {
            await syncPaidHotspotAccount({
              transaction: paidTransaction,
              credentials,
              status: "failed",
              hotspotAccountRepository,
            });
          } catch (accountError) {
            console.error("Failed hotspot account record could not be saved.", {
              transactionId: String(paidTransaction._id ?? paidTransaction.id),
              error: accountError instanceof Error ? accountError.name : "Error",
            });
          }
        }
        await paymentRepository.markActivation(
          paidTransaction._id ?? paidTransaction.id,
          "failed",
          errorCode,
          cmdId,
        );
      }
      let credentialsSmsStatus = "not_needed";
      if (activationStatus === "active" && customerAuthService?.ensureCustomerAccount) {
        try {
          const ensured = await customerAuthService.ensureCustomerAccount({
            phoneNumber: paidTransaction.recipientPhone || paidTransaction.buyerPhone,
            preferredLanguage: paidTransaction.preferredLanguage || "en",
            existingCustomerId: paidTransaction.customerId || null,
          });
          if (ensured?.issuedCredentials && credentialSmsQueue?.enqueueAndSend) {
            const delivery = await credentialSmsQueue.enqueueAndSend({
              customerId: ensured.customer._id ?? ensured.customer.id,
              recipientPhone: ensured.customer.phoneNumber || paidTransaction.recipientPhone || paidTransaction.buyerPhone,
              username: ensured.issuedCredentials.username,
              temporaryPassword: ensured.issuedCredentials.temporaryPassword,
              purpose: "account_setup",
              language: normalizeLanguage(paidTransaction.preferredLanguage),
              reference: paidTransaction.reference,
              idempotencyKey: `setup-${paidTransaction.reference}`,
            });
            credentialsSmsStatus = delivery?.status || "queued";
          } else {
            credentialsSmsStatus = ensured?.issuedCredentials ? "not_configured" : "existing_account";
          }
        } catch (accountErr) {
          console.error("Automatic customer account setup encountered an error.", {
            transactionId: String(paidTransaction._id ?? paidTransaction.id),
            error: accountErr instanceof Error ? accountErr.name : "Error",
          });
        }
      }
      const smsStatus = await sendPurchaseSms({
        transaction: { ...paidTransaction, activationStatus },
        smsSender,
        smsService,
        paymentRepository,
        credentialEncryptionKey,
        notificationService,
        getSettings,
      });
      if (notificationService) {
        const txLang = normalizeLanguage(paidTransaction.preferredLanguage);
        void notificationService.create({
          type: "payment_success",
          severity: "low",
          title: "Payment confirmed",
          message: `${paidTransaction.packageSnapshot.name} paid (${formatSmsAmount(paidTransaction.amountPesewas, txLang)}) by ${paidTransaction.buyerPhone}. Ref: ${paidTransaction.reference}.`,
          link: "/admin/payments",
          metadata: {
            reference: paidTransaction.reference,
            amountPesewas: paidTransaction.amountPesewas,
            language: txLang,
          },
          dedupeKey: `payment-success-${paidTransaction.reference}`,
        });
        if (activationStatus !== "active") {
          void notificationService.create({
            type: "activation",
            severity: "high",
            title: "Hotspot activation failed",
            message: `Payment ${paidTransaction.reference} succeeded, but router activation needs attention.`,
            link: "/admin/payments",
            metadata: { reference: paidTransaction.reference, activationUncertain },
            dedupeKey: `activation-failed-${paidTransaction.reference}`,
          });
        }
      }
      if (usageAccountingService?.notifyCustomer && paidTransaction.customerId) {
        const pkgName = paidTransaction.packageSnapshot?.name || "Wi-Fi Package";
        void usageAccountingService.notifyCustomer({
          customerId: paidTransaction.customerId,
          type: "payment_success",
          severity: "info",
          titleEn: "Payment successful",
          titleFr: "Paiement reussi",
          messageEn: `Your payment for ${pkgName} (${formatSmsAmount(paidTransaction.amountPesewas, "en")}) succeeded. Ref: ${paidTransaction.reference}.`,
          messageFr: `Votre paiement pour ${pkgName} (${formatSmsAmount(paidTransaction.amountPesewas, "fr")}) a reussi. Ref : ${paidTransaction.reference}.`,
          dedupeKey: `payment-success-${paidTransaction.reference}`,
        }).catch(() => {});
        if (activationStatus === "active") {
          void usageAccountingService.notifyCustomer({
            customerId: paidTransaction.customerId,
            type: "package_activated",
            severity: "info",
            titleEn: "Package activated",
            titleFr: "Forfait active",
            messageEn: `Your ${pkgName} package is now active and ready to use.`,
            messageFr: `Votre forfait ${pkgName} est maintenant actif et pret a etre utilise.`,
            dedupeKey: `package-activated-${paidTransaction.reference}`,
          }).catch(() => {});
        }
      }
      response.status(200).json({
        received: true,
        activated: activationStatus === "active",
        ...(activationUncertain ? { activationUncertain: true } : {}),
        smsStatus,
        credentialsSmsStatus,
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

function normalizeGhanaPhone(value) {
  const digits = value.replace(/[^\d]/g, "");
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

function isValidPaystackSignature(body, signature, secret) {
  if (typeof signature !== "string" || !/^[a-f0-9]{128}$/i.test(signature)) return false;
  const expected = createHmac("sha512", secret).update(body).digest();
  const received = Buffer.from(signature, "hex");
  return received.length === expected.length && timingSafeEqual(received, expected);
}

async function sendPurchaseSms({
  transaction,
  smsSender,
  smsService,
  paymentRepository,
  credentialEncryptionKey,
  notificationService,
  getSettings,
}) {
  const transactionId = transaction._id ?? transaction.id;
  if (transaction.smsStatus === "sent") return "sent";

  const recipientPhone = transaction.recipientPhone ?? transaction.buyerPhone;
  if (typeof recipientPhone !== "string" || !/^\+233\d{9}$/.test(recipientPhone)) {
    await paymentRepository.markSms(transactionId, "failed", "recipient_phone_missing");
    return "failed";
  }

  const language = normalizeLanguage(transaction.preferredLanguage);
  let settings = null;
  if (typeof getSettings === "function") {
    try {
      settings = await getSettings();
    } catch {
      settings = null;
    }
  }
  const brand = settings?.portalName || settings?.businessName || "XLINK HOTSPOT";
  const credentials = transaction.accessCredentialsEncrypted
    ? decryptAccessCredentials(
        transaction.accessCredentialsEncrypted,
        credentialEncryptionKey,
        transaction.reference,
      )
    : null;

  const accessMessage = credentials
    ? buildAutomatedSms({
        templates: settings?.smsTemplates,
        key: "login_credentials",
        language,
        variables: {
          brand,
          packageName: transaction.packageSnapshot.name,
          username: credentials.username,
          password: credentials.password,
          reference: transaction.reference,
        },
      })
    : buildAutomatedSms({
        templates: settings?.smsTemplates,
        key: "payment_success",
        language,
        variables: {
          brand,
          packageName: transaction.packageSnapshot.name,
          amount: formatSmsAmount(transaction.amountPesewas, language),
          reference: transaction.reference,
        },
      });

  if (smsService) {
    try {
      const outcome = await smsService.sendSingle({
        to: recipientPhone,
        message: accessMessage,
        language,
        customerId: transaction.customerId ?? null,
        templateKey: credentials ? "login_credentials" : "payment_success",
        category: "purchase",
        source: "automated",
        reference: transaction.reference,
        idempotencyKey: transaction.reference,
      });
      const status = outcome?.record?.status;
      if (status === "sent") {
        await paymentRepository.markSms(transactionId, "sent");
        return "sent";
      }
      if (status === "not_configured") {
        await paymentRepository.markSms(transactionId, "not_configured", "sms_provider_not_configured");
        return "not_configured";
      }
      await paymentRepository.markSms(transactionId, "failed", "sms_delivery_failed");
      return "failed";
    } catch (error) {
      console.error("Purchase confirmation SMS could not be sent.", {
        transactionId: String(transactionId),
        error: error instanceof Error ? error.name : "Error",
      });
      await paymentRepository.markSms(transactionId, "failed", "sms_delivery_failed");
      return "failed";
    }
  }

  if (!smsSender || typeof smsSender.send !== "function") {
    await paymentRepository.markSms(transactionId, "not_configured", "sms_provider_not_configured");
    return "not_configured";
  }

  try {
    const result = await smsSender.send({
      to: recipientPhone,
      message: accessMessage,
      idempotencyKey: transaction.reference,
    });
    if (result !== true && (typeof result !== "object" || result === null || result.sent !== true)) {
      throw new Error("SMS provider did not accept the request.");
    }
    await paymentRepository.markSms(transactionId, "sent");
    return "sent";
  } catch (error) {
    console.error("Purchase confirmation SMS could not be sent.", {
      transactionId: String(transactionId),
      error: error instanceof Error ? error.name : "Error",
    });
    await paymentRepository.markSms(transactionId, "failed", "sms_delivery_failed");
    if (notificationService) {
      void notificationService.create({
        type: "sms_failed",
        severity: "medium",
        title: "Purchase SMS failed",
        message: `Could not send ${language.toUpperCase()} purchase SMS to ${recipientPhone} for ref ${transaction.reference}.`,
        link: "/admin/sms?tab=history",
        metadata: { reference: transaction.reference, recipientPhone, language },
        dedupeKey: `sms-failed-${transaction.reference}`,
      });
    }
    return "failed";
  }
}

async function verifyWithPaystack({ reference, paystackSecretKey, fetchImpl }) {
  let providerResponse;
  try {
    providerResponse = await fetchImpl(
      `${paystackBaseUrl}/transaction/verify/${encodeURIComponent(reference)}`,
      {
        headers: {
          Authorization: `Bearer ${paystackSecretKey}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(10000),
      },
    );
  } catch {
    throw new HttpError(503, "Payment verification is temporarily unavailable.");
  }
  const payload = await readProviderJson(providerResponse);
  if (!providerResponse.ok || payload?.status !== true) {
    throw new HttpError(503, "Payment verification is temporarily unavailable.");
  }
  return payload;
}

async function readProviderJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}
