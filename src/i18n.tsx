import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { FranceFlag, UkFlag } from "./components/LanguageFlags";

export type SupportedLanguage = "en" | "fr";

const STORAGE_KEY = "xlink-language";

const EN_MESSAGES = {
  // Header & Nav
  "nav.home": "Home",
  "nav.packages": "Packages",
  "nav.login": "Login",
  "nav.support": "Support",
  "nav.admin": "Admin",
  "nav.menuOpen": "Open menu",
  "nav.menuClose": "Close menu",
  "nav.language": "Language",
  "nav.switchToEn": "English",
  "nav.switchToFr": "Francais",

  // Hero & Home
  "hero.eyebrow": "Prepaid hotspot internet",
  "hero.defaultTitle": "Stay Connected for Less.",
  "hero.defaultSubtitle": "Fast, affordable internet for your devices.",
  "hero.browsePackages": "Browse packages",
  "hero.enterVoucher": "Enter voucher",
  "hero.previewLabel": "Preview mode",
  "hero.previewMessage": "Local preview is active. Payments are simulated and no real Mobile Money charge is made.",
  "hero.imageAlt": "People connected on mobile devices",

  // Advertisements
  "adverts.eyebrow": "Announcements",
  "adverts.title": "Offers & updates",
  "adverts.prev": "Previous announcement",
  "adverts.next": "Next announcement",
  "adverts.pause": "Pause rotation",
  "adverts.play": "Resume rotation",
  "adverts.openLink": "Learn more",

  // Packages
  "packages.eyebrow": "Wi-Fi Packages",
  "packages.title": "Choose your package",
  "packages.subtitle": "Simple prepaid internet access. No email required.",
  "packages.loading": "Loading packages...",
  "packages.loadError": "Packages could not be loaded right now. Please try again shortly.",
  "packages.retry": "Retry",
  "packages.disabled": "Package purchases are temporarily paused. Please check back soon.",
  "packages.empty": "No packages are currently available.",
  "packages.validityLabel": "Validity",
  "packages.buy": "Buy package",
  "packages.buyNow": "Buy now",
  "packages.bestValue": "Popular",
  "packages.desc.24h": "24-hour Wi-Fi access.",
  "packages.desc.3d": "Wi-Fi access for three days.",
  "packages.desc.7d": "Wi-Fi access for seven days.",
  "packages.desc.1h": "1-hour Wi-Fi access.",
  "packages.desc.12h": "12-hour Wi-Fi access.",
  "packages.desc.30d": "30-day Wi-Fi access.",
  "packages.hours": "hour",
  "packages.hoursPlural": "hours",
  "packages.days": "day",
  "packages.daysPlural": "days",
  "packages.minutes": "minutes",

  // How it works
  "how.eyebrow": "How it works",
  "how.title": "Online in three steps",
  "how.step1.title": "Select a package",
  "how.step1.desc": "Pick the duration that fits your day, week, or study session.",
  "how.step2.title": "Pay with Mobile Money",
  "how.step2.desc": "Enter your Ghanaian phone number to pay securely. No email address is needed.",
  "how.step3.title": "Connect instantly",
  "how.step3.desc": "Receive your login credentials by SMS or copy them directly on screen.",

  // Payment panel
  "payment.eyebrow": "Fast mobile payment",
  "payment.title": "Pay with Mobile Money",
  "payment.desc": "Secure checkout powered by Paystack for MTN MoMo, Telecel Cash, and AT Money. No account registration or email required.",
  "payment.methodLabel": "Supported methods",
  "payment.noEmail": "No email address required",

  // Footer
  "footer.tagline": "Prepaid hotspot Wi-Fi across your coverage zone.",
  "footer.portal": "Portal",
  "footer.support": "Support",
  "footer.hours": "Hours",
  "footer.rights": "All rights reserved.",

  // Purchase modal
  "purchase.eyebrow": "Complete purchase",
  "purchase.localMode": "Local simulation mode — no real payment will be charged.",
  "purchase.paystackNotice": "You will be redirected to Paystack to complete payment securely. Your selected language will be remembered when you return.",
  "purchase.phoneLabel": "Your Mobile Money number",
  "purchase.phonePlaceholder": "e.g. 024 123 4567",
  "purchase.phoneHelp": "Used for payment and SMS delivery of your Wi-Fi credentials. No email required.",
  "purchase.giftToggle": "Buy for someone else",
  "purchase.recipientLabel": "Recipient phone number",
  "purchase.recipientPlaceholder": "e.g. 055 123 4567",
  "purchase.recipientHelp": "The Wi-Fi access details will be sent to this number.",
  "purchase.promoLabel": "Promo code (optional)",
  "purchase.promoPlaceholder": "Enter code",
  "purchase.totalLabel": "Total",
  "purchase.submit": "Continue to payment",
  "purchase.submitLocal": "Complete simulated purchase",
  "purchase.processing": "Processing...",
  "purchase.cancel": "Cancel",
  "purchase.close": "Close",
  "purchase.invalidPhone": "Enter a valid Ghanaian phone number (e.g. 0241234567 or +233241234567).",
  "purchase.invalidRecipient": "Enter a valid Ghanaian recipient phone number.",
  "purchase.genericError": "Could not start your purchase. Please try again.",

  // Purchase success / credentials
  "receipt.eyebrow": "Access ready",
  "receipt.title": "Payment confirmed",
  "receipt.subtitle": "Save your login credentials below or connect automatically.",
  "receipt.reference": "Reference",
  "receipt.package": "Package",
  "receipt.amount": "Amount paid",
  "receipt.expires": "Valid until",
  "receipt.username": "Username",
  "receipt.password": "Password",
  "receipt.copy": "Copy",
  "receipt.copied": "Copied",
  "receipt.copyLogin": "Copy login details",
  "receipt.copyError": "Copy failed. Please select and copy manually.",
  "receipt.done": "Done",
  "receipt.goToLogin": "Go to login",

  // Login / Voucher Page
  "login.eyebrow": "Customer access",
  "login.title": "Sign in to connect",
  "login.subtitle": "Enter the username and password from your ticket or SMS.",
  "login.tabVoucher": "Sign in",
  "login.tabCredentials": "Check access",
  "login.usernameLabel": "Username",
  "login.usernamePlaceholder": "e.g. XL-AB12-CD34",
  "login.passwordLabel": "Password",
  "login.passwordPlaceholder": "Enter password",
  "login.submit": "Activate & check access",
  "login.checking": "Checking...",
  "login.invalidInput": "Enter both your 8-character username and password.",
  "login.errorFallback": "No active access was found for those details.",
  "login.activeTitle": "Active access found",
  "login.statusActive": "Active",
  "login.activatedAt": "Activated",
  "login.expiresAt": "Expires",
  "login.needPackage": "Need a package?",
  "login.buyLink": "Browse available packages",
  "login.localNotice": "Local simulation: checks and redeems vouchers generated in this preview session.",

  // Support / Info Page
  "support.eyebrow": "Customer support",
  "support.title": "We are here to help",
  "support.subtitle": "Having trouble connecting or received an error after paying? Reach our team directly — no email required.",
  "support.phoneLabel": "Support phone",
  "support.hoursLabel": "Support hours",
  "support.formTitle": "Send a message",
  "support.nameLabel": "Your name",
  "support.namePlaceholder": "e.g. Kwame Mensah",
  "support.phoneInputLabel": "Phone number",
  "support.phoneInputPlaceholder": "e.g. 024 123 4567",
  "support.messageLabel": "How can we help?",
  "support.messagePlaceholder": "Describe the issue (include your payment reference if applicable).",
  "support.send": "Send message",
  "support.sending": "Sending...",
  "support.sent": "Your message has been sent to our support team.",
  "support.validationError": "Enter your name (at least 2 characters), a valid phone number, and a message (at least 5 characters).",
  "support.sendError": "Unable to send your message right now. Please try again.",
  "support.faqTitle": "Common questions",
  "support.faq1.q": "I paid but did not receive an SMS",
  "support.faq1.a": "Check the payment return page using your reference, or send us a message with your phone number and reference so our team can resend your credentials.",
  "support.faq2.q": "Do I need an email address to buy Wi-Fi?",
  "support.faq2.a": "No. Only your Ghanaian mobile phone number is needed for payment and SMS delivery.",
  "support.faq3.q": "Can I buy a package for someone else?",
  "support.faq3.a": "Yes. Select 'Buy for someone else' during checkout and enter the recipient's phone number.",

  // Payment Return Page
  "return.eyebrow": "Payment status",
  "return.loadingTitle": "Confirming your payment...",
  "return.loadingBody": "Please wait while we verify your transaction with Paystack.",
  "return.missingRefTitle": "Payment reference missing",
  "return.missingRefBody": "No transaction reference was found in the return link. If you paid, check your SMS or contact support.",
  "return.invalidRefTitle": "Invalid payment reference",
  "return.invalidRefBody": "The payment reference in this link is not valid.",
  "return.errorTitle": "Unable to check payment",
  "return.errorBody": "We could not load your payment status right now. Please retry shortly.",
  "return.pendingTitle": "Payment confirmation pending",
  "return.pendingBody": "We are still waiting for confirmation from the payment provider. This page updates automatically.",
  "return.successTitle": "Payment confirmed",
  "return.successActiveBody": "Your Wi-Fi package is active and ready to use.",
  "return.successPendingBody": "Payment succeeded. Your Wi-Fi access is currently being activated.",
  "return.successFailedBody": "Payment succeeded, but automatic router activation needs a moment. Contact support with your reference if access is not ready shortly.",
  "return.failedTitle": "Payment not completed",
  "return.failedBody": "Your payment did not go through and no access was activated.",
  "return.cancelledTitle": "Payment cancelled",
  "return.cancelledBody": "You cancelled the checkout. No charge was made.",
  "return.smsSent": "Your Wi-Fi credentials have been accepted for SMS delivery.",
  "return.smsPending": "SMS delivery is queued.",
  "return.smsFailed": "We could not deliver your SMS automatically. Please contact support with your reference.",
  "return.smsNotConfigured": "SMS delivery is not configured on this server. Save your reference and contact support if needed.",
  "return.autoConnectSuccess": "Your device has been signed into the hotspot automatically.",
  "return.autoConnectPending": "Attempting automatic hotspot sign-in...",
  "return.autoConnectUnavailable": "Automatic sign-in was unavailable. Use the login credentials sent to your phone.",
  "return.backHome": "Back to portal",
  "return.checkAgain": "Check status again",
  "return.contactSupport": "Contact support",
};

export type TranslationKey = keyof typeof EN_MESSAGES;

const FR_MESSAGES: Record<TranslationKey, string> = {
  // Header & Nav
  "nav.home": "Accueil",
  "nav.packages": "Forfaits",
  "nav.login": "Connexion",
  "nav.support": "Assistance",
  "nav.admin": "Admin",
  "nav.menuOpen": "Ouvrir le menu",
  "nav.menuClose": "Fermer le menu",
  "nav.language": "Langue",
  "nav.switchToEn": "English",
  "nav.switchToFr": "Francais",

  // Hero & Home
  "hero.eyebrow": "Internet hotspot prepaye",
  "hero.defaultTitle": "Restez connecte a moindre cout.",
  "hero.defaultSubtitle": "Un acces internet rapide et abordable pour tous vos appareils.",
  "hero.browsePackages": "Voir les forfaits",
  "hero.enterVoucher": "Utiliser un code",
  "hero.previewLabel": "Mode apercu",
  "hero.previewMessage": "L'apercu local est actif. Les paiements sont simules et aucun montant reel n'est debite.",
  "hero.imageAlt": "Personnes connectees sur leurs appareils mobiles",

  // Advertisements
  "adverts.eyebrow": "Annonces",
  "adverts.title": "Offres et actualites",
  "adverts.prev": "Annonce precedente",
  "adverts.next": "Annonce suivante",
  "adverts.pause": "Mettre en pause",
  "adverts.play": "Reprendre le defilement",
  "adverts.openLink": "En savoir plus",

  // Packages
  "packages.eyebrow": "Forfaits Wi-Fi",
  "packages.title": "Choisissez votre forfait",
  "packages.subtitle": "Acces internet prepaye simple. Aucune adresse e-mail requise.",
  "packages.loading": "Chargement des forfaits...",
  "packages.loadError": "Impossible de charger les forfaits pour le moment. Veuillez reessayer bientot.",
  "packages.retry": "Reessayer",
  "packages.disabled": "L'achat de forfaits est temporairement suspendu. Merci de revenir plus tard.",
  "packages.empty": "Aucun forfait n'est disponible actuellement.",
  "packages.validityLabel": "Validite",
  "packages.buy": "Acheter le forfait",
  "packages.buyNow": "Acheter",
  "packages.bestValue": "Populaire",
  "packages.desc.24h": "Acces Wi-Fi pendant 24 heures.",
  "packages.desc.3d": "Acces Wi-Fi pendant trois jours.",
  "packages.desc.7d": "Acces Wi-Fi pendant sept jours.",
  "packages.desc.1h": "Acces Wi-Fi pendant 1 heure.",
  "packages.desc.12h": "Acces Wi-Fi pendant 12 heures.",
  "packages.desc.30d": "Acces Wi-Fi pendant 30 jours.",
  "packages.hours": "heure",
  "packages.hoursPlural": "heures",
  "packages.days": "jour",
  "packages.daysPlural": "jours",
  "packages.minutes": "minutes",

  // How it works
  "how.eyebrow": "Comment ca marche",
  "how.title": "Connecte en trois etapes",
  "how.step1.title": "Choisissez un forfait",
  "how.step1.desc": "Selectionnez la duree adaptee a votre journee, semaine ou session d'etude.",
  "how.step2.title": "Payez par Mobile Money",
  "how.step2.desc": "Entrez votre numero ghaneen pour payer en toute securite. Aucun e-mail requis.",
  "how.step3.title": "Connectez-vous aussitot",
  "how.step3.desc": "Recevez vos identifiants par SMS ou copiez-les directement a l'ecran.",

  // Payment panel
  "payment.eyebrow": "Paiement mobile rapide",
  "payment.title": "Payez par Mobile Money",
  "payment.desc": "Paiement securise via Paystack pour MTN MoMo, Telecel Cash et AT Money. Aucune inscription ni adresse e-mail requise.",
  "payment.methodLabel": "Moyens acceptes",
  "payment.noEmail": "Aucune adresse e-mail requise",

  // Footer
  "footer.tagline": "Wi-Fi hotspot prepaye dans toute votre zone de couverture.",
  "footer.portal": "Portail",
  "footer.support": "Assistance",
  "footer.hours": "Horaires",
  "footer.rights": "Tous droits reserves.",

  // Purchase modal
  "purchase.eyebrow": "Finaliser l'achat",
  "purchase.localMode": "Mode simulation local : aucun paiement reel ne sera preleve.",
  "purchase.paystackNotice": "Vous allez etre redirige vers Paystack pour finaliser le paiement en toute securite. Votre langue restera enregistree a votre retour.",
  "purchase.phoneLabel": "Votre numero Mobile Money",
  "purchase.phonePlaceholder": "ex. 024 123 4567",
  "purchase.phoneHelp": "Utilise pour le paiement et l'envoi de vos identifiants Wi-Fi par SMS. Aucun e-mail requis.",
  "purchase.giftToggle": "Acheter pour quelqu'un d'autre",
  "purchase.recipientLabel": "Numero du destinataire",
  "purchase.recipientPlaceholder": "ex. 055 123 4567",
  "purchase.recipientHelp": "Les identifiants Wi-Fi seront envoyes a ce numero.",
  "purchase.promoLabel": "Code promo (facultatif)",
  "purchase.promoPlaceholder": "Saisir le code",
  "purchase.totalLabel": "Total",
  "purchase.submit": "Continuer vers le paiement",
  "purchase.submitLocal": "Valider l'achat simule",
  "purchase.processing": "Traitement en cours...",
  "purchase.cancel": "Annuler",
  "purchase.close": "Fermer",
  "purchase.invalidPhone": "Entrez un numero ghaneen valide (ex. 0241234567 ou +233241234567).",
  "purchase.invalidRecipient": "Entrez un numero ghaneen valide pour le destinataire.",
  "purchase.genericError": "Impossible de demarrer votre achat. Veuillez reessayer.",

  // Purchase success / credentials
  "receipt.eyebrow": "Acces pret",
  "receipt.title": "Paiement confirme",
  "receipt.subtitle": "Conservez vos identifiants ci-dessous ou connectez-vous automatiquement.",
  "receipt.reference": "Reference",
  "receipt.package": "Forfait",
  "receipt.amount": "Montant paye",
  "receipt.expires": "Valable jusqu'au",
  "receipt.username": "Identifiant",
  "receipt.password": "Mot de passe",
  "receipt.copy": "Copier",
  "receipt.copied": "Copie",
  "receipt.copyLogin": "Copier les identifiants",
  "receipt.copyError": "Echec de la copie. Veuillez selectionner et copier manuellement.",
  "receipt.done": "Termine",
  "receipt.goToLogin": "Aller a la connexion",

  // Login / Voucher Page
  "login.eyebrow": "Acces client",
  "login.title": "Connectez-vous pour acceder au Wi-Fi",
  "login.subtitle": "Saisissez l'identifiant et le mot de passe figurant sur votre ticket ou SMS.",
  "login.tabVoucher": "Connexion",
  "login.tabCredentials": "Verifier mon acces",
  "login.usernameLabel": "Identifiant",
  "login.usernamePlaceholder": "ex. XL-AB12-CD34",
  "login.passwordLabel": "Mot de passe",
  "login.passwordPlaceholder": "Entrez votre mot de passe",
  "login.submit": "Activer et verifier l'acces",
  "login.checking": "Verification...",
  "login.invalidInput": "Saisissez votre identifiant a 8 caracteres ainsi que votre mot de passe.",
  "login.errorFallback": "Aucun acces actif n'a ete trouve pour ces identifiants.",
  "login.activeTitle": "Acces actif trouve",
  "login.statusActive": "Actif",
  "login.activatedAt": "Active le",
  "login.expiresAt": "Expire le",
  "login.needPackage": "Besoin d'un forfait ?",
  "login.buyLink": "Voir les forfaits disponibles",
  "login.localNotice": "Simulation locale : verifie et active les codes crees dans cette session.",

  // Support / Info Page
  "support.eyebrow": "Assistance client",
  "support.title": "Nous sommes la pour vous aider",
  "support.subtitle": "Un probleme de connexion ou une erreur apres le paiement ? Contactez notre equipe directement, sans e-mail.",
  "support.phoneLabel": "Telephone d'assistance",
  "support.hoursLabel": "Horaires d'ouverture",
  "support.formTitle": "Envoyer un message",
  "support.nameLabel": "Votre nom",
  "support.namePlaceholder": "ex. Kwame Mensah",
  "support.phoneInputLabel": "Numero de telephone",
  "support.phoneInputPlaceholder": "ex. 024 123 4567",
  "support.messageLabel": "Comment pouvons-nous vous aider ?",
  "support.messagePlaceholder": "Decrivez votre probleme (indiquez votre reference de paiement si possible).",
  "support.send": "Envoyer le message",
  "support.sending": "Envoi en cours...",
  "support.sent": "Votre message a bien ete transmis a notre equipe d'assistance.",
  "support.validationError": "Indiquez votre nom (au moins 2 caracteres), un numero valide et un message (au moins 5 caracteres).",
  "support.sendError": "Impossible d'envoyer votre message pour le moment. Veuillez reessayer.",
  "support.faqTitle": "Questions frequentes",
  "support.faq1.q": "J'ai paye mais je n'ai pas recu de SMS",
  "support.faq1.a": "Consultez la page de retour de paiement avec votre reference, ou envoyez-nous un message avec votre numero et votre reference pour recevoir vos identifiants.",
  "support.faq2.q": "Faut-il une adresse e-mail pour acheter du Wi-Fi ?",
  "support.faq2.a": "Non. Seul votre numero de mobile ghaneen est requis pour le paiement et la reception par SMS.",
  "support.faq3.q": "Puis-je acheter un forfait pour un proche ?",
  "support.faq3.a": "Oui. Cochez 'Acheter pour quelqu'un d'autre' lors du paiement et saisissez son numero.",

  // Payment Return Page
  "return.eyebrow": "Statut du paiement",
  "return.loadingTitle": "Verification de votre paiement...",
  "return.loadingBody": "Veuillez patienter pendant la confirmation de votre transaction aupres de Paystack.",
  "return.missingRefTitle": "Reference de paiement manquante",
  "return.missingRefBody": "Aucune reference de transaction n'a ete trouvee dans le lien. Si vous avez paye, verifiez vos SMS ou contactez l'assistance.",
  "return.invalidRefTitle": "Reference de paiement invalide",
  "return.invalidRefBody": "La reference de paiement contenue dans ce lien n'est pas valide.",
  "return.errorTitle": "Impossible de verifier le paiement",
  "return.errorBody": "Nous ne pouvons pas charger le statut du paiement pour le moment. Reessayez dans quelques instants.",
  "return.pendingTitle": "Confirmation en attente",
  "return.pendingBody": "Nous attendons encore la confirmation du fournisseur de paiement. Cette page s'actualise automatiquement.",
  "return.successTitle": "Paiement confirme",
  "return.successActiveBody": "Votre forfait Wi-Fi est actif et pret a l'emploi.",
  "return.successPendingBody": "Paiement reussi. Votre acces Wi-Fi est en cours d'activation.",
  "return.successFailedBody": "Paiement reussi, mais l'activation automatique sur le routeur demande un instant. Contactez l'assistance avec votre reference si besoin.",
  "return.failedTitle": "Paiement non abouti",
  "return.failedBody": "Votre paiement n'a pas pu etre finalise et aucun acces n'a ete active.",
  "return.cancelledTitle": "Paiement annule",
  "return.cancelledBody": "Vous avez annule le paiement. Aucun montant n'a ete preleve.",
  "return.smsSent": "Vos identifiants Wi-Fi ont ete transmis pour envoi par SMS.",
  "return.smsPending": "L'envoi du SMS est en file d'attente.",
  "return.smsFailed": "L'envoi automatique du SMS a echoue. Contactez l'assistance avec votre reference.",
  "return.smsNotConfigured": "L'envoi SMS n'est pas configure sur ce serveur. Conservez votre reference et contactez l'assistance si besoin.",
  "return.autoConnectSuccess": "Votre appareil a ete connecte automatiquement au hotspot.",
  "return.autoConnectPending": "Connexion automatique au hotspot en cours...",
  "return.autoConnectUnavailable": "Connexion automatique indisponible. Utilisez les identifiants recus par SMS.",
  "return.backHome": "Retour au portail",
  "return.checkAgain": "Verifier a nouveau",
  "return.contactSupport": "Contacter l'assistance",
};

export const PORTAL_DICTIONARIES = { en: EN_MESSAGES, fr: FR_MESSAGES } as const;

const KNOWN_PACKAGE_DESCRIPTIONS: Record<string, TranslationKey> = {
  "1-hour wi-fi access.": "packages.desc.1h",
  "12-hour wi-fi access.": "packages.desc.12h",
  "24-hour wi-fi access.": "packages.desc.24h",
  "wi-fi access for three days.": "packages.desc.3d",
  "wi-fi access for seven days.": "packages.desc.7d",
  "30-day wi-fi access.": "packages.desc.30d",
};

export function translatePackageDescription(description: string | undefined, language: SupportedLanguage): string {
  if (!description) return "";
  const key = KNOWN_PACKAGE_DESCRIPTIONS[description.trim().toLowerCase()];
  if (!key) return description;
  return PORTAL_DICTIONARIES[language][key];
}

export function formatPortalCurrency(amountPesewas: number, language: SupportedLanguage): string {
  const value = amountPesewas / 100;
  const locale = language === "fr" ? "fr-FR" : "en-GH";
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: "GHS",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(value);
  } catch {
    return `GH₵${value.toFixed(2)}`;
  }
}

export function formatPortalDateTime(value: string | Date, language: SupportedLanguage): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const locale = language === "fr" ? "fr-FR" : "en-GB";
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

export function formatPortalNumber(value: number, language: SupportedLanguage): string {
  const locale = language === "fr" ? "fr-FR" : "en-GH";
  return new Intl.NumberFormat(locale).format(value);
}

export function formatPortalValidity(hours: number, language: SupportedLanguage): string {
  const dict = PORTAL_DICTIONARIES[language];
  if (hours < 1) {
    const minutes = Math.max(1, Math.round(hours * 60));
    return `${formatPortalNumber(minutes, language)} ${dict["packages.minutes"]}`;
  }
  if (hours % 24 === 0 && hours >= 24) {
    const days = hours / 24;
    return `${formatPortalNumber(days, language)} ${days === 1 ? dict["packages.days"] : dict["packages.daysPlural"]}`;
  }
  return `${formatPortalNumber(hours, language)} ${hours === 1 ? dict["packages.hours"] : dict["packages.hoursPlural"]}`;
}

function readInitialLanguage(): SupportedLanguage {
  if (typeof window !== "undefined") {
    try {
      const params = new URLSearchParams(window.location.search);
      const fromUrl = params.get("lang")?.trim().toLowerCase();
      if (fromUrl === "en" || fromUrl === "fr") {
        window.localStorage.setItem(STORAGE_KEY, fromUrl);
        return fromUrl;
      }
      const stored = window.localStorage.getItem(STORAGE_KEY)?.trim().toLowerCase();
      if (stored === "en" || stored === "fr") {
        return stored;
      }
    } catch {
      // Ignore storage access failures.
    }
  }
  return "en";
}

interface LanguageContextValue {
  language: SupportedLanguage;
  setLanguage: (lang: SupportedLanguage) => void;
  t: (key: TranslationKey) => string;
  formatCurrency: (amountPesewas: number) => string;
  formatDateTime: (value: string | Date) => string;
  formatNumber: (value: number) => string;
  formatValidity: (hours: number) => string;
  translateDescription: (description?: string) => string;
}

const LanguageContext = createContext<LanguageContextValue | null>(null);

export function LanguageProvider({
  children,
  defaultLanguage,
}: {
  children: ReactNode;
  defaultLanguage?: SupportedLanguage;
}) {
  const [language, setLanguageState] = useState<SupportedLanguage>(readInitialLanguage);

  useEffect(() => {
    if (!defaultLanguage) return;
    try {
      const stored = window.localStorage.getItem(STORAGE_KEY);
      if (stored !== "en" && stored !== "fr") {
        setLanguageState(defaultLanguage);
      }
    } catch {
      setLanguageState(defaultLanguage);
    }
  }, [defaultLanguage]);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.lang = language;
    }
  }, [language]);

  const setLanguage = useCallback((lang: SupportedLanguage) => {
    const next: SupportedLanguage = lang === "fr" ? "fr" : "en";
    setLanguageState(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Ignore storage errors.
    }
  }, []);

  const value = useMemo<LanguageContextValue>(() => {
    const dict = PORTAL_DICTIONARIES[language];
    return {
      language,
      setLanguage,
      t: (key: TranslationKey) => dict[key] ?? EN_MESSAGES[key] ?? key,
      formatCurrency: (amountPesewas: number) => formatPortalCurrency(amountPesewas, language),
      formatDateTime: (dateValue: string | Date) => formatPortalDateTime(dateValue, language),
      formatNumber: (num: number) => formatPortalNumber(num, language),
      formatValidity: (hours: number) => formatPortalValidity(hours, language),
      translateDescription: (description?: string) => translatePackageDescription(description, language),
    };
  }, [language, setLanguage]);

  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
}

export function useLanguage(): LanguageContextValue {
  const context = useContext(LanguageContext);
  if (!context) {
    return {
      language: "en",
      setLanguage: () => {},
      t: (key) => EN_MESSAGES[key] ?? key,
      formatCurrency: (amount) => formatPortalCurrency(amount, "en"),
      formatDateTime: (val) => formatPortalDateTime(val, "en"),
      formatNumber: (num) => formatPortalNumber(num, "en"),
      formatValidity: (hours) => formatPortalValidity(hours, "en"),
      translateDescription: (desc) => translatePackageDescription(desc, "en"),
    };
  }
  return context;
}

export function LanguageSelector({ className = "" }: { className?: string }) {
  const { language, setLanguage, t } = useLanguage();
  return (
    <div
      className={`lang-selector ${className}`.trim()}
      role="group"
      aria-label={t("nav.language")}
    >
      <button
        type="button"
        className={`lang-selector-btn${language === "en" ? " is-active" : ""}`}
        aria-pressed={language === "en"}
        onClick={() => setLanguage("en")}
        lang="en"
      >
        <UkFlag />
        <span>EN</span>
      </button>
      <button
        type="button"
        className={`lang-selector-btn${language === "fr" ? " is-active" : ""}`}
        aria-pressed={language === "fr"}
        onClick={() => setLanguage("fr")}
        lang="fr"
      >
        <FranceFlag />
        <span>FR</span>
      </button>
    </div>
  );
}
