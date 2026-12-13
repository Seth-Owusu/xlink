import mongoose from "mongoose";

const routerGatewayNonceSchema = new mongoose.Schema(
  {
    gatewayId: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
    },
    nonce: { type: String, required: true, maxlength: 64 },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: false, strict: "throw" },
);

routerGatewayNonceSchema.index({ gatewayId: 1, nonce: 1 }, { unique: true });
routerGatewayNonceSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const RouterGatewayNonce = mongoose.model(
  "RouterGatewayNonce",
  routerGatewayNonceSchema,
);
