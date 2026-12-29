import { createHash, randomBytes } from "node:crypto";
import { createAccessCredentials } from "./accessCredentials.js";
import { initialPackages } from "./initialPackageSeed.js";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  DEFAULT_SMS_PERMISSIONS,
  DEFAULT_SMS_RULES,
  getDefaultSmsTemplates,
  mergeSmsTemplates,
  normalizeLanguage,
} from "./smsTemplates.js";

function copy(value) {
  return structuredClone(value);
}

function hashCredential(value) {
  return createHash("sha256").update(value).digest("hex");
}

function normalizePhoneNumber(value) {
  const digits = value.replace(/[^\d]/g, "");
  const normalized = digits.startsWith("233")
    ? `+${digits}`
    : digits.startsWith("0")
      ? `+233${digits.slice(1)}`
      : `+233${digits}`;
  if (!/^\+233\d{9}$/.test(normalized)) {
    throw new Error("Enter a valid Ghanaian phone number.");
  }
  return normalized;
}

export function createDevelopmentStorage({ email, passwordHash }) {
  const users = new Map();
  const packages = new Map();
  const customers = new Map();
  const transactions = [];
  const accounts = [];
  const vouchers = new Map();
  const promotions = new Map();
  const routerRecords = new Map();
  const customerMessages = [];
  const auditEvents = [];
  const notifications = [];
  const smsMessages = [];
  const smsBatches = [];
  const settings = {
    images: {},
    support: { phone: "", hours: "" },
    paymentMethods: ["Local test mode"],
    customerCompensationRatePercent: 0,
    portalName: "XLINK HOTSPOT",
    heroTitle: "Stay Connected for Less.",
    portalMessage: "Fast, affordable internet for your devices.",
    logoUrl: "",
    packageDisplayEnabled: true,
    layout: {
      sectionOrder: "hero-advertisements-packages",
      heroAlignment: "left",
      heroHeight: "standard",
      advertPosition: "center",
      advertSize: "medium",
      packageColumns: 3,
      theme: "original",
      typography: "system",
    },
    advertScrollDurationSeconds: 5,
    advertisements: [],
    defaultLanguage: "en",
    supportedLanguages: ["en", "fr"],
    smsTemplates: getDefaultSmsTemplates(),
    smsPermissions: { ...DEFAULT_SMS_PERMISSIONS },
    smsRules: { ...DEFAULT_SMS_RULES },
    notificationPreferences: { ...DEFAULT_NOTIFICATION_PREFERENCES },
  };
  const ownerId = randomBytes(12).toString("hex");

  users.set(ownerId, {
    _id: ownerId,
    email,
    passwordHash,
    role: "owner",
    active: true,
    lastLoginAt: null,
  });

  for (const plan of initialPackages) {
    const id = randomBytes(12).toString("hex");
    const now = new Date();
    packages.set(id, {
      ...plan,
      _id: id,
      speedLimits: { uploadKbps: null, downloadKbps: null },
      deviceLimit: null,
      sessionPolicy: "single",
      enabled: true,
      benefits: [],
      createdAt: now,
      updatedAt: now,
    });
  }

  function recordAudit(action, resourceType, resourceId, actorId = "local-customer") {
    auditEvents.push({
      actorId: String(actorId),
      action,
      resourceType,
      resourceId: String(resourceId),
      createdAt: new Date(),
    });
  }

  function generateUniqueCredentials() {
    let credentials;
    do {
      credentials = createAccessCredentials();
    } while (
      vouchers.has(credentials.username) ||
      accounts.some((account) => account.username === credentials.username)
    );
    return credentials;
  }

  function pushNotification({
    type = "system",
    severity = "medium",
    title,
    message,
    link = "",
    metadata = null,
    recipientRoles = ["owner", "administrator", "support"],
    dedupeKey = undefined,
  }) {
    if (dedupeKey && notifications.some((item) => item.dedupeKey === dedupeKey)) {
      return null;
    }
    const entry = {
      id: `notif-${randomBytes(8).toString("hex")}`,
      type,
      severity,
      title,
      message,
      link,
      metadata,
      read: false,
      readBy: [],
      archivedBy: [],
      deletedBy: [],
      recipientRoles,
      recipientAdminId: null,
      dedupeKey,
      createdAt: new Date().toISOString(),
      source: "stored",
    };
    notifications.unshift(entry);
    if (notifications.length > 500) notifications.length = 500;
    return entry;
  }

  function issueAccess({
    phoneNumber = null,
    plan,
    paymentMethod,
    amountPesewas,
    credentials,
    language = "en",
  }) {
    const preferredLanguage = normalizeLanguage(language, settings.defaultLanguage || "en");
    const loginCredentials = credentials ?? generateUniqueCredentials();
    let customer = phoneNumber
      ? [...customers.values()].find((item) => item.phoneNumber === phoneNumber)
      : null;
    let isNewCustomer = false;
    if (phoneNumber && !customer) {
      customer = {
        _id: randomBytes(12).toString("hex"),
        phoneNumber,
        name: "",
        preferredLanguage,
        status: "active",
        createdAt: new Date(),
      };
      customers.set(customer._id, customer);
      isNewCustomer = true;
    } else if (customer && language) {
      customer.preferredLanguage = preferredLanguage;
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + plan.durationSeconds * 1000);
    const reference = `XL-LOCAL-${randomBytes(8).toString("hex").toUpperCase()}`;
    const compensationRatePercent =
      paymentMethod === "local-simulation" ? settings.customerCompensationRatePercent : 0;
    const transaction = {
      _id: randomBytes(12).toString("hex"),
      reference,
      customerId: customer?._id ?? null,
      phoneNumber,
      packageId: String(plan._id),
      packageSnapshot: {
        name: plan.name,
        durationSeconds: plan.durationSeconds,
      },
      amountPesewas,
      compensationRatePercent,
      compensationPesewas: Math.round(amountPesewas * compensationRatePercent / 100),
      originalAmountPesewas: plan.pricePesewas,
      currency: "GHS",
      provider: paymentMethod,
      status: "success",
      verifiedAt: now,
      activationStatus: "active",
      createdAt: now,
      expiresAt,
    };
    const account = {
      _id: randomBytes(12).toString("hex"),
      customerId: customer?._id ?? null,
      transactionId: transaction._id,
      packageId: String(plan._id),
      packageName: plan.name,
      username: loginCredentials.username,
      passwordHash: hashCredential(loginCredentials.password),
      activatedAt: now,
      expiresAt,
      accessStatus: "active",
    };

    transaction.preferredLanguage = preferredLanguage;
    transactions.push(transaction);
    accounts.push(account);
    recordAudit(
      paymentMethod === "local-voucher" ? "access.voucher-issued" : "purchase.local-simulated",
      paymentMethod === "local-voucher" ? "voucher-access" : "transaction",
      reference,
    );
    if (isNewCustomer && phoneNumber && settings.notificationPreferences?.customerNew !== false) {
      pushNotification({
        type: "customer_new",
        severity: "low",
        title: "New customer registered",
        message: `Customer ${phoneNumber} (${preferredLanguage.toUpperCase()}) joined via ${plan.name}.`,
        link: "/admin/customers",
        metadata: { customerId: customer._id, phoneNumber, preferredLanguage },
        dedupeKey: `customer-new-${customer._id}`,
      });
    }
    if (paymentMethod === "local-simulation" && settings.notificationPreferences?.paymentSuccess !== false) {
      pushNotification({
        type: "payment_success",
        severity: "low",
        title: "Payment confirmed",
        message: `${plan.name} purchased (${(amountPesewas / 100).toFixed(2)} GHS). Ref: ${reference}.`,
        link: "/admin/payments",
        metadata: { reference, phoneNumber, amountPesewas, language: preferredLanguage },
        dedupeKey: `payment-success-${reference}`,
      });
    }
    return {
      username: loginCredentials.username,
      password: loginCredentials.password,
      reference,
      packageName: plan.name,
      amountPesewas,
      originalAmountPesewas: plan.pricePesewas,
      expiresAt,
      phoneNumber,
      preferredLanguage,
    };
  }

  return {
    auditEvents,
    notifications,
    smsMessages,
    smsBatches,
    routerEnrollmentRepository: {
      async findRouterById(id) {
        const router = routerRecords.get(id);
        return router ? copy(router) : null;
      },
      async assignOwnerIfMissing({ routerId, ownerId: routerOwnerId }) {
        const router = routerRecords.get(routerId);
        if (!router || router.ownerId != null) return null;
        router.ownerId = String(routerOwnerId);
        router.updatedAt = new Date();
        return copy(router);
      },
      async issueToken({
        routerId,
        ownerId: routerOwnerId,
        actorId,
        tokenHash,
        createdAt,
        expiresAt,
        purpose,
        gatewayId,
        replacePending,
        allowRegistered,
      }) {
        const router = routerRecords.get(routerId);
        if (
          !router ||
          String(router.ownerId) !== String(routerOwnerId) ||
          !router.enabled ||
          (router.registrationStatus === "registered" && !allowRegistered) ||
          (
            router.registrationStatus === "pending" &&
            router.enrollmentExpiresAt &&
            new Date(router.enrollmentExpiresAt) > createdAt &&
            !replacePending
          )
        ) {
          return null;
        }
        if ([...routerRecords.values()].some((record) =>
          record._id !== routerId && record.enrollmentTokenHash === tokenHash
        )) {
          const error = new Error("Duplicate enrollment token hash.");
          error.code = 11000;
          throw error;
        }
        Object.assign(router, {
          registrationStatus: allowRegistered ? "registered" : "pending",
          enrollmentTokenHash: tokenHash,
          enrollmentCreatedAt: createdAt,
          enrollmentExpiresAt: expiresAt,
          enrollmentPurpose: purpose,
          enrollmentCreatedBy: actorId,
          enrollmentGatewayId: gatewayId ?? null,
        });
        if (!allowRegistered) {
          router.registeredAt = null;
          delete router.devicePublicKey;
        }
        router.updatedAt = new Date();
        return copy(router);
      },
      async revokeToken({ routerId, ownerId: routerOwnerId, allowRegistered = false }) {
        const router = routerRecords.get(routerId);
        if (
          !router ||
          String(router.ownerId) !== String(routerOwnerId) ||
          !["pending", "unregistered", ...(allowRegistered ? ["registered"] : [])]
            .includes(router.registrationStatus) ||
          (!router.enrollmentTokenHash && !router.installationAuthorizationHash)
        ) {
          return null;
        }
        if (!allowRegistered) router.registrationStatus = "unregistered";
        delete router.enrollmentTokenHash;
        delete router.enrollmentExpiresAt;
        delete router.enrollmentPurpose;
        delete router.enrollmentCreatedBy;
        delete router.enrollmentGatewayId;
        delete router.installationAuthorizationHash;
        delete router.installationAuthorizationExpiresAt;
        delete router.installationAuthorizationCreatedBy;
        delete router.installationAuthorizationGatewayId;
        router.updatedAt = new Date();
        return copy(router);
      },
      async findByEnrollmentTokenHash(tokenHash) {
        const router = [...routerRecords.values()].find((record) =>
          record.enrollmentTokenHash === tokenHash
        );
        return router ? copy(router) : null;
      },
      async issueInstallationAuthorization({
        routerId,
        ownerId: routerOwnerId,
        tokenHash,
        expiresAt,
        actorId,
        gatewayId,
        registrationStatus,
      }) {
        const router = routerRecords.get(routerId);
        if (
          !router ||
          String(router.ownerId) !== String(routerOwnerId) ||
          !router.enabled ||
          router.vendor !== "mikrotik" ||
          router.registrationStatus !== registrationStatus
        ) return null;
        if (registrationStatus === "pending") router.registrationStatus = "unregistered";
        delete router.enrollmentTokenHash;
        delete router.enrollmentExpiresAt;
        if (registrationStatus !== "registered") {
          delete router.enrollmentPurpose;
          delete router.enrollmentCreatedBy;
          delete router.enrollmentGatewayId;
        }
        Object.assign(router, {
          installationAuthorizationHash: tokenHash,
          installationAuthorizationExpiresAt: expiresAt,
          installationAuthorizationCreatedBy: actorId,
          installationAuthorizationGatewayId: gatewayId,
          updatedAt: new Date(),
        });
        return copy(router);
      },
      async findByInstallationAuthorizationHash(tokenHash) {
        const router = [...routerRecords.values()].find((record) =>
          record.installationAuthorizationHash === tokenHash
        );
        return router ? copy(router) : null;
      },
      async revokeInstallationAuthorization({
        routerId,
        ownerId: routerOwnerId,
        tokenHash,
      }) {
        const router = routerRecords.get(routerId);
        if (
          !router ||
          String(router.ownerId) !== String(routerOwnerId) ||
          router.installationAuthorizationHash !== tokenHash
        ) return null;
        delete router.installationAuthorizationHash;
        delete router.installationAuthorizationExpiresAt;
        delete router.installationAuthorizationCreatedBy;
        delete router.installationAuthorizationGatewayId;
        router.updatedAt = new Date();
        return copy(router);
      },
      async redeem({ tokenHash, devicePublicKey, registeredAt }) {
        const router = [...routerRecords.values()].find((record) =>
          record.enrollmentTokenHash === tokenHash
        );
        if (
          !router ||
          router.registrationStatus !== "pending" ||
          !router.enrollmentExpiresAt ||
          new Date(router.enrollmentExpiresAt) <= registeredAt ||
          !router.enabled ||
          router.ownerId == null
        ) {
          return null;
        }
        const duplicate = [...routerRecords.values()].find((record) =>
          record._id !== router._id && record.devicePublicKey === devicePublicKey
        );
        if (duplicate) {
          const error = new Error("Duplicate device public key.");
          error.code = 11000;
          throw error;
        }
        Object.assign(router, {
          registrationStatus: "registered",
          registeredAt,
          devicePublicKey,
          updatedAt: new Date(),
        });
        return copy(router);
      },
      async findByDevicePublicKey(devicePublicKey) {
        const router = [...routerRecords.values()].find((record) =>
          record.devicePublicKey === devicePublicKey
        );
        return router ? { _id: router._id } : null;
      },
      async revokePendingForDisabledRouter(routerId) {
        const router = routerRecords.get(routerId);
        if (router) {
          delete router.installationAuthorizationHash;
          delete router.installationAuthorizationExpiresAt;
          delete router.installationAuthorizationCreatedBy;
          delete router.installationAuthorizationGatewayId;
        }
        if (router?.registrationStatus === "pending") {
          router.registrationStatus = "unregistered";
          delete router.enrollmentTokenHash;
          delete router.enrollmentExpiresAt;
          delete router.enrollmentPurpose;
          delete router.enrollmentCreatedBy;
          delete router.enrollmentGatewayId;
          router.updatedAt = new Date();
        }
      },
    },
    localRepository: {
      async createPurchase({ packageId, phone, recipientPhone, promotionCode, language }) {
        const plan = packages.get(packageId);
        if (!plan || !plan.enabled) {
          throw new Error("This package is not available.");
        }
        const buyerPhoneNumber = normalizePhoneNumber(phone);
        const phoneNumber = recipientPhone ? normalizePhoneNumber(recipientPhone) : buyerPhoneNumber;
        const promotion = promotionCode
          ? promotions.get(promotionCode.trim().toUpperCase())
          : null;
        if (promotionCode && (!promotion || promotion.disabled)) {
          throw new Error("This promotion code is not valid.");
        }
        const amountPesewas = promotion
          ? Math.max(1, Math.round(plan.pricePesewas * (100 - promotion.percentOff) / 100))
          : plan.pricePesewas;
        const purchase = issueAccess({
          phoneNumber,
          plan,
          paymentMethod: "local-simulation",
          amountPesewas,
          language,
        });
        if (promotion) {
          promotion.redemptions += 1;
          const transaction = transactions.find((item) => item.reference === purchase.reference);
          if (transaction) transaction.promotionCode = promotion.code;
          recordAudit("promotion.redeem", "promotion", promotion.code);
        }
        const transaction = transactions.find((item) => item.reference === purchase.reference);
        if (transaction) {
          transaction.buyerPhoneNumber = buyerPhoneNumber;
          transaction.buyingForSomeoneElse = Boolean(recipientPhone);
        }
        return purchase;
      },
      async lookupCustomerAccess({ username, password }) {
        const normalizedUsername = typeof username === "string" ? username.trim().toUpperCase() : "";
        if (!/^[A-Z0-9]{8}$/.test(normalizedUsername) || typeof password !== "string" || !/^[A-Z0-9]{8,16}$/.test(password)) {
          throw new Error("Enter a valid 8-character username and password.");
        }
        const passwordHash = hashCredential(password);
        const activeAccounts = accounts
          .filter(
            (account) =>
              account.username === normalizedUsername &&
              account.passwordHash === passwordHash &&
              account.accessStatus === "active" &&
              new Date(account.expiresAt) > new Date(),
          )
          .map(({ packageName, activatedAt, expiresAt, username: accountUsername }) => ({
            username: accountUsername,
            packageName,
            activatedAt,
            expiresAt,
            status: "active",
          }));
        const voucher = vouchers.get(normalizedUsername);
        if (
          activeAccounts.length === 0 &&
          voucher &&
          !voucher.disabled &&
          !voucher.usedAt &&
          voucher.passwordHash === passwordHash
        ) {
          if (voucher.expiresAt && new Date(voucher.expiresAt) <= new Date()) {
            throw new Error("This voucher has expired.");
          }
          const plan = packages.get(voucher.packageId);
          if (!plan || !plan.enabled) {
            throw new Error("The voucher package is no longer available.");
          }
          const activation = issueAccess({
            plan,
            paymentMethod: "local-voucher",
            amountPesewas: 0,
            credentials: { username: normalizedUsername, password },
          });
          voucher.usedAt = new Date();
          recordAudit("voucher.redeem", "voucher", normalizedUsername);
          activeAccounts.push({
            username: normalizedUsername,
            packageName: activation.packageName,
            activatedAt: new Date(),
            expiresAt: activation.expiresAt,
            status: "active",
          });
        }
        if (activeAccounts.length === 0) {
          throw new Error("No active access was found for those details.");
        }
        return { username: normalizedUsername, accounts: activeAccounts };
      },
      async getWorkspace() {
        const now = new Date();
        const startOfDay = new Date(now);
        startOfDay.setHours(0, 0, 0, 0);
        const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
        const successful = transactions.filter(
          (transaction) => transaction.status === "success" && transaction.amountPesewas > 0,
        );
        const revenueSince = (start) =>
          successful
            .filter((transaction) => new Date(transaction.createdAt) >= start)
            .reduce((sum, transaction) => sum + transaction.amountPesewas, 0);
        const customerById = new Map([...customers.values()].map((item) => [item._id, item]));
        const packageById = new Map([...packages.values()].map((item) => [String(item._id), item]));

        const ipBindings = [];

        const expiredUsers = accounts
          .filter((account) => account.accessStatus === "active" && new Date(account.expiresAt) <= now)
          .map((account) => ({
            id: account._id,
            customerPhone: customerById.get(account.customerId)?.phoneNumber ?? "",
            packageName: account.packageName,
            expiresAt: account.expiresAt,
            status: "expired",
          }));

        const expiredVouchers = [...vouchers.values()]
          .filter((voucher) => !voucher.disabled && !voucher.usedAt && voucher.expiresAt && new Date(voucher.expiresAt) <= now)
          .map((voucher) => ({
            code: voucher.username,
            username: voucher.username,
            packageName: packageById.get(voucher.packageId)?.name ?? "Unavailable package",
            expiresAt: voucher.expiresAt,
            status: "expired",
          }));

        const routers = [];
        const accessPoints = [];

        return {
          mode: "local-simulation",
          summary: {
            revenueTodayPesewas: revenueSince(startOfDay),
            revenueMonthPesewas: revenueSince(startOfMonth),
            successfulPayments: successful.length,
            activeSessions: accounts.filter(
              (account) =>
                account.accessStatus === "active" && new Date(account.expiresAt) > now,
            ).length,
            customers: customers.size,
            vouchersIssued: vouchers.size,
            vouchersUsed: [...vouchers.values()].filter((voucher) => voucher.usedAt).length,
          },
          transactions: transactions.map((transaction) => ({
            ...copy(transaction),
            packageName: transaction.packageSnapshot.name,
            customerPhone: customerById.get(transaction.customerId)?.phoneNumber ?? "",
          })).reverse(),
          customers: [...customers.values()]
            .map((customer) => ({
              id: customer._id,
              phoneNumber: customer.phoneNumber,
              status: customer.status,
              purchaseCount: transactions.filter((item) => item.customerId === customer._id).length,
              activeSessions: accounts.filter(
                (item) =>
                  item.customerId === customer._id &&
                  item.accessStatus === "active" &&
                  new Date(item.expiresAt) > now,
              ).length,
              createdAt: customer.createdAt,
            }))
            .reverse(),
          accounts: accounts.map((account) => ({
            id: account._id,
            customerPhone: customerById.get(account.customerId)?.phoneNumber ?? "",
            packageName: account.packageName,
            accessStatus:
              account.accessStatus === "active" && new Date(account.expiresAt) <= now
                ? "expired"
                : account.accessStatus,
            activatedAt: account.activatedAt,
            expiresAt: account.expiresAt,
          })).reverse(),
          vouchers: [...vouchers.values()].map((voucher) => ({
            code: voucher.username,
            username: voucher.username,
            packageName: packageById.get(voucher.packageId)?.name ?? "Unavailable package",
            disabled: voucher.disabled,
            usedAt: voucher.usedAt,
            createdAt: voucher.createdAt,
          })).reverse(),
          ipBindings,
          expiredUsers,
          expiredVouchers,
          routers,
          accessPoints,
          auditEvents: copy(auditEvents).reverse(),
          staff: [...users.values()].map(({ _id, email: userEmail, role, active }) => ({
            id: _id,
            email: userEmail,
            role,
            active,
          })),
          settings: copy(settings),
          promotions: [...promotions.values()].map(copy).reverse(),
          network: {
            connected: false,
            message: "Local access is simulated; no physical hotspot router is connected.",
          },
        };
      },
      async createVoucher({ packageId, count = 1, expiresAt, actorId }) {
        const plan = packages.get(packageId);
        if (!plan || !plan.enabled) {
          throw new Error("Choose an enabled package for the voucher.");
        }
        const vouchersCreated = [];
        for (let index = 0; index < count; index += 1) {
          const credentials = generateUniqueCredentials();
          const voucher = {
            username: credentials.username,
            passwordHash: hashCredential(credentials.password),
            packageId,
            disabled: false,
            usedAt: null,
            createdAt: new Date(),
            expiresAt: expiresAt ? new Date(expiresAt) : null,
          };
          vouchers.set(credentials.username, voucher);
          vouchersCreated.push({
            code: credentials.username,
            username: credentials.username,
            password: credentials.password,
            packageName: plan.name,
            expiresAt: voucher.expiresAt,
          });
          recordAudit("voucher.create", "voucher", credentials.username, actorId);
        }
        return vouchersCreated;
      },
      async disableVoucher(username, actorId) {
        const voucher = vouchers.get(username.toUpperCase());
        if (!voucher) return false;
        voucher.disabled = true;
        recordAudit("voucher.disable", "voucher", voucher.username, actorId);
        return true;
      },
      async updateSettings(input, actorId) {
        Object.assign(settings.support, input.support ?? {});
        Object.assign(settings.images, input.images ?? {});
        settings.paymentMethods = ["Local test mode"];
        recordAudit("settings.update", "settings", "public", actorId);
        return copy(settings);
      },
      async createPromotion({ code, percentOff, actorId }) {
        const normalizedCode = code.trim().toUpperCase();
        if (promotions.has(normalizedCode)) {
          throw new Error("A promotion with this code already exists.");
        }
        const promotion = {
          code: normalizedCode,
          percentOff,
          redemptions: 0,
          disabled: false,
          createdAt: new Date(),
        };
        promotions.set(normalizedCode, promotion);
        recordAudit("promotion.create", "promotion", normalizedCode, actorId);
        return copy(promotion);
      },
      async disablePromotion(code, actorId) {
        const promotion = promotions.get(code.toUpperCase());
        if (!promotion) return false;
        promotion.disabled = true;
        recordAudit("promotion.disable", "promotion", promotion.code, actorId);
        return true;
      },
      async createStaff({ email: staffEmail, passwordHash: staffPasswordHash, role, actorId }) {
        if ([...users.values()].some((user) => user.email === staffEmail)) {
          throw new Error("An administrator with this email already exists.");
        }
        const user = {
          _id: randomBytes(12).toString("hex"),
          email: staffEmail,
          passwordHash: staffPasswordHash,
          role,
          active: true,
          createdAt: new Date(),
        };
        users.set(user._id, user);
        recordAudit("staff.create", "staff", user._id, actorId);
        return { id: user._id, email: user.email, role: user.role, active: user.active };
      },
      async disableStaff(id, actorId) {
        const user = users.get(id);
        if (!user || user._id === ownerId || !user.active) return false;
        user.active = false;
        recordAudit("staff.disable", "staff", user._id, actorId);
        return true;
      },
    },
    userRepository: {
      async findByEmail(value) {
        const user = [...users.values()].find((entry) => entry.email === value);
        return user ? copy(user) : null;
      },
      async findActiveById(id) {
        const user = users.get(id);
        return user?.active ? copy(user) : null;
      },
      async findBusinessOwner() {
        const owner = users.get(ownerId);
        return owner ? copy(owner) : null;
      },
      async updateLastLogin(id, lastLoginAt) {
        const user = users.get(String(id));
        if (user) user.lastLoginAt = lastLoginAt;
      },
    },
    adminPackageRepository: {
      async list() {
        return [...packages.values()].map(copy);
      },
      async findById(id) {
        const plan = packages.get(id);
        return plan ? copy(plan) : null;
      },
      async create(input) {
        const id = randomBytes(12).toString("hex");
        const now = new Date();
        const plan = {
          ...input,
          _id: id,
          description: input.description ?? "",
          currency: "GHS",
          speedLimits: input.speedLimits ?? { uploadKbps: null, downloadKbps: null },
          deviceLimit: input.deviceLimit ?? null,
          sessionPolicy: input.sessionPolicy ?? "single",
          enabled: input.enabled ?? true,
          benefits: input.benefits ?? [],
          createdAt: now,
          updatedAt: now,
        };
        packages.set(id, plan);
        return copy(plan);
      },
      async update(id, input) {
        const plan = packages.get(id);
        if (!plan) return null;
        Object.assign(plan, input, { updatedAt: new Date() });
        return copy(plan);
      },
      async disable(id) {
        const plan = packages.get(id);
        if (!plan) return null;
        plan.enabled = false;
        plan.updatedAt = new Date();
        return copy(plan);
      },
    },
    routerRepository: {
      async list() {
        return [...routerRecords.values()].map(copy);
      },
      async findById(id) {
        const router = routerRecords.get(id);
        return router ? copy(router) : null;
      },
      async create(input) {
        const id = randomBytes(12).toString("hex");
        const now = new Date();
        const router = {
          ...input,
          _id: id,
          hotspotSettings: input.hotspotSettings ?? {
            ssid: "",
            portalProfile: "",
            packageMappings: [],
          },
          enabled: input.enabled ?? true,
          connectionStatus: "unknown",
          registrationStatus: "unregistered",
          gatewayHandshakeAt: null,
          routerAuthenticatedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        routerRecords.set(id, router);
        return copy(router);
      },
      async update(id, input) {
        const router = routerRecords.get(id);
        if (!router) return null;
        Object.assign(router, input, { updatedAt: new Date() });
        if (input.enabled === false && router.registrationStatus === "pending") {
          router.registrationStatus = "unregistered";
          delete router.enrollmentTokenHash;
          delete router.enrollmentExpiresAt;
        }
        return copy(router);
      },
      async disable(id) {
        const router = routerRecords.get(id);
        if (!router) return null;
        router.enabled = false;
        if (router.registrationStatus === "pending") {
          router.registrationStatus = "unregistered";
          delete router.enrollmentTokenHash;
          delete router.enrollmentExpiresAt;
        }
        router.updatedAt = new Date();
        return copy(router);
      },
    },
    auditRepository: {
      async create(entry) {
        auditEvents.push(copy({ ...entry, createdAt: new Date() }));
      },
    },
    packageRepository: {
      async listEnabled() {
        return [...packages.values()]
          .filter((plan) => plan.enabled)
          .sort((left, right) => left.pricePesewas - right.pricePesewas)
          .map(copy);
      },
    },
    devData: {
      getDashboardSummary() {
        const now = new Date();
        const today = new Date(now);
        today.setHours(0, 0, 0, 0);
        const month = new Date(now.getFullYear(), now.getMonth(), 1);
        const successful = transactions.filter((t) => t.status === "success");
        const successfulToday = successful.filter((t) => new Date(t.createdAt) >= today);
        const successfulMonth = successful.filter((t) => new Date(t.createdAt) >= month);
        const revenueToday = successfulToday.reduce((sum, t) => sum + (t.amountPesewas || 0), 0);
        const revenueMonth = successfulMonth.reduce((sum, t) => sum + (t.amountPesewas || 0), 0);
        const activeAccounts = accounts.filter(
          (a) => a.accessStatus === "active" && new Date(a.expiresAt) > now,
        );
        const buyerTotals = new Map();
        for (const transaction of successful) {
          const buyerPhone = transaction.buyerPhoneNumber || transaction.phoneNumber;
          if (!buyerPhone) continue;
          const totals = buyerTotals.get(buyerPhone) ?? {
            buyerPhone,
            purchaseCount: 0,
            totalSpentPesewas: 0,
            compensationPesewas: 0,
          };
          totals.purchaseCount += 1;
          totals.totalSpentPesewas += transaction.amountPesewas || 0;
          totals.compensationPesewas += transaction.compensationPesewas || 0;
          buyerTotals.set(buyerPhone, totals);
        }
        const topBuyers = [...buyerTotals.values()]
          .sort((left, right) =>
            right.totalSpentPesewas - left.totalSpentPesewas ||
            right.purchaseCount - left.purchaseCount ||
            left.buyerPhone.localeCompare(right.buyerPhone),
          )
          .slice(0, 5);

        return {
          summary: {
            revenueTodayPesewas: revenueToday,
            revenueMonthPesewas: revenueMonth,
            successfulTransactions: successful.length,
            failedTransactions: transactions.filter((t) => t.status === "failed").length,
            totalCustomers: customers.size,
            activeSessions: activeAccounts.length,
            totalRouters: routerRecords.size,
            paymentsToday: successfulToday.length,
            paymentsMonth: successfulMonth.length,
            compensationTrackedPesewas: successful.reduce(
              (sum, transaction) => sum + (transaction.compensationPesewas || 0),
              0,
            ),
            customerCompensationRatePercent: settings.customerCompensationRatePercent,
          },
          recentTransactions: transactions
            .slice(-10)
            .reverse()
            .map((t) => ({
              id: String(t._id),
              reference: t.reference,
              customerPhone: t.phoneNumber || null,
              packageName: t.packageSnapshot?.name || null,
              amountPesewas: t.amountPesewas,
              status: t.status,
              activationStatus: t.activationStatus,
              smsStatus: t.smsStatus || "delivered",
              createdAt: t.createdAt,
            })),
          topBuyers,
        };
      },
      getCustomers() {
        const now = new Date();
        return {
          customers: [...customers.values()].map((c) => {
            const customerTx = transactions.filter((t) => t.customerId === c._id && t.status === "success");
            const customerAcc = accounts.filter(
              (a) => a.customerId === c._id && a.accessStatus === "active" && new Date(a.expiresAt) > now,
            );
            return {
              id: String(c._id),
              phoneNumber: c.phoneNumber,
              name: c.name || "",
              preferredLanguage: normalizeLanguage(c.preferredLanguage),
              status: c.status,
              createdAt: c.createdAt,
              purchaseCount: customerTx.length,
              totalPesewas: customerTx.reduce((sum, t) => sum + (t.amountPesewas || 0), 0),
              activeSessions: customerAcc.length,
              latestPackageName: customerTx[customerTx.length - 1]?.packageSnapshot?.name || "",
              latestReference: customerTx[customerTx.length - 1]?.reference || "",
              latestExpiresAt: customerAcc[customerAcc.length - 1]?.expiresAt || null,
              hasPaid: customerTx.length > 0,
              latestPackageId: customerTx[customerTx.length - 1]?.packageId || "",
            };
          }),
        };
      },
      getCustomerDetail(id) {
        const c = customers.get(id);
        if (!c) return null;
        return {
          customer: {
            id: String(c._id),
            phoneNumber: c.phoneNumber,
            name: c.name || "",
            preferredLanguage: normalizeLanguage(c.preferredLanguage),
            status: c.status,
            createdAt: c.createdAt,
          },
          transactions: transactions.filter((t) => t.customerId === id),
          accounts: accounts.filter((a) => a.customerId === id),
        };
      },
      updateCustomer(id, data) {
        const c = customers.get(id);
        if (!c) return null;
        if (data.status !== undefined) c.status = data.status;
        if (data.phoneNumber !== undefined) c.phoneNumber = data.phoneNumber;
        if (data.name !== undefined && typeof data.name === "string") c.name = data.name.trim().slice(0, 120);
        if (data.preferredLanguage !== undefined && ["en", "fr"].includes(data.preferredLanguage)) {
          c.preferredLanguage = data.preferredLanguage;
        }
        return copy(c);
      },
      getConnections(liveConnections = []) {
        return {
          connections: accounts.map((a) => ({
            id: String(a._id),
            username: a.username,
            customerPhone: customers.get(a.customerId)?.phoneNumber || null,
            packageName: a.packageName || null,
            status: a.accessStatus,
            ipAddress: null,
            macAddress: null,
            connectionStart: a.activatedAt,
            expiresAt: a.expiresAt,
            sessionReference: null,
          })),
          liveConnections: liveConnections || [],
          liveDataAvailable: true,
          unavailableReason: null,
        };
      },
      getTransactions() {
        return {
          transactions: transactions
            .slice()
            .reverse()
            .map((t) => ({
              id: String(t._id),
              reference: t.reference,
              customerPhone: t.phoneNumber || null,
              buyerPhone: t.buyerPhoneNumber || t.phoneNumber || null,
              recipientPhone: t.recipientPhone || null,
              packageName: t.packageSnapshot?.name || null,
              amountPesewas: t.amountPesewas,
              currency: t.currency || "GHS",
              provider: t.provider || "mobile_money",
              status: t.status,
              activationStatus: t.activationStatus,
              smsStatus: t.smsStatus || "delivered",
              createdAt: t.createdAt,
              verifiedAt: t.verifiedAt,
            })),
        };
      },
      getVouchers() {
        return {
          vouchers: [...vouchers.values()].map((v) => ({
            id: String(v.username),
            packageName: packages.get(v.packageId)?.name || null,
            status: v.disabled
              ? "disabled"
              : v.usedAt
                ? "used"
                : v.expiresAt && new Date(v.expiresAt) < new Date()
                  ? "expired"
                  : "unused",
            usageCount: v.usedAt ? 1 : 0,
            usageLimit: 1,
            expiresAt: v.expiresAt,
            createdAt: v.createdAt || new Date(),
          })),
        };
      },
      generateVouchers({ packageId, quantity, expiresAt, actorId }) {
        const plan = packages.get(packageId);
        if (!plan || !plan.enabled) throw new Error("Package not found or disabled.");
        const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        const generated = [];
        for (let i = 0; i < quantity; i++) {
          let code;
          do {
            code = Array.from(randomBytes(8), (byte) => alphabet[byte % alphabet.length]).join("");
          } while (vouchers.has(code));
          const voucher = {
            username: code,
            packageId,
            passwordHash: hashCredential(code),
            disabled: false,
            usedAt: null,
            expiresAt: expiresAt ? new Date(expiresAt) : null,
            createdAt: new Date(),
          };
          vouchers.set(code, voucher);
          generated.push({
            id: code,
            code,
            packageName: plan.name,
            expiresAt: voucher.expiresAt,
          });
        }
        recordAudit("voucher.generate", "voucher", `${quantity}-vouchers`, actorId);
        if (settings.notificationPreferences?.voucherGenerated !== false) {
          pushNotification({
            type: "voucher_generated",
            severity: "low",
            title: "Vouchers generated",
            message: `${quantity} voucher(s) generated for ${plan.name}.`,
            link: "/admin/vouchers",
            metadata: { packageId, quantity },
            recipientRoles: ["owner", "administrator"],
          });
        }
        return { vouchers: generated };
      },
      disableVoucher(id, actorId) {
        const v = vouchers.get(id);
        if (!v) return false;
        v.disabled = true;
        recordAudit("voucher.disable", "voucher", id, actorId);
        return true;
      },
      getReports(start, end) {
        const startDate = start ? new Date(start) : null;
        const endDate = end ? new Date(end) : null;
        const filteredTx = transactions.filter((t) => {
          const d = new Date(t.createdAt);
          if (startDate && d < startDate) return false;
          if (endDate && d > endDate) return false;
          return true;
        });
        const revenueByStatus = [
          { _id: "success", count: filteredTx.filter((t) => t.status === "success").length, amountPesewas: filteredTx.filter((t) => t.status === "success").reduce((s, t) => s + (t.amountPesewas || 0), 0) },
          { _id: "failed", count: filteredTx.filter((t) => t.status === "failed").length, amountPesewas: 0 },
        ];
        const packageSalesMap = new Map();
        for (const t of filteredTx.filter((tx) => tx.status === "success")) {
          const name = t.packageSnapshot?.name || "Standard";
          const current = packageSalesMap.get(name) || { sales: 0, revenuePesewas: 0 };
          current.sales += 1;
          current.revenuePesewas += t.amountPesewas || 0;
          packageSalesMap.set(name, current);
        }
        const packageSales = [...packageSalesMap.entries()].map(([name, data]) => ({
          _id: name,
          sales: data.sales,
          revenuePesewas: data.revenuePesewas,
        }));
        return {
          revenueByStatus,
          packageSales,
          customerGrowth: [{ _id: new Date().toISOString().slice(0, 10), customers: customers.size }],
          voucherStats: [{ _id: false, count: vouchers.size }],
          failedPayments: filteredTx.filter((t) => t.status === "failed").length,
          connectionStats: [{ _id: "active", count: accounts.length }],
        };
      },
      getAuditLogs() {
        return {
          events: auditEvents.slice().reverse().map((e) => ({
            id: String(Math.random()),
            actor: e.actorId,
            action: e.action,
            resourceType: e.resourceType,
            resourceId: e.resourceId,
            metadata: e.metadata || {},
            ipAddress: e.ipAddress || null,
            createdAt: e.createdAt,
          })),
        };
      },
      getStaff() {
        return {
          staff: [...users.values()].map((u) => ({
            id: String(u._id),
            email: u.email,
            role: u.role,
            active: u.active,
            lastLoginAt: u.lastLoginAt,
            createdAt: u.createdAt || new Date(),
          })),
        };
      },
      createStaff(data) {
        const id = randomBytes(12).toString("hex");
        const staff = {
          _id: id,
          id,
          email: data.email,
          passwordHash: data.passwordHash,
          role: data.role,
          active: true,
          createdAt: new Date(),
        };
        users.set(id, staff);
        recordAudit("staff.create", "staff", id, data.actorId);
        return { id, email: staff.email, role: staff.role, active: true };
      },
      updateStaff(id, data, actorId) {
        const u = users.get(id);
        if (!u) return null;
        if (data.email) u.email = data.email;
        if (data.role) u.role = data.role;
        if (data.active !== undefined) u.active = data.active;
        if (data.passwordHash) u.passwordHash = data.passwordHash;
        recordAudit("staff.update", "staff", id, actorId);
        return { id: String(u._id), email: u.email, role: u.role, active: u.active };
      },
      deleteStaff(id, actorId) {
        const u = users.get(id);
        if (!u) return false;
        users.delete(id);
        recordAudit("staff.delete", "staff", id, actorId);
        return true;
      },
      getSettings() {
        return {
          settings: {
            businessName: settings.businessName || "XLINK HOTSPOT",
            businessContact: settings.businessContact || "+233 24 123 4567",
            supportPhone: settings.support?.phone || "+233 24 123 4567",
            supportHours: settings.support?.hours || "24/7 Available",
            wifiSsid: settings.wifiSsid || "XLINK HOTSPOT",
            currency: "GHS",
            timezone: "Africa/Accra",
            logoUrl: settings.logoUrl || "",
            portalName: settings.portalName || "XLINK HOTSPOT",
            heroTitle: settings.heroTitle || "Stay Connected for Less.",
            portalMessage: settings.portalMessage || "Fast, affordable internet for your devices.",
            images: copy(settings.images ?? {}),
            packageDisplayEnabled: settings.packageDisplayEnabled !== false,
            layout: copy(settings.layout),
            advertScrollDurationSeconds: settings.advertScrollDurationSeconds ?? 5,
            advertisements: copy(settings.advertisements ?? []),
            customerCompensationRatePercent: settings.customerCompensationRatePercent,
            paymentSettings: {
              callbackUrl: settings.paymentSettings?.callbackUrl || "",
              publicEnabled: true,
            },
            defaultLanguage: normalizeLanguage(settings.defaultLanguage),
            supportedLanguages: Array.isArray(settings.supportedLanguages)
              ? settings.supportedLanguages.filter((l) => ["en", "fr"].includes(l))
              : ["en", "fr"],
            smsTemplates: mergeSmsTemplates(settings.smsTemplates),
            smsPermissions: { ...DEFAULT_SMS_PERMISSIONS, ...(settings.smsPermissions || {}) },
            smsRules: { ...DEFAULT_SMS_RULES, ...(settings.smsRules || {}) },
            notificationPreferences: {
              ...DEFAULT_NOTIFICATION_PREFERENCES,
              ...(settings.notificationPreferences || {}),
            },
          },
        };
      },
      updateSettings(input, actorId) {
        if (
          input.customerCompensationRatePercent !== undefined &&
          (typeof input.customerCompensationRatePercent !== "number" ||
            !Number.isFinite(input.customerCompensationRatePercent) ||
            input.customerCompensationRatePercent < 0 ||
            input.customerCompensationRatePercent > 100)
        ) {
          throw new Error("Customer compensation rate must be a number between 0 and 100.");
        }
        if (input.smsTemplates !== undefined) {
          settings.smsTemplates = mergeSmsTemplates(input.smsTemplates);
        }
        if (input.smsPermissions !== undefined && typeof input.smsPermissions === "object" && input.smsPermissions !== null) {
          settings.smsPermissions = { ...DEFAULT_SMS_PERMISSIONS, ...(settings.smsPermissions || {}), ...input.smsPermissions };
        }
        if (input.smsRules !== undefined && typeof input.smsRules === "object" && input.smsRules !== null) {
          settings.smsRules = { ...DEFAULT_SMS_RULES, ...(settings.smsRules || {}), ...input.smsRules };
        }
        if (input.notificationPreferences !== undefined && typeof input.notificationPreferences === "object" && input.notificationPreferences !== null) {
          settings.notificationPreferences = {
            ...DEFAULT_NOTIFICATION_PREFERENCES,
            ...(settings.notificationPreferences || {}),
            ...input.notificationPreferences,
          };
        }
        const rest = { ...input };
        delete rest.smsTemplates;
        delete rest.smsPermissions;
        delete rest.smsRules;
        delete rest.notificationPreferences;
        Object.assign(settings, rest);
        recordAudit("settings.update", "settings", "default", actorId);
        return this.getSettings();
      },
      getNotifications() {
        return {
          notifications: copy(notifications),
        };
      },
      createCustomerMessage(input) {
        const message = {
          id: randomBytes(12).toString("hex"),
          name: input.name,
          phone: input.phone,
          message: input.message,
          read: false,
          readAt: null,
          createdAt: new Date(),
        };
        customerMessages.unshift(message);
        pushNotification({
          type: "customer_new",
          severity: "low",
          title: "New customer support message",
          message: `${input.name} (${input.phone}) sent a message.`,
          link: "/admin/messages",
          metadata: { messageId: message.id },
        });
        return copy(message);
      },
      getCustomerMessages() {
        return {
          messages: customerMessages.slice(0, 500).map(copy),
        };
      },
      markCustomerMessageRead(id) {
        const message = customerMessages.find((entry) => entry.id === id);
        if (!message) return null;
        message.read = true;
        message.readAt = new Date();
        return copy(message);
      },
    },
  };
}
