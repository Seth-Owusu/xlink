import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import MongoStore from "connect-mongo";
import { createApp } from "./app.js";
import { assertRouterGatewayConfig, config } from "./config.js";
import { connectDatabase } from "./db.js";
import { createDevelopmentStorage } from "./developmentStorage.js";
import { createMikroTikService } from "./mikrotikService.js";
import { Router } from "./models/Router.js";
import { startAccountExpiryWorker } from "./expiryService.js";
import { SiteSettings } from "./models/SiteSettings.js";
import { createLiveNetworkMonitorService } from "./liveMonitorService.js";
import { createMoolreSmsSender } from "./moolreSms.js";
import { ConnectorNonce } from "./models/ConnectorNonce.js";
import { RouterCommand } from "./models/RouterCommand.js";
import { RouterConnectorStatus } from "./models/RouterConnectorStatus.js";
import { RouterGatewayNonce } from "./models/RouterGatewayNonce.js";
import { RouterGatewayRegistration } from "./models/RouterGatewayRegistration.js";
import { RouterGatewayAgentStatus } from "./models/RouterGatewayAgentStatus.js";
import { HotspotAccount } from "./models/HotspotAccount.js";
import { Transaction } from "./models/Transaction.js";
import { RouterGatewayJob } from "./models/RouterGatewayJob.js";
import { Notification } from "./models/Notification.js";
import { SmsMessage } from "./models/SmsMessage.js";
import { SmsBatch } from "./models/SmsBatch.js";
import { CustomerSession } from "./models/CustomerSession.js";
import { CustomerOtp } from "./models/CustomerOtp.js";
import { UsageSessionRecord } from "./models/UsageSessionRecord.js";
import { UsageBucket } from "./models/UsageBucket.js";
import { CustomerNotification } from "./models/CustomerNotification.js";
import { CredentialSmsJob } from "./models/CredentialSmsJob.js";
import { createNotificationService } from "./notificationService.js";
import { createSmsService } from "./smsService.js";
import { createCustomerAuthService } from "./customerAuth.js";
import { createCredentialSmsQueue } from "./credentialSmsQueue.js";
import { createUsageAccountingService } from "./usageAccounting.js";
import { Voucher } from "./models/Voucher.js";
import { createVoucherService } from "./voucherService.js";
import { SystemHealthCheck } from "./models/SystemHealthCheck.js";
import { SystemHealthAlert } from "./models/SystemHealthAlert.js";
import { createSystemHealthService } from "./systemHealthService.js";
import {
  createMongoConnectorNonceRepository,
  createMongoRouterCommandRepository,
  createRemoteMikroTikService,
  createRouterConnectorRouter,
} from "./remoteRouter.js";
import {
  createMongoRouterGatewayNonceRepository,
} from "./routerGateway.js";
import {
  createMongoRouterGatewayRuntimeRepository,
  createRouterGatewayAgentRouter,
  createRouterGatewayRuntimeService,
} from "./routerGatewayRuntime.js";
import { createMongoDurableCommandRepository } from "./durableRouterOperations.js";
import {
  createGatewayProxyTransportRouter,
  createMongoProxyHealthStore,
} from "./gatewayProxyTransport.js";
import {
  RouterProxyRouterHealth,
  RouterProxyStatus,
} from "./models/RouterProxyHealth.js";
import { createVpsProxyConnector } from "./vpsProxyConnector.js";
import { createSingleRouterManager } from "./routerManagement.js";

try {
  assertRouterGatewayConfig(config);

  const sessionSecret =
    config.sessionSecret && config.sessionSecret.length >= 32
      ? config.sessionSecret
      : (() => {
          console.warn("SESSION_SECRET missing or shorter than 32 chars; using an ephemeral in-memory secret.");
          return randomBytes(32).toString("hex");
        })();

  let storage;
  let sessionStore;
  let databaseType;
  let hasMongoConnection = false;

  if (config.mongoUri) {
    try {
      await connectDatabase(config.mongoUri);
      sessionStore = MongoStore.create({
        mongoUrl: config.mongoUri,
        collectionName: "admin_sessions",
        ttl: 8 * 60 * 60,
        autoRemove: "native",
      });
      databaseType = "connected";
      hasMongoConnection = true;
    } catch (dbError) {
      console.warn("MongoDB not connected — falling back to temporary in-memory development storage.", {
        message: dbError instanceof Error ? dbError.message : String(dbError),
      });
    }
  }

  if (!hasMongoConnection) {
    const email = process.env.LOCAL_DEV_ADMIN_EMAIL?.trim().toLowerCase() || "owner@localhost.test";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error("LOCAL_DEV_ADMIN_EMAIL must be a valid email address.");
    }

    const password =
      process.env.LOCAL_DEV_ADMIN_PASSWORD || randomBytes(24).toString("base64url");
    if (password.length < 14 || password.length > 72) {
      throw new Error("LOCAL_DEV_ADMIN_PASSWORD must be between 14 and 72 characters.");
    }

    storage = createDevelopmentStorage({
      email,
      passwordHash: await bcrypt.hash(password, 12),
    });
    sessionStore = undefined;
    databaseType = "in-memory";
    console.warn("Running with temporary in-memory development storage; data resets when the server stops.");
    console.info(`Local admin email: ${email}`);
  }

  const effectiveRouterConnectorMode = hasMongoConnection
    ? config.routerConnectorMode
    : "direct";
  const effectiveRouterGatewayEnabled = hasMongoConnection && config.routerGatewayEnabled;
  const effectiveVpsProxyModeEnabled =
    hasMongoConnection &&
    effectiveRouterConnectorMode === "vps-proxy" &&
    config.routerGatewayProxyModeEnabled;

  if (!["direct", "remote", "vps-proxy"].includes(effectiveRouterConnectorMode)) {
    throw new Error("ROUTER_CONNECTOR_MODE must be 'remote', 'direct', or 'vps-proxy'.");
  }
  if (
    effectiveRouterConnectorMode === "vps-proxy" &&
    !config.routerGatewayProxyModeEnabled
  ) {
    throw new Error("ROUTER_CONNECTOR_MODE=vps-proxy requires ROUTER_GATEWAY_PROXY_MODE_ENABLED=true.");
  }
  if (
    hasMongoConnection &&
    config.nodeEnv === "production" &&
    !["remote", "vps-proxy"].includes(effectiveRouterConnectorMode)
  ) {
    throw new Error("Production requires ROUTER_CONNECTOR_MODE=remote or vps-proxy; direct router access is disabled.");
  }
  if (effectiveVpsProxyModeEnabled) {
    if (!effectiveRouterGatewayEnabled) {
      throw new Error("vps-proxy mode requires ROUTER_GATEWAY_ENABLED=true.");
    }
    if (
      typeof config.routerGatewayProxySharedSecret !== "string" ||
      config.routerGatewayProxySharedSecret.length < 32
    ) {
      throw new Error("vps-proxy mode requires ROUTER_GATEWAY_PROXY_SHARED_SECRET (32+ chars).");
    }
    if (
      typeof config.accessCredentialEncryptionKey !== "string" ||
      config.accessCredentialEncryptionKey.length < 32
    ) {
      throw new Error("vps-proxy mode requires ACCESS_CREDENTIAL_ENCRYPTION_KEY (32+ chars).");
    }
  }

  const commandRepository = effectiveRouterConnectorMode === "remote"
    ? createMongoRouterCommandRepository({ commandModel: RouterCommand, statusModel: RouterConnectorStatus })
    : null;
  const durableCommandRepository =
    effectiveRouterGatewayEnabled &&
    typeof config.routerGatewayProxySharedSecret === "string" &&
    config.routerGatewayProxySharedSecret.length >= 32
      ? createMongoDurableCommandRepository({ commandModel: RouterCommand })
      : null;
  const routerConnectorRouter = effectiveRouterConnectorMode === "remote"
    ? createRouterConnectorRouter({
        siteId: config.routerConnectorSiteId,
        sharedSecret: config.routerConnectorSharedSecret,
        repository: commandRepository,
        nonceRepository: createMongoConnectorNonceRepository(ConnectorNonce),
      })
    : undefined;
  const routerGatewayService = effectiveRouterGatewayEnabled
    ? createRouterGatewayRuntimeService({
        gatewayId: config.routerGatewayId,
        tunnelCidr: config.routerGatewayTunnelCidr,
        gatewayTunnelAddress: config.routerGatewayTunnelAddress,
        gatewayPublicKey: config.routerGatewayPublicKey,
        interfaceName: config.routerGatewayInterface,
        endpointAddress: config.routerGatewayEndpointAddress,
        endpointPort: config.routerGatewayEndpointPort,
        handshakeTtlSeconds: config.routerGatewayHandshakeTtlSeconds,
        repository: createMongoRouterGatewayRuntimeRepository({
          registrationModel: RouterGatewayRegistration,
          jobModel: RouterGatewayJob,
          agentStatusModel: RouterGatewayAgentStatus,
        }),
        routerRepository: {
          findById: (id) => Router.findById(id).lean(),
        },
      })
    : undefined;
  const routerGatewayAgentRouter = effectiveRouterGatewayEnabled
    ? createRouterGatewayAgentRouter({
        gatewayId: config.routerGatewayId,
        sharedSecret: config.routerGatewaySharedSecret,
        service: routerGatewayService,
        nonceRepository: createMongoRouterGatewayNonceRepository(RouterGatewayNonce),
      })
    : undefined;
  const proxyHealthStore = effectiveRouterGatewayEnabled
    ? createMongoProxyHealthStore({
        statusModel: RouterProxyStatus,
        routerHealthModel: RouterProxyRouterHealth,
        gatewayId: config.routerGatewayId,
      })
    : undefined;
  const gatewayProxyTransportRouter =
    effectiveRouterGatewayEnabled && durableCommandRepository
      ? createGatewayProxyTransportRouter({
          gatewayId: config.routerGatewayId,
          sharedSecret: config.routerGatewayProxySharedSecret,
          commandRepository: durableCommandRepository,
          nonceRepository: createMongoRouterGatewayNonceRepository(RouterGatewayNonce),
          proxyHealthStore,
          onRouterAuthenticated: (routerId, timestamp) =>
            Router.updateOne({ _id: routerId }, { $set: { routerAuthenticatedAt: timestamp } }),
        })
      : undefined;
  const mikroTik = effectiveVpsProxyModeEnabled
    ? createVpsProxyConnector({
        gatewayId: config.routerGatewayId,
        routerId: config.routerConnectorRouterId ?? null,
        siteId: config.routerGatewayProxySiteId,
        payloadSecret: config.accessCredentialEncryptionKey,
        commandRepository: durableCommandRepository,
        hotspotAccountRepository: {
          findById: (id) =>
            typeof id === "string" && /^[a-f\d]{24}$/i.test(id)
              ? HotspotAccount.findById(id).lean()
              : Promise.resolve(null),
          findByTransactionId: (transactionId) =>
            typeof transactionId === "string" && /^[a-f\d]{24}$/i.test(transactionId)
              ? HotspotAccount.findOne({ transactionId }).lean()
              : Promise.resolve(null),
        },
        transactionRepository: {
          setLastCommandId: (transactionId, commandId) =>
            typeof transactionId === "string" && /^[a-f\d]{24}$/i.test(transactionId)
              ? Transaction.updateOne(
                  { _id: transactionId },
                  { $set: { lastCommandId: commandId } },
                )
              : Promise.resolve(null),
        },
        proxyHealthStore,
        resolveGatewayRegistration: (routerId) =>
          RouterGatewayRegistration.findOne({
            routerId,
            gatewayId: config.routerGatewayId,
            active: true,
          }).lean(),
      })
    : effectiveRouterConnectorMode === "remote"
      ? createRemoteMikroTikService({
          siteId: config.routerConnectorSiteId,
          sharedSecret: config.routerConnectorSharedSecret,
          repository: commandRepository,
        })
      : createMikroTikService({
          host: config.mikroTikHost,
          port: config.mikroTikPort,
          username: config.mikroTikUsername,
          password: config.mikroTikPassword,
          useTls: config.mikroTikUseTls,
          caFile: config.mikroTikCaFile,
          wanInterface: config.mikroTikWanInterface,
          lanInterface: config.mikroTikLanInterface,
          hotspotServer: config.mikroTikHotspotServer,
        });
  if (commandRepository || durableCommandRepository) {
    await Promise.all([
      Router.createIndexes(),
      RouterCommand.createIndexes(),
      ...(commandRepository ? [RouterConnectorStatus.createIndexes(), ConnectorNonce.createIndexes()] : []),
      ...(routerGatewayAgentRouter
        ? [
            RouterGatewayRegistration.createIndexes(),
            RouterGatewayNonce.createIndexes(),
            RouterGatewayJob.createIndexes(),
            RouterGatewayAgentStatus.createIndexes(),
            RouterProxyStatus.createIndexes(),
            RouterProxyRouterHealth.createIndexes(),
          ]
        : []),
    ]);
  } else if (hasMongoConnection) {
    await Promise.all([
      Router.createIndexes(),
      ...(routerGatewayAgentRouter
        ? [
            RouterGatewayRegistration.createIndexes(),
            RouterGatewayNonce.createIndexes(),
            RouterGatewayJob.createIndexes(),
            RouterGatewayAgentStatus.createIndexes(),
            RouterProxyStatus.createIndexes(),
            RouterProxyRouterHealth.createIndexes(),
          ]
        : []),
    ]);
  }
  const accessProvisioning = createSingleRouterManager({
    connector: mikroTik,
    routerId: config.routerConnectorRouterId ?? null,
    mode: effectiveRouterConnectorMode,
    allowVpsProxyInProduction: effectiveVpsProxyModeEnabled,
    operationCoordinator: effectiveVpsProxyModeEnabled
      ? mikroTik.getOperationCoordinator()
      : undefined,
    resolveRouter: (routerId) =>
      Router.findOne({
        _id: routerId,
        enabled: true,
        vendor: "mikrotik",
      }).lean(),
  });

  const liveMonitorService = createLiveNetworkMonitorService({
    accessProvisioning,
    devStorage: storage ?? null,
    isDbReady: () => hasMongoConnection && mongoose.connection.readyState === 1,
  });
  const smsSender = createMoolreSmsSender();
  const loadSettingsForServices = storage
    ? () => storage.localRepository.getWorkspace().then((workspace) => workspace.settings)
    : () => SiteSettings.findOne({ key: "default" }).lean();
  const notificationService = createNotificationService({
    NotificationModel: hasMongoConnection ? Notification : null,
    devStorage: storage ?? null,
    getSettings: loadSettingsForServices,
  });
  const smsService = createSmsService({
    smsSender,
    SmsMessageModel: hasMongoConnection ? SmsMessage : null,
    SmsBatchModel: hasMongoConnection ? SmsBatch : null,
    devStorage: storage ?? null,
    notificationService,
    getSettings: loadSettingsForServices,
  });

  const credentialSmsQueue = createCredentialSmsQueue({
    devStorage: storage ?? null,
    smsService,
    smsSender,
    getSettings: loadSettingsForServices,
    encryptionKey: config.accessCredentialEncryptionKey,
  });
  const customerAuthService = createCustomerAuthService({
    devStorage: storage ?? null,
    smsService,
    credentialSmsQueue,
    credentialEncryptionKey: config.accessCredentialEncryptionKey,
    getSettings: loadSettingsForServices,
  });
  const usageAccountingService = createUsageAccountingService({
    devStorage: storage ?? null,
    accessProvisioning,
    smsService,
    getSettings: loadSettingsForServices,
  });
  const voucherService = createVoucherService({
    signingSecret: process.env.QR_TOKEN_SECRET || sessionSecret,
    portalBaseUrl: config.publicApiUrl || "",
    devStorage: storage ?? null,
    isDbReady: () => hasMongoConnection && mongoose.connection.readyState === 1,
    accessProvisioning,
    customerAuthService,
    smsService,
    notificationService,
    getSettings: loadSettingsForServices,
    paymentRouterId: config.routerConnectorRouterId,
  });
  const systemHealthService = createSystemHealthService({
    config,
    devStorage: storage ?? null,
    isMongoConnected: () => hasMongoConnection && mongoose.connection.readyState === 1,
    notificationService,
    smsService,
    routerGatewayService,
    usageAccountingService,
  });

  if (hasMongoConnection) {
    await Promise.all([
      Notification.createIndexes(),
      SmsMessage.createIndexes(),
      SmsBatch.createIndexes(),
      CustomerSession.createIndexes(),
      CustomerOtp.createIndexes(),
      UsageSessionRecord.createIndexes(),
      UsageBucket.createIndexes(),
      CustomerNotification.createIndexes(),
      CredentialSmsJob.createIndexes(),
      Voucher.createIndexes(),
      SystemHealthCheck.createIndexes(),
      SystemHealthAlert.createIndexes(),
    ]).catch((indexErr) => {
      console.warn("Could not ensure notification/SMS/customer portal indexes.", {
        message: indexErr instanceof Error ? indexErr.message : String(indexErr),
      });
    });
  }

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const staticDir = path.resolve(__dirname, "../dist");

  const app = createApp({
    allowedOrigins: config.allowedOrigins,
    sessionSecret,
    sessionStore,
    allowMissingSessionStore: !hasMongoConnection,
    secureCookies: config.nodeEnv === "production",
    routerEnrollmentTokenTtlMs: config.routerEnrollmentTokenTtlMinutes * 60 * 1000,
    routerInstallationApiUrl: config.publicApiUrl,
    ...(storage ?? {}),
    databaseType,
    localRepository: storage?.localRepository,
    publicSettingsRepository: loadSettingsForServices,
    isDatabaseReady: () => storage
      ? true
      : mongoose.connection.readyState === 1,
    paystackSecretKey: config.paystackSecretKey,
    paystackCallbackUrl: config.paystackCallbackUrl,
    paymentRouterId: config.routerConnectorRouterId,
    accessProvisioning,
    smsSender,
    smsService,
    notificationService,
    customerAuthService,
    credentialSmsQueue,
    usageAccountingService,
    voucherService,
    systemHealthService,
    liveMonitorService,
    routerConnectorRouter,
    routerGatewayAgentRouter,
    routerGatewayService,
    gatewayProxyTransportRouter,
    proxyHealthStore,
    devStorage: storage,
    staticDir,
  });
  app.listen(config.port, "0.0.0.0", () => {
    console.info(`Xlink server listening on http://0.0.0.0:${config.port}.`);
  });
  systemHealthService.startBackgroundMonitor({ intervalMs: 60_000 });
  setInterval(() => {}, 1000 * 60 * 60);
  if (hasMongoConnection) {
    startAccountExpiryWorker({
      accessProvisioning,
      smsService,
      notificationService,
      usageAccountingService,
      onRun: () => systemHealthService.recordExpiryHeartbeat(new Date()),
    });
    usageAccountingService.startWorker({ intervalMs: 60_000 });
    credentialSmsQueue.startWorker({ intervalMs: 60_000 });
  }
  if (hasMongoConnection && durableCommandRepository) {
    const leaseSweepTimer = setInterval(() => {
      durableCommandRepository.sweepExpiredLeases().catch((error) => {
        console.warn("Expired router command lease sweep failed.", {
          error: error instanceof Error ? error.name : "Error",
        });
      });
    }, 30_000);
    if (typeof leaseSweepTimer.unref === "function") leaseSweepTimer.unref();
  }
} catch (error) {
  console.error("Unable to start the Xlink API.", {
    error: error instanceof Error ? error.name : "Error",
    message: error instanceof Error ? error.message : String(error),
  });
  process.exitCode = 1;
}
