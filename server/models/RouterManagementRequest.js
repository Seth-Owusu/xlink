import mongoose from "mongoose";

const encryptedCredentialsSchema = new mongoose.Schema(
  {
    version: { type: Number, required: true, enum: [1] },
    iv: { type: String, required: true, match: /^[A-Za-z0-9_-]{16}$/ },
    authTag: { type: String, required: true, match: /^[A-Za-z0-9_-]{22}$/ },
    ciphertext: { type: String, required: true, maxlength: 100_000 },
  },
  { _id: false, strict: "throw" },
);

const routerManagementRequestSchema = new mongoose.Schema(
  {
    requestId: {
      type: String,
      required: true,
      unique: true,
      match: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    },
    gatewayId: {
      type: String,
      required: true,
      trim: true,
      match: /^[A-Za-z0-9_-]{1,100}$/,
    },
    routerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Router",
      required: true,
    },
    routerIdentity: {
      type: String,
      required: true,
      match: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    },
    tunnelAddress: {
      type: String,
      required: true,
      match: /^(?:10\.(?:[0-9]{1,3}\.){2}[0-9]{1,3}|172\.(?:1[6-9]|2[0-9]|3[01])\.(?:[0-9]{1,3}\.)[0-9]{1,3}|192\.168\.(?:[0-9]{1,3}\.)[0-9]{1,3})$/,
    },
    operation: {
      type: String,
      enum: ["overview", "interfaces", "active_hotspot_users", "active_pppoe_sessions", "uptime"],
      required: true,
    },
    encryptedCredentials: {
      type: encryptedCredentialsSchema,
      required: true,
      select: false,
    },
    requestedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AdminUser",
      required: true,
    },
    status: {
      type: String,
      enum: ["queued", "running", "succeeded", "failed", "expired"],
      default: "queued",
      required: true,
    },
    active: { type: Boolean, default: true, required: true },
    attempts: { type: Number, min: 0, default: 0 },
    leaseExpiresAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
    result: { type: mongoose.Schema.Types.Mixed, default: null },
    errorCode: {
      type: String,
      enum: [
        "router_api_unavailable",
        "router_authentication_failed",
        "router_offline",
        "router_timeout",
        "router_tls_error",
        "router_response_too_large",
        "router_invalid_response",
        "gateway_offline",
        "router_peer_unverified",
      ],
      default: null,
    },
    completedAt: { type: Date, default: null },
    purgeAt: { type: Date, required: true },
  },
  { timestamps: true, strict: "throw" },
);

routerManagementRequestSchema.index({ gatewayId:  1, status: 1, createdAt: 1 });
routerManagementRequestSchema.index(
  { routerIdentity: 1 },
  { unique: true, partialFilterExpression: { active: true } },
);
routerManagementRequestSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

export const RouterManagementRequest = mongoose.model(
  "RouterManagementRequest",
  routerManagementRequestSchema,
);
