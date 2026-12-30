import mongoose from "mongoose";

const routerGatewayAgentStatusSchema = new mongoose.Schema(
  {
    gatewayId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      match: /^[A-Za-z0-9_-]{1,100}$/,
    },
    interfaceName: {
      type: String,
      required: true,
      match: /^[A-Za-z0-9_.-]{1,15}$/,
    },
    gatewayPublicKey: {
      type: String,
      required: true,
      select: false,
      match: /^[A-Za-z0-9+/]{43}=$/,
    },
    status: {
      type: String,
      enum: ["online", "offline"],
      default: "offline",
      required: true,
    },
    connectedAt: { type: Date, default: null },
    lastSeenAt: { type: Date, required: true },
    peerCount: { type: Number, min: 0, required: true },
    hostMetrics: {
      type: new mongoose.Schema(
        {
          hostname: { type: String, trim: true, maxlength: 128, default: null },
          osPlatform: { type: String, trim: true, maxlength: 40, default: null },
          osRelease: { type: String, trim: true, maxlength: 80, default: null },
          arch: { type: String, trim: true, maxlength: 40, default: null },
          uptimeSeconds: { type: Number, min: 0, default: null },
          cpuCores: { type: Number, min: 1, max: 512, default: null },
          loadAverage1m: { type: Number, min: 0, default: null },
          cpuUsagePercent: { type: Number, min: 0, max: 100, default: null },
          memoryTotalBytes: { type: Number, min: 0, default: null },
          memoryUsedBytes: { type: Number, min: 0, default: null },
          memoryUsagePercent: { type: Number, min: 0, max: 100, default: null },
          diskTotalBytes: { type: Number, min: 0, default: null },
          diskUsedBytes: { type: Number, min: 0, default: null },
          diskAvailableBytes: { type: Number, min: 0, default: null },
          diskUsagePercent: { type: Number, min: 0, max: 100, default: null },
          listenPort: { type: Number, min: 1, max: 65535, default: null },
          interfaceAddress: { type: String, trim: true, maxlength: 64, default: null },
          publicIp: { type: String, trim: true, maxlength: 64, default: null },
          activePeers: { type: Number, min: 0, default: null },
          stalePeers: { type: Number, min: 0, default: null },
          reportedAt: { type: Date, default: null },
        },
        { _id: false, strict: "throw" },
      ),
      default: null,
    },
  },
  { timestamps: true, strict: "throw" },
);

routerGatewayAgentStatusSchema.index({ status: 1, lastSeenAt: -1 });

export const RouterGatewayAgentStatus = mongoose.model(
  "RouterGatewayAgentStatus",
  routerGatewayAgentStatusSchema,
);
