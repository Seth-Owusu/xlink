import mongoose from "mongoose";

const connectorNonceSchema = new mongoose.Schema(
  {
    siteId: { type: String, required: true, trim: true, maxlength: 100 },
    nonce: { type: String, required: true, maxlength: 64 },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: false, strict: "throw" },
);

connectorNonceSchema.index({ siteId: 1, nonce: 1 }, { unique: true });
connectorNonceSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const ConnectorNonce = mongoose.model("ConnectorNonce", connectorNonceSchema);
