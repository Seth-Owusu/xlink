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
  },
  { timestamps: true, strict: "throw" },
);

routerGatewayAgentStatusSchema.index({ status: 1, lastSeenAt: -1 });

export const RouterGatewayAgentStatus = mongoose.model(
  "RouterGatewayAgentStatus",
  routerGatewayAgentStatusSchema,
);
