import mongoose from "mongoose";

const packageMappingSchema = new mongoose.Schema(
  {
    packageId: { type: String, required: true, trim: true, maxlength: 64 },
    profileName: { type: String, required: true, trim: true, maxlength: 80 },
  },
  { _id: false, strict: "throw" },
);

const hotspotSettingsSchema = new mongoose.Schema(
  {
    ssid: { type: String, trim: true, maxlength: 32, default: "" },
    portalProfile: { type: String, trim: true, maxlength: 80, default: "" },
    packageMappings: { type: [packageMappingSchema], default: [] },
  },
  { _id: false, strict: "throw" },
);

const routerSetupProfileSchema = new mongoose.Schema(
  {
    routerState: {
      type: String,
      enum: ["blank", "working"],
      default: "blank",
      required: true,
    },
    wifiVouchers: { type: Boolean, default: true, required: true },
    pppoeLines: { type: Boolean, default: false, required: true },
    brandedPortal: { type: Boolean, default: true, required: true },
    blockHotspotSharing: { type: Boolean, default: false, required: true },
    capacity: {
      type: String,
      enum: ["S", "M", "L", "XL"],
      default: "S",
      required: true,
    },
    loginPageAddress: { type: String, trim: true, maxlength: 253, default: "" },
    officeNetwork: { type: Boolean, default: false, required: true },
    internetPort: {
      type: String,
      trim: true,
      match: /^ether[1-9]\d*$/,
      default: "ether1",
      required: true,
    },
  },
  { _id: false, strict: "throw" },
);

const routerSchema = new mongoose.Schema(
  {
    displayName: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 100,
    },
    location: { type: String, trim: true, maxlength: 120, default: "" },
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AdminUser",
      default: null,
    },
    vendor: {
      type: String,
      enum: ["mikrotik", "ruijie"],
      default: null,
    },
    managementMode: {
      type: String,
      enum: ["private-network", "cloud"],
      default: null,
    },
    managementAddress: { type: String, trim: true, maxlength: 255, default: "" },
    deviceModel: { type: String, trim: true, maxlength: 100, default: "" },
    firmwareVersion: { type: String, trim: true, maxlength: 80, default: "" },
    hotspotSettings: { type: hotspotSettingsSchema, default: () => ({}) },
    setupProfile: { type: routerSetupProfileSchema, default: () => ({}) },
    enabled: { type: Boolean, default: true, required: true },
    connectionStatus: {
      type: String,
      enum: ["unknown", "online", "offline"],
      default: "unknown",
      required: true,
    },
    lastHealthCheckAt: { type: Date, default: null },
    registrationStatus: {
      type: String,
      enum: ["unregistered", "pending", "registered"],
      default: "unregistered",
      required: true,
    },
    enrollmentTokenHash: {
      type: String,
      select: false,
      match: /^[a-f\d]{64}$/,
    },
    enrollmentPurpose: {
      type: String,
      enum: ["device", "routeros-installation"],
      default: "device",
    },
    enrollmentCreatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AdminUser",
      select: false,
    },
    enrollmentGatewayId: {
      type: String,
      trim: true,
      match: /^[A-Za-z0-9_-]{1,100}$/,
      default: null,
    },
    enrollmentCreatedAt: { type: Date, default: null },
    enrollmentExpiresAt: { type: Date, default: null },
    installationAuthorizationHash: {
      type: String,
      select: false,
      match: /^[a-f\d]{64}$/,
    },
    installationAuthorizationExpiresAt: { type: Date, default: null },
    installationAuthorizationCreatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AdminUser",
      select: false,
    },
    installationAuthorizationGatewayId: {
      type: String,
      trim: true,
      match: /^[A-Za-z0-9_-]{1,100}$/,
      default: null,
    },
    onboardingMode: {
      type: String,
      enum: ["preserve-existing", "fresh-xlink"],
      default: "preserve-existing",
    },
    verificationTokenHash: {
      type: String,
      select: false,
      match: /^[a-f\d]{64}$/,
    },
    verificationTokenExpiresAt: { type: Date, default: null },
    bootstrapVerifiedAt: { type: Date, default: null },
    bootstrapReport: {
      boardName: { type: String, trim: true, maxlength: 100 },
      architecture: { type: String, trim: true, maxlength: 60 },
      routerOsVersion: { type: String, trim: true, maxlength: 80 },
      tunnelAddress: { type: String, trim: true, maxlength: 64 },
      apiPort: { type: Number, min: 1, max: 65535 },
      apiServiceEnabled: { type: Boolean },
      tlsCertificatePresent: { type: Boolean },
      firewallRuleInstalled: { type: Boolean },
    },
    pendingApiCredentialHandoff: {
      handoffId: { type: String, trim: true, maxlength: 64 },
      apiUsername: { type: String, trim: true, maxlength: 32 },
      apiPort: { type: Number, min: 1, max: 65535 },
      expiresAt: { type: Date },
      encryptedPayload: {
        type: {
          iv: { type: String },
          authTag: { type: String },
          ciphertext: { type: String },
        },
        select: false,
      },
    },
    registeredAt: { type: Date, default: null },
    gatewayHandshakeAt: { type: Date, default: null },
    routerAuthenticatedAt: { type: Date, default: null },
    devicePublicKey: {
      type: String,
      select: false,
      match: /^[A-Za-z0-9+/]{43}=$/,
    },
    credentialReference: {
      type: String,
      trim: true,
      maxlength: 200,
      default: null,
    },
    metadata: {
      routerOsVersion: { type: String, trim: true, maxlength: 80 },
      managementMode: { type: String, enum: ["vpn", "private-network", "cloud"] },
    },
  },
  { timestamps: true, strict: "throw" },
);

routerSchema.index({ displayName: 1 }, { unique: true });
routerSchema.index({ enrollmentTokenHash: 1 }, { unique: true, sparse: true });
routerSchema.index({ installationAuthorizationHash: 1 }, { unique: true, sparse: true });
routerSchema.index({ devicePublicKey: 1 }, { unique: true, sparse: true });
routerSchema.index({ ownerId: 1, registrationStatus: 1 });

export const Router = mongoose.model("Router", routerSchema);
