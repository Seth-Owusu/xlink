import mongoose from "mongoose";

const customerSessionSchema = new mongoose.Schema(
  {
    tokenHash: {
      type: String,
      required: true,
      unique: true,
      match: /^[a-f0-9]{64}$/,
      select: false,
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
      index: true,
    },
    authMethod: {
      type: String,
      enum: ["password", "voucher", "otp", "qr"],
      required: true,
    },
    userAgent: {
      type: String,
      trim: true,
      maxlength: 256,
      default: "",
    },
    ipAddress: {
      type: String,
      trim: true,
      maxlength: 64,
      default: "",
    },
    lastSeenAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
    expiresAt: {
      type: Date,
      required: true,
      index: { expireAfterSeconds: 0 },
    },
    revokedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true, strict: "throw" },
);

customerSessionSchema.index({ customerId: 1, revokedAt: 1, expiresAt: -1 });

export const CustomerSession = mongoose.model("CustomerSession", customerSessionSchema);
