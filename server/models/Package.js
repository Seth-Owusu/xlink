import mongoose from "mongoose";

const integerValidator = {
  validator: (value) => value === null || Number.isSafeInteger(value),
  message: "{PATH} must be a safe integer.",
};

const packageSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 80,
    },
    description: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    pricePesewas: {
      type: Number,
      required: true,
      min: 1,
      validate: integerValidator,
    },
    currency: {
      type: String,
      enum: ["GHS"],
      default: "GHS",
      required: true,
    },
    durationSeconds: {
      type: Number,
      required: true,
      min: 1,
      validate: integerValidator,
    },
    dataLimitBytes: {
      type: Number,
      min: 1,
      validate: integerValidator,
      default: null,
    },
    speedLimits: {
      uploadKbps: {
        type: Number,
        min: 1,
        validate: integerValidator,
        default: null,
      },
      downloadKbps: {
        type: Number,
        min: 1,
        validate: integerValidator,
        default: null,
      },
    },
    deviceLimit: {
      type: Number,
      min: 1,
      validate: integerValidator,
      default: null,
    },
    sessionPolicy: {
      type: String,
      enum: ["single", "multiple"],
      default: "single",
      required: true,
    },
    enabled: {
      type: Boolean,
      default: true,
      required: true,
    },
    benefits: {
      type: [{ type: String, trim: true, maxlength: 120 }],
      default: [],
    },
  },
  {
    timestamps: true,
    strict: "throw",
  },
);

packageSchema.index({ enabled: 1, pricePesewas: 1 });

export const Package = mongoose.model("Package", packageSchema);
