import mongoose from "mongoose";

const notificationSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: [
        "payment",
        "payment_success",
        "payment_failed",
        "customer_new",
        "router",
        "router_online",
        "router_offline",
        "gateway_disconnected",
        "router_connection_failed",
        "activation",
        "security",
        "voucher",
        "voucher_generated",
        "voucher_low",
        "subscription_expiry",
        "sms_failed",
        "system",
      ],
      default: "system",
      required: true,
    },
    severity: {
      type: String,
      enum: ["low", "medium", "high"],
      default: "medium",
      required: true,
    },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    message: { type: String, required: true, trim: true, maxlength: 1000 },
    read: { type: Boolean, default: false, required: true },
    link: { type: String, trim: true, maxlength: 200, default: "" },
    metadata: { type: mongoose.Schema.Types.Mixed, default: null },
    readBy: { type: [String], default: [] },
    archivedBy: { type: [String], default: [] },
    deletedBy: { type: [String], default: [] },
    recipientRoles: {
      type: [String],
      default: ["owner", "administrator", "support"],
    },
    recipientAdminId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AdminUser",
      default: null,
    },
    dedupeKey: {
      type: String,
      trim: true,
      maxlength: 180,
      default: undefined,
    },
  },
  { timestamps: true, strict: "throw" },
);

notificationSchema.index({ read: 1, createdAt: -1 });
notificationSchema.index({ type: 1, createdAt: -1 });
notificationSchema.index({ recipientAdminId: 1, createdAt: -1 });
notificationSchema.index(
  { dedupeKey: 1 },
  { unique: true, sparse: true, name: "unique_notification_dedupe_key" },
);

export const Notification = mongoose.model("Notification", notificationSchema);
