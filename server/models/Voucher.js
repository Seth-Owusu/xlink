import mongoose from "mongoose";

const voucherSchema = new mongoose.Schema(
  {
    tokenHash: {
      type: String,
      required: true,
      unique: true,
      select: false,
      minlength: 64,
      maxlength: 128,
    },
    packageId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Package",
      required: true,
    },
    expiresAt: { type: Date, default: null },
    usageLimit: {
      type: Number,
      min: 1,
      default: 1,
      validate: Number.isSafeInteger,
    },
    usageCount: {
      type: Number,
      min: 0,
      default: 0,
      validate: Number.isSafeInteger,
    },
    disabled: { type: Boolean, default: false },
    redemptions: [
      {
        customerId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Customer",
          default: null,
        },
        redeemedAt: { type: Date, required: true },
        transactionId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Transaction",
          default: null,
        },
      },
    ],
  },
  { timestamps: true, strict: "throw" },
);

voucherSchema.index({ packageId: 1, createdAt: -1 });
voucherSchema.index({ disabled: 1, expiresAt: 1 });

export const Voucher = mongoose.model("Voucher", voucherSchema);
