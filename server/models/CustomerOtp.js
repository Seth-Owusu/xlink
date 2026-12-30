import mongoose from "mongoose";

const customerOtpSchema = new mongoose.Schema(
  {
    phoneNumber: {
      type: String,
      required: true,
      trim: true,
      match: /^\+233\d{9}$/,
    },
    purpose: {
      type: String,
      enum: ["login", "password_reset"],
      required: true,
    },
    codeHash: {
      type: String,
      required: true,
      match: /^[a-f0-9]{64}$/,
      select: false,
    },
    attempts: {
      type: Number,
      default: 0,
      min: 0,
      max: 20,
      validate: Number.isSafeInteger,
    },
    maxAttempts: {
      type: Number,
      default: 5,
      min: 1,
      max: 10,
      validate: Number.isSafeInteger,
    },
    expiresAt: {
      type: Date,
      required: true,
      index: { expireAfterSeconds: 0 },
    },
    resendAvailableAt: {
      type: Date,
      required: true,
    },
    consumedAt: {
      type: Date,
      default: null,
    },
    resetTokenHash: {
      type: String,
      match: /^[a-f0-9]{64}$/,
      default: null,
      select: false,
    },
    resetExpiresAt: {
      type: Date,
      default: null,
    },
    ipAddress: {
      type: String,
      trim: true,
      maxlength: 64,
      default: "",
    },
  },
  { timestamps: true, strict: "throw" },
);

customerOtpSchema.index({ phoneNumber: 1, purpose: 1, createdAt: -1 });
customerOtpSchema.index({ resetTokenHash: 1 }, { sparse: true });

export const CustomerOtp = mongoose.model("CustomerOtp", customerOtpSchema);
