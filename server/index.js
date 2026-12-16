import { randomBytes } from "node:crypto";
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
import { AuditLog } from "./models/AuditLog.js";
import { ConnectorNonce } from "./models/ConnectorNonce.js";
import { RouterCommand } from "./models/RouterCommand.js";
import { RouterConnectorStatus } from "./models/RouterConnectorStatus.js";
import { RouterGatewayNonce } from "./models/RouterGatewayNonce.js";
import { RouterGatewayRegistration } from "./models/RouterGatewayRegistration.js";
import { RouterGatewayAgentStatus } from "./models/RouterGatewayAgentStatus.js";
import { RouterGatewayJob } from "./models/RouterGatewayJob.js";
import { RouterManagementCredential } from "./models/RouterManagementCredential.js";
import { RouterManagementRequest } from "./models/RouterManagementRequest.js";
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

try {
  assertRouterGatewayConfig(config);
  if (
    config.nodeEnv === "production" &&
    (!config.sessionSecret || config.sessionSecret.length < 32)
  ) {
    throw new Error("SESSION_SECRET must contain at least 32 characters in production.");
  }

  let storage;
  let sessionStore;
  let databaseType;

  if (config.mongoUri) {
    await connectDatabase(config.mongoUri);
    sessionStore = MongoStore.create({
      mongoUrl: config.mongoUri,
      collectionName: "admin_sessions",
      ttl: 8 * 60 * 60,
      autoRemove: "native",
    });
    databaseType = "connected";
  } else {
    if (config.nodeEnv === "production") {
      throw new Error("MONGODB_URI is required to start the API server in production.");
    }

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
    console.warn("Running with temporary in-memory development storage; data resets when the API stops.");
    console.info(`Local admin email: ${email}`);
  }

  if (!["direct", "remote"].includes(config.routerConnectorMode)) {
    throw new Error("ROUTER_CONNECTOR_MODE must be 'remote' or 'direct'.");
  }
  if (config.nodeEnv === "production" && config.routerConnectorMode !== "remote") {
    throw new Error("Production requires ROUTER_CONNECTOR_MODE=remote; direct router access is disabled.");
  }
  if (config.routerConnectorMode === "remote" && !config.mongoUri) {
    throw new Error("MONGODB_URI is required for the remote router command queue.");
  }
  if (config.routerGatewayEnabled && !config.mongoUri) {
    throw new Error("MONGODB_URI is required when the WireGuard gateway integration is enabled.");
  }

  const commandRepository = config.routerConnectorMode === "remote"
    ? createMongoRouterCommandRepository({ commandModel: RouterCommand, statusModel: RouterConnectorStatus })
    : null;
  const mikroTik = config.routerConnectorMode === "remote"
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
  const routerConnectorRouter = config.routerConnectorMode === "remote"
    ? createRouterConnectorRouter({
        siteId: config.routerConnectorSiteId,
        sharedSecret: config.routerConnectorSharedSecret,
        repository: commandRepository,
        nonceRepository: createMongoConnectorNonceRepository(ConnectorNonce),
      })
    : undefined;
  const routerGatewayService = config.routerGatewayEnabled
    ? createRouterGatewayRuntimeService({
        gatewayId: config.routerGatewayId,
        sharedSecret: config.routerGatewaySharedSecret,
        managementEnabled: config.routerManagementEnabled,
        managementCredentialKey: config.routerManagementCredentialKey,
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
          managementCredentialModel: RouterManagementCredential,
          managementRequestModel: RouterManagementRequest,
          routerModel: Router,
        }),
        routerRepository: {
          findById: (id) => Router.findById(id).lean(),
        },
      })
    : undefined;
  const routerGatewayAgentRouter = config.routerGatewayEnabled
    ? createRouterGatewayAgentRouter({
        gatewayId: config.routerGatewayId,
        sharedSecret: config.routerGatewaySharedSecret,
        service: routerGatewayService,
        nonceRepository: createMongoRouterGatewayNonceRepository(RouterGatewayNonce),
      })
    : undefined;
  if (commandRepository) {
    await Promise.all([
      AuditLog.createIndexes(),
      Router.createIndexes(),
      RouterCommand.createIndexes(),
      RouterConnectorStatus.createIndexes(),
      ConnectorNonce.createIndexes(),
      ...(routerGatewayAgentRouter
        ? [
            RouterGatewayRegistration.createIndexes(),
            RouterGatewayNonce.createIndexes(),
            RouterGatewayJob.createIndexes(),
            RouterGatewayAgentStatus.createIndexes(),
            RouterManagementCredential.createIndexes(),
            RouterManagementRequest.createIndexes(),
          ]
        : []),
    ]);
  } else if (config.mongoUri) {
    await Promise.all([
      AuditLog.createIndexes(),
      Router.createIndexes(),
      ...(routerGatewayAgentRouter
        ? [
            RouterGatewayRegistration.createIndexes(),
            RouterGatewayNonce.createIndexes(),
            RouterGatewayJob.createIndexes(),
            RouterGatewayAgentStatus.createIndexes(),
            RouterManagementCredential.createIndexes(),
            RouterManagementRequest.createIndexes(),
          ]
        : []),
    ]);
  }
  const accessProvisioning = {
    isReady: async () => mikroTik.isReady(),
    isConfigured: () => mikroTik.isConfigured(),
    getConfiguredManagementAddress: () => mikroTik.getManagementAddress?.() ?? null,
    testConnection: async () => mikroTik.testConnection?.() ?? { connected: false, routerState: "unknown" },
    activate: async (transaction, credentials) => {
      if (
        !mongoose.isValidObjectId(config.routerConnectorRouterId) ||
        !transaction?.routerId ||
        String(transaction.routerId) !== String(config.routerConnectorRouterId)
      ) {
        throw new Error("The transaction is not bound to this connector's configured router.");
      }
      const routerRecord = await Router.findOne({
        _id: transaction.routerId,
        enabled: true,
        vendor: "mikrotik",
      }).lean();
      if (!routerRecord) {
        throw new Error("The transaction's configured MikroTik router is unavailable or disabled.");
      }
      const durationHours = Math.max(1, Math.ceil(
        (transaction.packageSnapshot?.durationSeconds ?? 86400) / 3600,
      ));
      const limitUptime = `${durationHours}h`;
      const packageId = String(transaction.packageId ?? "");
      const mapping = routerRecord?.hotspotSettings?.packageMappings?.find(
        (item) => item.packageId === packageId,
      );
      const profile = mapping?.profileName ?? routerRecord?.hotspotSettings?.portalProfile ?? "default";
      const result = await mikroTik.activateHotspotUser({
        username: credentials.username,
        password: credentials.password,
        profile,
        limitUptime,
      });
      return result ? { active: true, ...result } : true;
    },
    disconnect: async (username) => mikroTik.disableHotspotUser(username),
    status: () => mikroTik.getRouterStatus(),
    activeSessions: () => mikroTik.getActiveHotspotUsers(),
    interfaceTraffic: () => mikroTik.getInterfaceTraffic(),
    disconnectSession: (username) => mikroTik.disconnectHotspotUser(username),
    detectNetworkConfiguration: () => mikroTik.detectNetworkConfiguration(),
    ...(mikroTik.getConnectionInfo ? { getConnectionInfo: () => mikroTik.getConnectionInfo() } : {}),
  };

  const liveMonitorService = createLiveNetworkMonitorService({
    accessProvisioning,
  });
  const smsSender = createMoolreSmsSender();

  const app = createApp({
    allowedOrigins: config.allowedOrigins,
    sessionSecret: config.sessionSecret,
    sessionStore,
    secureCookies: config.nodeEnv === "production",
    routerEnrollmentTokenTtlMs: config.routerEnrollmentTokenTtlMinutes * 60 * 1000,
    routerInstallationApiUrl: config.publicApiUrl,
    ...(storage ?? {}),
    databaseType,
    localRepository: storage?.localRepository,
    publicSettingsRepository: storage
      ? () => storage.localRepository.getWorkspace().then((workspace) => workspace.settings)
      : () => SiteSettings.findOne({ key: "default" }).lean(),
    isDatabaseReady: () => storage
      ? true
      : mongoose.connection.readyState === 1,
    paystackSecretKey: config.paystackSecretKey,
    paystackCallbackUrl: config.paystackCallbackUrl,
    paymentRouterId: config.routerConnectorRouterId,
    accessProvisioning,
    smsSender,
    liveMonitorService,
    routerConnectorRouter,
    routerGatewayAgentRouter,
    routerGatewayService,
    routerManagementEnabled: config.routerManagementEnabled,
    devStorage: storage,
  });
  app.listen(config.port, config.nodeEnv === "production" ? "0.0.0.0" : "127.0.0.1", () => {
    console.info(`Xlink API listening on port ${config.port}.`);
  });
  setInterval(() => {}, 1000 * 60 * 60);
  if (config.mongoUri) {
    startAccountExpiryWorker({ accessProvisioning });
  }
} catch (error) {
  console.error("Unable to start the Xlink API.", {
    error: error instanceof Error ? error.name : "Error",
    message: error instanceof Error ? error.message : String(error),
  });
  process.exitCode = 1;
}
