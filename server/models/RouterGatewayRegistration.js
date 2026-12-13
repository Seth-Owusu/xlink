import mongoose from "mongoose";

const publicKeyPattern = /^[A-Za-z0-9+/]{43}=$/;

const routerGatewayRegistrationSchema = new mongoose.Schema(
  {
    routerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Router",
      required: true,
    },
    gatewayId: {
      type: String,
      required: true,
      trim: true,
      match: /^[A-Za-z0-9_-]{1,100}$/,
    },
    routerIdentity: {
      type: String,
      required: true,
      match: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    },
    wireGuardPublicKey: {
      type: String,
      required: true,
      select: false,
      match: publicKeyPattern,
      validate: {
        validator: (value) =>
          typeof value === "string" &&
          Buffer.from(value, "base64").toString("base64") === value,
        message: "WireGuard public key must encode exactly 32 bytes.",
      },
    },
    tunnelAddress: {
      type: String,
      required: true,
      match: /^(?:\d{1,3}\.){3}\d{1,3}$/,
    },
    status: {
      type: String,
      enum: ["pending", "connected", "offline", "revoked"],
      default: "pending",
      required: true,
    },
    provisioningStatus: {
      type: String,
      enum: [
        "not_requested",
        "queued",
        "provisioning",
        "provisioned",
        "failed",
        "revocation_pending",
        "revocation_failed",
        "revoked",
      ],
      default: "not_requested",
      required: true,
    },
    provisioningJobId: {
      type: String,
      match: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      default: null,
    },
    active: { type: Boolean, default: true, required: true },
    tunnelAddressReserved: { type: Boolean, default: true, required: true },
    registeredAt: { type: Date, required: true },
    connectedAt: { type: Date, default: null },
    lastSeenAt: { type: Date, default: null },
    lastHandshakeAt: { type: Date, default: null },
    allowedIps: { type: [String], default: [] },
    transferRxBytes: { type: Number, min: 0, default: null },
    transferTxBytes: { type: Number, min: 0, default: null },
    statusReason: {
      type: String,
      enum: [
        "awaiting_provisioning",
        "peer_missing",
        "allowed_ips_mismatch",
        "handshake_missing",
        "handshake_stale",
        "agent_unavailable",
        "verified",
      ],
      default: "awaiting_provisioning",
    },
    revokedAt: { type: Date, default: null },
    revocationReason: {
      type: String,
      enum: ["admin", "router-disabled", "router-unavailable"],
      default: null,
    },
  },
  { timestamps: true, strict: "throw" },
);

routerGatewayRegistrationSchema.index({ routerId: 1, active: 1 });
routerGatewayRegistrationSchema.index(
  { routerId: 1 },
  { unique: true, partialFilterExpression: { active: true } },
);
routerGatewayRegistrationSchema.index({ routerIdentity: 1 }, { unique: true });
routerGatewayRegistrationSchema.index({ wireGuardPublicKey: 1 }, { unique: true });
routerGatewayRegistrationSchema.index(
  { tunnelAddress: 1 },
  {
    name: "tunnelAddress_1",
    unique: true,
    partialFilterExpression: { tunnelAddressReserved: true },
  },
);
routerGatewayRegistrationSchema.index({ gatewayId: 1, status: 1, lastSeenAt: -1 });

export const RouterGatewayRegistration = mongoose.model(
  "RouterGatewayRegistration",
  routerGatewayRegistrationSchema,
);
