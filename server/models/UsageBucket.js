import mongoose from "mongoose";

const usageBucketSchema = new mongoose.Schema(
  {
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      default: null,
    },
    hotspotAccountId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "HotspotAccount",
      default: null,
    },
    usernameReference: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    bucketType: {
      type: String,
      enum: ["hour", "day"],
      required: true,
    },
    bucketStart: {
      type: Date,
      required: true,
    },
    downloadBytes: {
      type: Number,
      min: 0,
      default: 0,
    },
    uploadBytes: {
      type: Number,
      min: 0,
      default: 0,
    },
    totalBytes: {
      type: Number,
      min: 0,
      default: 0,
    },
    sampleCount: {
      type: Number,
      min: 0,
      default: 0,
    },
    source: {
      type: String,
      enum: ["live-mikrotik", "recorded"],
      default: "live-mikrotik",
    },
    lastUpdatedAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
  },
  { timestamps: true, strict: "throw" },
);

usageBucketSchema.index(
  { usernameReference: 1, bucketType: 1, bucketStart: 1 },
  { unique: true, name: "unique_usage_bucket" },
);
usageBucketSchema.index({ customerId: 1, bucketType: 1, bucketStart: 1 });
usageBucketSchema.index({ hotspotAccountId: 1, bucketType: 1, bucketStart: 1 });

export const UsageBucket = mongoose.model("UsageBucket", usageBucketSchema);
