import mongoose from "mongoose";

const advertisementSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, trim: true, maxlength: 64 },
    title: { type: String, required: true, trim: true, maxlength: 100 },
    description: { type: String, trim: true, maxlength: 500, default: "" },
    imageUrl: { type: String, trim: true, maxlength: 2048, default: "" },
    linkUrl: { type: String, trim: true, maxlength: 2048, default: "" },
    enabled: { type: Boolean, default: true },
  },
  { _id: false, strict: "throw" },
);

const portalLayoutSchema = new mongoose.Schema(
  {
    sectionOrder: {
      type: String,
      enum: [
        "hero-advertisements-packages",
        "hero-packages-advertisements",
        "advertisements-hero-packages",
        "advertisements-packages-hero",
        "packages-hero-advertisements",
        "packages-advertisements-hero",
      ],
      default: "hero-advertisements-packages",
    },
    heroAlignment: { type: String, enum: ["left", "center"], default: "left" },
    heroHeight: { type: String, enum: ["compact", "standard", "tall"], default: "standard" },
    advertPosition: { type: String, enum: ["left", "center", "right"], default: "center" },
    advertSize: { type: String, enum: ["small", "medium", "large"], default: "medium" },
    packageColumns: { type: Number, enum: [1, 2, 3, 4], default: 3 },
    theme: { type: String, enum: ["original", "ocean", "forest", "sunset"], default: "original" },
    typography: { type: String, enum: ["system", "modern", "classic"], default: "system" },
  },
  { _id: false, strict: "throw" },
);

const siteSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, default: "default", maxlength: 40 },
    businessName: { type: String, trim: true, maxlength: 100, default: "XLINK HOTSPOT" },
    businessContact: { type: String, trim: true, maxlength: 30, default: "" },
    supportPhone: { type: String, trim: true, maxlength: 30, default: "" },
    supportHours: { type: String, trim: true, maxlength: 100, default: "" },
    wifiSsid: { type: String, trim: true, maxlength: 32, default: "XLINK HOTSPOT" },
    currency: { type: String, enum: ["GHS"], default: "GHS" },
    timezone: { type: String, trim: true, maxlength: 80, default: "Africa/Accra" },
    customerCompensationRatePercent: { type: Number, min: 0, max: 100, default: 0 },
    logoUrl: { type: String, trim: true, maxlength: 2048, default: "" },
    portalName: { type: String, trim: true, maxlength: 100, default: "XLINK HOTSPOT" },
    heroTitle: { type: String, trim: true, maxlength: 100, default: "Stay Connected for Less." },
    portalMessage: { type: String, trim: true, maxlength: 500, default: "" },
    images: {
      heroUrl: { type: String, trim: true, maxlength: 2048, default: "" },
      packagesUrl: { type: String, trim: true, maxlength: 2048, default: "" },
    },
    packageDisplayEnabled: { type: Boolean, default: true },
    layout: { type: portalLayoutSchema, default: () => ({}) },
    advertScrollDurationSeconds: { type: Number, min: 3, max: 60, default: 5 },
    advertisements: {
      type: [advertisementSchema],
      default: [],
      validate: {
        validator: (value) => value.length <= 50,
        message: "A maximum of 50 adverts can be configured.",
      },
    },
    paymentSettings: {
      callbackUrl: { type: String, trim: true, maxlength: 2048, default: "" },
      publicEnabled: { type: Boolean, default: false },
    },
    defaultLanguage: {
      type: String,
      enum: ["en", "fr"],
      default: "en",
    },
    supportedLanguages: {
      type: [String],
      default: ["en", "fr"],
    },
    smsTemplates: {
      type: [
        new mongoose.Schema(
          {
            key: { type: String, required: true, trim: true, maxlength: 80 },
            category: { type: String, enum: ["admin", "automated"], default: "admin" },
            label: { type: String, required: true, trim: true, maxlength: 120 },
            en: { type: String, required: true, trim: true, maxlength: 1000 },
            fr: { type: String, required: true, trim: true, maxlength: 1000 },
            variables: { type: [String], default: [] },
          },
          { _id: false, strict: "throw" },
        ),
      ],
      default: [],
    },
    smsPermissions: {
      allowAdministratorSend: { type: Boolean, default: true },
      allowSupportSend: { type: Boolean, default: false },
      allowBulkSend: { type: Boolean, default: true },
    },
    smsRules: {
      paymentSuccess: { type: Boolean, default: true },
      voucherPurchase: { type: Boolean, default: true },
      loginCredentials: { type: Boolean, default: true },
      subscriptionActivation: { type: Boolean, default: true },
      expiryReminder: { type: Boolean, default: true },
      subscriptionExpired: { type: Boolean, default: true },
      paymentFailure: { type: Boolean, default: false },
      accountSuspension: { type: Boolean, default: true },
      accountReactivation: { type: Boolean, default: true },
    },
    notificationPreferences: {
      paymentSuccess: { type: Boolean, default: true },
      paymentFailed: { type: Boolean, default: true },
      customerNew: { type: Boolean, default: true },
      voucherGenerated: { type: Boolean, default: true },
      voucherLow: { type: Boolean, default: true },
      routerOnline: { type: Boolean, default: true },
      routerOffline: { type: Boolean, default: true },
      gatewayDisconnected: { type: Boolean, default: true },
      routerConnectionFailed: { type: Boolean, default: true },
      subscriptionExpiry: { type: Boolean, default: true },
      smsFailed: { type: Boolean, default: true },
      systemErrors: { type: Boolean, default: true },
      lowVoucherThreshold: { type: Number, min: 1, max: 1000, default: 10 },
      lowSmsBalanceThreshold: { type: Number, min: 0, max: 100000, default: 100 },
      expiryReminderHours: { type: Number, min: 1, max: 168, default: 2 },
    },
    healthAlertPreferences: {
      enabled: { type: Boolean, default: true },
      inAppEnabled: { type: Boolean, default: true },
      telegramEnabled: { type: Boolean, default: true },
      smsEnabled: { type: Boolean, default: false },
      smsRecipients: { type: [String], default: [] },
      cooldownMinutes: { type: Number, min: 1, max: 1440, default: 15 },
      recoveryNotifications: { type: Boolean, default: true },
      memoryWarningPercent: { type: Number, min: 50, max: 98, default: 80 },
      memoryCriticalPercent: { type: Number, min: 60, max: 99, default: 92 },
      diskWarningPercent: { type: Number, min: 50, max: 98, default: 80 },
      diskCriticalPercent: { type: Number, min: 60, max: 99, default: 92 },
      cpuWarningPercent: { type: Number, min: 50, max: 98, default: 80 },
      cpuCriticalPercent: { type: Number, min: 60, max: 99, default: 95 },
      retentionDays: { type: Number, min: 1, max: 180, default: 30 },
    },
    liveMonitorThresholds: {
      capacityTarget: { type: Number, min: 1, max: 10000, default: 50 },
      capacityWarningPercent: { type: Number, min: 10, max: 100, default: 80 },
      cpuWarningPercent: { type: Number, min: 10, max: 100, default: 85 },
      memoryWarningPercent: { type: Number, min: 10, max: 100, default: 90 },
    },
  },
  { timestamps: true, strict: "throw" },
);

export const SiteSettings = mongoose.model("SiteSettings", siteSettingsSchema);
