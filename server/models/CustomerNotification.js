import mongoose from "mongoose";

const customerNotificationSchema = new mongoose.Schema(
  {
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
      index: true,
    },
    hotspotAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "HotspotAccount",
      default: null,
    },
    type: {
      type: String,
      enum: [
        "package_activated",
        "payment_success",
        "data_low",
        "data_80",
        "data_90",
        "data_exhausted",
        "expiring_soon",
        "expired",
      ],
      required: true,
    },
    severity: {
      type: String,
      enum: ["info", "warning", "critical"],
      default: "info",
      required: true,
    },
    titleEn: { type: String, required: true, maxlength: 160 },
    titleFr: { type: String, required: true, maxlength: 160 },
    messageEn: { type: String, required: true, maxlength: 600 },
    messageFr: { type: String, required: true, maxlength: 600 },
    dedupeKey: {
      type: String,
      required: true,
      unique: true,
      maxlength: 200,
    },
    smsStatus: {
      type: String,
      enum: ["none", "sent", "failed", "not_configured", "skipped"],
      default: "none",
    },
    readAt: {
      type: Date,
      default: null,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
  },
  { timestamps: true, strict: "throw" },
);

customerNotificationSchema.index({ customerId: 1, createdAt: -1 });

export const CustomerNotification = mongoose.model("CustomerNotification", customerNotificationSchema);
