export const SUPPORTED_LANGUAGES = ["en", "fr"];

export function normalizeLanguage(value, fallback = "en") {
  if (typeof value === "string") {
    const clean = value.trim().toLowerCase();
    if (clean === "fr" || clean.startsWith("fr-")) return "fr";
    if (clean === "en" || clean.startsWith("en-")) return "en";
  }
  return SUPPORTED_LANGUAGES.includes(fallback) ? fallback : "en";
}

export function normalizeGhanaPhone(value) {
  if (typeof value !== "string") return null;
  const compact = value.replace(/[\s\-()]/g, "");
  if (/^\+233\d{9}$/.test(compact)) return compact;
  if (/^233\d{9}$/.test(compact)) return `+${compact}`;
  if (/^0\d{9}$/.test(compact)) return `+233${compact.slice(1)}`;
  return null;
}

export function estimateSmsSegments(text) {
  const message = typeof text === "string" ? text : "";
  const isUnicode = /[^\x00-\x7F]/.test(message);
  const length = message.length;
  if (length === 0) return { characters: 0, segments: 0, encoding: isUnicode ? "UCS-2" : "GSM-7" };
  const singleLimit = isUnicode ? 70 : 160;
  const multiLimit = isUnicode ? 67 : 153;
  const segments = length <= singleLimit ? 1 : Math.ceil(length / multiLimit);
  return { characters: length, segments, encoding: isUnicode ? "UCS-2" : "GSM-7" };
}

export const DEFAULT_SMS_PERMISSIONS = Object.freeze({
  allowAdministratorSend: true,
  allowSupportSend: false,
  allowBulkSend: true,
});

export const DEFAULT_SMS_RULES = Object.freeze({
  paymentSuccess: true,
  voucherPurchase: true,
  loginCredentials: true,
  subscriptionActivation: true,
  expiryReminder: true,
  subscriptionExpired: true,
  paymentFailure: false,
  accountSuspension: true,
  accountReactivation: true,
  otpLogin: true,
  otpPasswordReset: true,
  dataAlerts: true,
  accountCredentials: true,
  accountRecovery: true,
});

export const DEFAULT_NOTIFICATION_PREFERENCES = Object.freeze({
  paymentSuccess: true,
  paymentFailed: true,
  customerNew: true,
  voucherGenerated: true,
  voucherLow: true,
  routerOnline: true,
  routerOffline: true,
  gatewayDisconnected: true,
  routerConnectionFailed: true,
  subscriptionExpiry: true,
  smsFailed: true,
  systemErrors: true,
  lowVoucherThreshold: 10,
  lowSmsBalanceThreshold: 100,
  expiryReminderHours: 2,
});

export const DEFAULT_SMS_TEMPLATES = [
  // Automated customer event templates
  {
    key: "otp_login",
    category: "automated",
    label: "Customer login verification code",
    variables: ["brand", "code", "expiresMinutes"],
    en: "{{brand}}: Your login verification code is {{code}}. It expires in {{expiresMinutes}} minutes. Do not share this code.",
    fr: "{{brand}} : Votre code de verification de connexion est {{code}}. Il expire dans {{expiresMinutes}} minutes. Ne le partagez pas.",
  },
  {
    key: "otp_password_reset",
    category: "automated",
    label: "Customer password reset code",
    variables: ["brand", "code", "expiresMinutes"],
    en: "{{brand}}: Your password reset code is {{code}}. It expires in {{expiresMinutes}} minutes. If you did not request this, ignore this message.",
    fr: "{{brand}} : Votre code de reinitialisation du mot de passe est {{code}}. Il expire dans {{expiresMinutes}} minutes. Ignorez ce message si vous n'en etes pas l'auteur.",
  },
  {
    key: "account_credentials",
    category: "automated",
    label: "Customer portal account setup credentials",
    variables: ["brand", "username", "password"],
    en: "{{brand}}\nYour package is activated successfully.\n\nUsername: {{username}}\nPassword: {{password}}\n\nLogin to your XLINK Customer Dashboard to monitor your data usage and subscription.",
    fr: "{{brand}}\nVotre forfait est active avec succes.\n\nIdentifiant : {{username}}\nMot de passe : {{password}}\n\nConnectez-vous a votre espace client XLINK pour suivre votre consommation et votre abonnement.",
  },
  {
    key: "account_recovery_credentials",
    category: "automated",
    label: "Customer account recovery credentials",
    variables: ["brand", "username", "password"],
    en: "{{brand}}\nYour account recovery is complete.\n\nUsername: {{username}}\nTemporary Password: {{password}}\n\nSign in and change your password immediately.",
    fr: "{{brand}}\nLa recuperation de votre compte est terminee.\n\nIdentifiant : {{username}}\nMot de passe temporaire : {{password}}\n\nConnectez-vous et changez votre mot de passe immediatement.",
  },
  {
    key: "data_low",
    category: "automated",
    label: "Low data allowance warning",
    variables: ["brand", "packageName", "remaining"],
    en: "{{brand}}: Your {{packageName}} data allowance is running low ({{remaining}} left). Visit the portal to buy more data.",
    fr: "{{brand}} : Votre volume de donnees {{packageName}} est presque epuise ({{remaining}} restant). Visitez le portail pour recharger.",
  },
  {
    key: "data_warning_80",
    category: "automated",
    label: "80% data consumed warning",
    variables: ["brand", "packageName", "remaining"],
    en: "{{brand}}: You have used 80% of your {{packageName}} data ({{remaining}} remaining). Renew anytime on the portal.",
    fr: "{{brand}} : Vous avez consomme 80% de votre forfait {{packageName}} ({{remaining}} restant). Rechargez sur le portail.",
  },
  {
    key: "data_warning_90",
    category: "automated",
    label: "90% data consumed warning",
    variables: ["brand", "packageName", "remaining"],
    en: "{{brand}}: You have used 90% of your {{packageName}} data ({{remaining}} remaining). Buy more data to stay connected.",
    fr: "{{brand}} : Vous avez consomme 90% de votre forfait {{packageName}} ({{remaining}} restant). Achetez un forfait pour rester connecte.",
  },
  {
    key: "data_exhausted",
    category: "automated",
    label: "Data allowance exhausted",
    variables: ["brand", "packageName"],
    en: "{{brand}}: Your {{packageName}} data allowance has been exhausted. Visit the portal to purchase a new package.",
    fr: "{{brand}} : Votre volume de donnees {{packageName}} est epuise. Visitez le portail pour acheter un nouveau forfait.",
  },
  {
    key: "payment_success",
    category: "automated",
    label: "Successful payment",
    variables: ["brand", "packageName", "amount", "reference"],
    en: "{{brand}}: Payment confirmed ({{amount}}) for {{packageName}}. Ref: {{reference}}. Thank you for choosing us.",
    fr: "{{brand}} : Paiement confirme ({{amount}}) pour {{packageName}}. Ref : {{reference}}. Merci de votre confiance.",
  },
  {
    key: "voucher_purchase",
    category: "automated",
    label: "Voucher purchase",
    variables: ["brand", "packageName", "voucherCode", "reference"],
    en: "{{brand}}: Your voucher for {{packageName}} is ready. Code: {{voucherCode}}. Ref: {{reference}}.",
    fr: "{{brand}} : Votre code Wi-Fi pour {{packageName}} est pret. Code : {{voucherCode}}. Ref : {{reference}}.",
  },
  {
    key: "login_credentials",
    category: "automated",
    label: "Login credentials",
    variables: ["brand", "packageName", "username", "password", "reference"],
    en: "{{brand}}: Your {{packageName}} Wi-Fi access is active. Use username {{username}}, password {{password}}. Ref: {{reference}}.",
    fr: "{{brand}} : Votre acces Wi-Fi {{packageName}} est actif. Identifiant {{username}}, mot de passe {{password}}. Ref : {{reference}}.",
  },
  {
    key: "subscription_activation",
    category: "automated",
    label: "Subscription activation",
    variables: ["brand", "packageName", "username", "expiresAt"],
    en: "{{brand}}: Your {{packageName}} Wi-Fi access ({{username}}) is now active until {{expiresAt}}. Enjoy browsing.",
    fr: "{{brand}} : Votre acces Wi-Fi {{packageName}} ({{username}}) est actif jusqu'au {{expiresAt}}. Bonne navigation.",
  },
  {
    key: "expiry_reminder",
    category: "automated",
    label: "Subscription expiry reminder",
    variables: ["brand", "packageName", "username", "expiresAt"],
    en: "{{brand}}: Reminder - your {{packageName}} access ({{username}}) expires on {{expiresAt}}. Renew anytime on the portal.",
    fr: "{{brand}} : Rappel - votre acces {{packageName}} ({{username}}) expire le {{expiresAt}}. Renouvelez sur le portail.",
  },
  {
    key: "subscription_expired",
    category: "automated",
    label: "Subscription expired",
    variables: ["brand", "packageName", "username"],
    en: "{{brand}}: Your {{packageName}} Wi-Fi session ({{username}}) has expired. Visit our portal to buy a new package.",
    fr: "{{brand}} : Votre session Wi-Fi {{packageName}} ({{username}}) a expire. Rendez-vous sur le portail pour recharger.",
  },
  {
    key: "payment_failure",
    category: "automated",
    label: "Payment failure",
    variables: ["brand", "packageName", "reference"],
    en: "{{brand}}: Payment could not be completed for {{packageName}}. Ref: {{reference}}. No access was activated. Please try again.",
    fr: "{{brand}} : Le paiement pour {{packageName}} n'a pas abouti. Ref : {{reference}}. Aucun acces active. Veuillez reessayer.",
  },
  {
    key: "account_suspension",
    category: "automated",
    label: "Account suspension",
    variables: ["brand", "username"],
    en: "{{brand}}: Your hotspot access ({{username}}) has been suspended. Please contact support for assistance.",
    fr: "{{brand}} : Votre acces Wi-Fi ({{username}}) a ete suspendu. Veuillez contacter l'assistance.",
  },
  {
    key: "account_reactivation",
    category: "automated",
    label: "Account reactivation",
    variables: ["brand", "username", "expiresAt"],
    en: "{{brand}}: Your hotspot access ({{username}}) has been reactivated. Valid until {{expiresAt}}.",
    fr: "{{brand}} : Votre acces Wi-Fi ({{username}}) a ete reactive. Valable jusqu'au {{expiresAt}}.",
  },

  // Admin-editable broadcast & manual templates (6)
  {
    key: "admin_payment_confirmation",
    category: "admin",
    label: "Payment confirmation",
    variables: ["brand", "name", "packageName", "reference"],
    en: "{{brand}}: Hello {{name}}, we confirm receipt of your payment for {{packageName}}. Ref: {{reference}}.",
    fr: "{{brand}} : Bonjour {{name}}, nous confirmons la reception de votre paiement pour {{packageName}}. Ref : {{reference}}.",
  },
  {
    key: "admin_subscription_expiry",
    category: "admin",
    label: "Subscription expiry",
    variables: ["brand", "name", "packageName", "expiresAt"],
    en: "{{brand}}: Hello {{name}}, your {{packageName}} package expires on {{expiresAt}}. Renew soon to stay connected.",
    fr: "{{brand}} : Bonjour {{name}}, votre forfait {{packageName}} expire le {{expiresAt}}. Renouvelez vite pour rester connecte.",
  },
  {
    key: "admin_special_announcement",
    category: "admin",
    label: "Special announcements",
    variables: ["brand", "name", "details"],
    en: "{{brand}}: Important update for our customers. {{details}}",
    fr: "{{brand}} : Information importante pour nos clients. {{details}}",
  },
  {
    key: "admin_service_interruption",
    category: "admin",
    label: "Service interruptions",
    variables: ["brand", "details"],
    en: "{{brand}}: We are currently experiencing a temporary service interruption. {{details}} Thank you for your patience.",
    fr: "{{brand}} : Nous rencontrons actuellement une interruption temporaire du service. {{details}} Merci de votre patience.",
  },
  {
    key: "admin_maintenance",
    category: "admin",
    label: "Router or hotspot maintenance",
    variables: ["brand", "date", "details"],
    en: "{{brand}}: Scheduled hotspot maintenance on {{date}}. {{details}} Service will resume promptly.",
    fr: "{{brand}} : Maintenance programmee du hotspot le {{date}}. {{details}} Le service reprendra rapidement.",
  },
  {
    key: "admin_promotion",
    category: "admin",
    label: "Promotional messages",
    variables: ["brand", "details"],
    en: "{{brand}}: Special offer! {{details}} Visit our hotspot portal to connect today.",
    fr: "{{brand}} : Offre speciale ! {{details}} Visitez notre portail Wi-Fi pour vous connecter des aujourd'hui.",
  },
];

export function getDefaultSmsTemplates() {
  return DEFAULT_SMS_TEMPLATES.map((template) => ({
    ...template,
    variables: [...template.variables],
  }));
}

export function mergeSmsTemplates(storedTemplates) {
  const byKey = new Map();
  for (const template of DEFAULT_SMS_TEMPLATES) {
    byKey.set(template.key, { ...template, variables: [...template.variables] });
  }
  if (Array.isArray(storedTemplates)) {
    for (const entry of storedTemplates) {
      if (!entry || typeof entry !== "object" || typeof entry.key !== "string") continue;
      const base = byKey.get(entry.key);
      if (!base) continue;
      const en = typeof entry.en === "string" && entry.en.trim() ? entry.en.trim().slice(0, 1000) : base.en;
      const fr = typeof entry.fr === "string" && entry.fr.trim() ? entry.fr.trim().slice(0, 1000) : base.fr;
      const label = typeof entry.label === "string" && entry.label.trim() ? entry.label.trim().slice(0, 120) : base.label;
      byKey.set(entry.key, { ...base, label, en, fr });
    }
  }
  return Array.from(byKey.values());
}

export function getSmsTemplateByKey(storedTemplates, key) {
  const merged = mergeSmsTemplates(storedTemplates);
  return merged.find((template) => template.key === key) || null;
}

export function renderSmsTemplate(templateText, variables = {}) {
  if (typeof templateText !== "string") return "";
  return templateText
    .replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, key) => {
      const value = variables[key];
      if (value === null || value === undefined) return "";
      return String(value).trim();
    })
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function formatSmsDateTime(value, language = "en") {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const locale = normalizeLanguage(language) === "fr" ? "fr-FR" : "en-GB";
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "short",
    timeStyle: "short",
    timeZone: "Africa/Accra",
  }).format(date);
}

export function formatSmsAmount(amountPesewas, language = "en") {
  const amount = Number(amountPesewas) / 100;
  if (!Number.isFinite(amount)) return "GHS 0.00";
  const locale = normalizeLanguage(language) === "fr" ? "fr-FR" : "en-GH";
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: "GHS",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `GHS ${amount.toFixed(2)}`;
  }
}

export function buildPurchaseSmsMessage({
  templates,
  language,
  brand = "XLINK HOTSPOT",
  packageName,
  username,
  password,
  reference,
  amountPesewas,
}) {
  const lang = normalizeLanguage(language);
  const template = getSmsTemplateByKey(templates, "login_credentials");
  const text = template ? template[lang] : DEFAULT_SMS_TEMPLATES.find((t) => t.key === "login_credentials")[lang];
  return renderSmsTemplate(text, {
    brand,
    packageName,
    username,
    password,
    reference,
    amount: amountPesewas ? formatSmsAmount(amountPesewas, lang) : "",
  });
}

export function buildAutomatedSms({
  templates,
  key,
  language,
  variables = {},
}) {
  const lang = normalizeLanguage(language);
  const template = getSmsTemplateByKey(templates, key);
  if (!template) return "";
  return renderSmsTemplate(template[lang], {
    brand: "XLINK HOTSPOT",
    ...variables,
  });
}
