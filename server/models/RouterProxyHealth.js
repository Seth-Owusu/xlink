import mongoose from "mongoose";

const routerProxyStatusSchema = new mongoose.Schema(
  {
    gatewayId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      match: /^[A-Za-z0-9_-]{1,100}$/,
    },
    lastPollAt: { type: Date, required: true },
    pollIntervalMs: { type: Number, min: 1000, max: 300000, default: 15000 },
    trackedRouters: { type: Number, min: 0, default: 0 },
  },
  { timestamps: true, strict: "throw" },
);

routerProxyStatusSchema.index({ lastPollAt: -1 });

const ALLOWED_STATES = [
  "authenticated",
  "connected",
  "disconnected",
  "online",
  "offline",
  "authentication_failed",
  "certificate_error",
  "timeout",
  "unavailable",
  "unknown",
];

const routerProxyRouterHealthSchema = new mongoose.Schema(
  {
    routerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Router",
      required: true,
      unique: true,
    },
    gatewayId: {
      type: String,
      required: true,
      trim: true,
      match: /^[A-Za-z0-9_-]{1,100}$/,
    },
    tunnelAddress: { type: String, trim: true, maxlength: 64, default: null },
    managementConnectionStatus: {
      type: String,
      enum: ALLOWED_STATES,
      default: "unknown",
      required: true,
    },
    routerOsStatus: {
      type: String,
      enum: ALLOWED_STATES,
      default: "unknown",
      required: true,
    },
    lastCheckedAt: { type: Date, default: null },
    reportedAt: { type: Date, required: true },
  },
  { timestamps: true, strict: "throw" },
);

routerProxyRouterHealthSchema.index({ gatewayId: 1, reportedAt: -1 });

export const RouterProxyStatus = mongoose.model(
  "RouterProxyStatus",
  routerProxyStatusSchema,
);

export const RouterProxyRouterHealth = mongoose.model(
  "RouterProxyRouterHealth",
  routerProxyRouterHealthSchema,
);
