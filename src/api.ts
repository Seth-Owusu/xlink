import { getPublicApiUrl } from "./config";
import type { HotspotPackage, PortalLayout, PublicSiteSettings } from "./types";

export class ApiError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

async function fetchJson(path: string): Promise<unknown> {
  const response = await fetch(getPublicApiUrl(path), {
    headers: { Accept: "application/json" },
  });

  if (!response.ok) {
    let message = `Request failed (${response.status}) for ${path}`;
    let code: string | undefined;
    try {
      const errorPayload: unknown = await response.json();
      if (isRecord(errorPayload) && isRecord(errorPayload.error)) {
        if (typeof errorPayload.error.message === "string") {
          message = errorPayload.error.message;
        }
        if (typeof errorPayload.error.code === "string") {
          code = errorPayload.error.code;
        }
      }
    } catch {
      // Keep default HTTP status message.
    }
    throw new ApiError(message, response.status, code);
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    throw new ApiError(`Expected JSON from ${path}`, response.status);
  }

  return response.json();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isHttpOrEmpty(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (!value) return true;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function parsePackage(value: unknown): HotspotPackage | null {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.name !== "string" ||
    (value.description !== undefined && typeof value.description !== "string") ||
    typeof value.pricePesewas !== "number" ||
    !Number.isSafeInteger(value.pricePesewas) ||
    value.pricePesewas < 0 ||
    value.currency !== "GHS" ||
    typeof value.validityHours !== "number" ||
    !Number.isFinite(value.validityHours) ||
    value.validityHours <= 0 ||
    (value.benefits !== undefined &&
      (!Array.isArray(value.benefits) ||
        !value.benefits.every((benefit) => typeof benefit === "string")))
  ) {
    return null;
  }

  return {
    id: value.id,
    name: value.name,
    description: value.description as string | undefined,
    pricePesewas: value.pricePesewas,
    currency: value.currency,
    validityHours: value.validityHours,
    benefits: value.benefits as string[] | undefined,
  };
}

export function parsePublicSiteSettings(value: unknown): PublicSiteSettings {
  if (!isRecord(value)) {
    throw new Error("Invalid public site settings response");
  }

  const images = isRecord(value.images) ? value.images : undefined;
  const layout = isRecord(value.layout) ? value.layout : undefined;
  const support = isRecord(value.support) ? value.support : undefined;
  const paymentMethods = value.paymentMethods;
  const advertisements = value.advertisements;
  const advertScrollDurationSeconds = value.advertScrollDurationSeconds;
  const sectionOrders = [
    "hero-advertisements-packages",
    "hero-packages-advertisements",
    "advertisements-hero-packages",
    "advertisements-packages-hero",
    "packages-hero-advertisements",
    "packages-advertisements-hero",
  ];

  if (
    !isOptionalString(value.portalName) ||
    !isOptionalString(value.heroTitle) ||
    !isOptionalString(value.portalMessage) ||
    !isHttpOrEmpty(value.logoUrl ?? "") ||
    (value.packageDisplayEnabled !== undefined && typeof value.packageDisplayEnabled !== "boolean") ||
    (value.layout !== undefined &&
      (!layout ||
        !sectionOrders.includes(String(layout.sectionOrder)) ||
        !["left", "center"].includes(String(layout.heroAlignment)) ||
        !["compact", "standard", "tall"].includes(String(layout.heroHeight)) ||
        !["left", "center", "right"].includes(String(layout.advertPosition)) ||
        !["small", "medium", "large"].includes(String(layout.advertSize)) ||
        typeof layout.packageColumns !== "number" ||
        ![1, 2, 3, 4].includes(layout.packageColumns) ||
        !["original", "ocean", "forest", "sunset"].includes(String(layout.theme)) ||
        !["system", "modern", "classic"].includes(String(layout.typography)) ||
        Object.keys(layout).length !== 8 ||
        Object.keys(layout).some((key) => ![
          "sectionOrder", "heroAlignment", "heroHeight", "advertPosition",
          "advertSize", "packageColumns", "theme", "typography",
        ].includes(key)))) ||
    (advertScrollDurationSeconds !== undefined &&
      (typeof advertScrollDurationSeconds !== "number" ||
        !Number.isInteger(advertScrollDurationSeconds) ||
        advertScrollDurationSeconds < 3 ||
        advertScrollDurationSeconds > 60)) ||
    (images &&
      (!isOptionalString(images.heroUrl) ||
        !isOptionalString(images.packagesUrl) ||
        !isHttpOrEmpty(images.heroUrl ?? "") ||
        !isHttpOrEmpty(images.packagesUrl ?? ""))) ||
    (support &&
      (!isOptionalString(support.phone) ||
        !isOptionalString(support.hours))) ||
    (paymentMethods !== undefined &&
      (!Array.isArray(paymentMethods) ||
        !paymentMethods.every((method) => typeof method === "string"))) ||
    (advertisements !== undefined &&
      (!Array.isArray(advertisements) ||
        advertisements.length > 50 ||
        !advertisements.every((advert) =>
          isRecord(advert) &&
          typeof advert.id === "string" &&
          typeof advert.title === "string" &&
          typeof advert.description === "string" &&
          isHttpOrEmpty(advert.imageUrl) &&
          isHttpOrEmpty(advert.linkUrl),
        ))) ||
    (value.defaultLanguage !== undefined &&
      value.defaultLanguage !== "en" &&
      value.defaultLanguage !== "fr") ||
    (value.supportedLanguages !== undefined &&
      (!Array.isArray(value.supportedLanguages) ||
        !value.supportedLanguages.every((lang) => lang === "en" || lang === "fr")))
  ) {
    throw new Error("Invalid public site settings response");
  }

  return {
    portalName: value.portalName as string | undefined,
    heroTitle: value.heroTitle as string | undefined,
    portalMessage: value.portalMessage as string | undefined,
    logoUrl: value.logoUrl as string | undefined,
    packageDisplayEnabled: value.packageDisplayEnabled as boolean | undefined,
    layout: layout
      ? {
        sectionOrder: layout.sectionOrder as PortalLayout["sectionOrder"],
        heroAlignment: layout.heroAlignment as PortalLayout["heroAlignment"],
        heroHeight: layout.heroHeight as PortalLayout["heroHeight"],
        advertPosition: layout.advertPosition as PortalLayout["advertPosition"],
        advertSize: layout.advertSize as PortalLayout["advertSize"],
        packageColumns: layout.packageColumns as PortalLayout["packageColumns"],
        theme: layout.theme as PortalLayout["theme"],
        typography: layout.typography as PortalLayout["typography"],
        }
      : undefined,
    advertScrollDurationSeconds: advertScrollDurationSeconds as number | undefined,
    advertisements: advertisements as PublicSiteSettings["advertisements"],
    images: images
      ? {
          heroUrl: images.heroUrl as string | undefined,
          packagesUrl: images.packagesUrl as string | undefined,
        }
      : undefined,
    paymentMethods: paymentMethods as string[] | undefined,
    support: support
      ? {
          phone: support.phone as string | undefined,
          hours: support.hours as string | undefined,
        }
      : undefined,
    defaultLanguage: (value.defaultLanguage as "en" | "fr" | undefined) ?? "en",
    supportedLanguages: (value.supportedLanguages as Array<"en" | "fr"> | undefined) ?? ["en", "fr"],
  };
}

export async function fetchPackages(): Promise<HotspotPackage[]> {
  const payload = await fetchJson("/api/packages");
  if (!Array.isArray(payload)) {
    throw new Error("Invalid packages response");
  }

  const packages = payload.map(parsePackage);
  if (packages.some((item) => item === null)) {
    throw new Error("The packages response contains invalid entries");
  }

  return packages.filter((item): item is HotspotPackage => item !== null);
}

export async function fetchSiteSettings(): Promise<PublicSiteSettings> {
  return parsePublicSiteSettings(await fetchJson("/api/public/site-settings"));
}

export async function sendCustomerMessage(input: {
  name: string;
  phone: string;
  message: string;
}): Promise<{ id: string; message: string }> {
  const response = await fetch(getPublicApiUrl("/api/customer-messages"), {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(input),
  });
  const body = await response.text();
  let payload: unknown;
  if (body) {
    try {
      payload = JSON.parse(body);
    } catch {
      throw new Error("The support form returned an invalid response.");
    }
  }
  if (!response.ok) {
    const message =
      isRecord(payload) &&
      isRecord(payload.error) &&
      typeof payload.error.message === "string"
        ? payload.error.message
        : "Unable to send your message.";
    throw new Error(message);
  }
  if (
    !isRecord(payload) ||
    typeof payload.id !== "string" ||
    typeof payload.message !== "string"
  ) {
    throw new Error("The support form returned an invalid response.");
  }
  return { id: payload.id, message: payload.message };
}

export async function initializePaystackCheckout(input: {
  packageId: string;
  phone: string;
  recipientPhone?: string;
  buyingForSomeoneElse: boolean;
  email?: string;
  autoConnectToken?: string;
  language?: "en" | "fr";
}): Promise<{ authorizationUrl: string; reference: string }> {
  const response = await fetch(getPublicApiUrl("/api/payments/initialize"), {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(input),
  });
  const body = await response.text();
  let payload: unknown;
  if (body) {
    try {
      payload = JSON.parse(body);
    } catch {
      throw new Error("The checkout service returned an invalid response.");
    }
  }
  if (!response.ok) {
    const message =
      isRecord(payload) &&
      isRecord(payload.error) &&
      typeof payload.error.message === "string"
        ? payload.error.message
        : "Online checkout is unavailable.";
    throw new Error(message);
  }
  if (
    !isRecord(payload) ||
    typeof payload.authorizationUrl !== "string" ||
    typeof payload.reference !== "string"
  ) {
    throw new Error("The checkout service returned an invalid response.");
  }
  const authorizationUrl = new URL(payload.authorizationUrl);
  if (
    authorizationUrl.protocol !== "https:" ||
    authorizationUrl.hostname !== "checkout.paystack.com"
  ) {
    throw new Error("The checkout service returned an unsafe payment URL.");
  }
  return {
    authorizationUrl: authorizationUrl.toString(),
    reference: payload.reference,
  };
}

export interface PaymentStatus {
  reference: string;
  status: "pending" | "success" | "failed" | "cancelled";
  activationStatus: "pending" | "active" | "failed";
  smsStatus: "pending" | "sent" | "failed" | "not_configured";
  packageName: string;
}

export async function fetchPaymentStatus(reference: string): Promise<PaymentStatus> {
  const response = await fetchJson(`/api/payments/status/${encodeURIComponent(reference)}`);
  if (
    !isRecord(response) ||
    typeof response.reference !== "string" ||
    !["pending", "success", "failed", "cancelled"].includes(String(response.status)) ||
    !["pending", "active", "failed"].includes(String(response.activationStatus)) ||
    !["pending", "sent", "failed", "not_configured"].includes(String(response.smsStatus)) ||
    typeof response.packageName !== "string"
  ) {
    throw new Error("The payment status response is invalid.");
  }
  return {
    reference: response.reference,
    status: response.status as PaymentStatus["status"],
    activationStatus: response.activationStatus as PaymentStatus["activationStatus"],
    smsStatus: response.smsStatus as PaymentStatus["smsStatus"],
    packageName: response.packageName,
  };
}

export async function exchangeAutoConnectToken(
  reference: string,
  token: string,
  chapId: string,
  chapChallenge: string,
): Promise<{ username: string; chapResponse: string }> {
  const response = await fetch(
    getPublicApiUrl(`/api/payments/auto-connect/${encodeURIComponent(reference)}`),
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ token, chapId, chapChallenge }),
    },
  );
  const body = await response.text();
  let payload: unknown;
  if (body) {
    try {
      payload = JSON.parse(body);
    } catch {
      throw new Error("The hotspot sign-in service returned an invalid response.");
    }
  }
  if (!response.ok) {
    const message =
      isRecord(payload) &&
      isRecord(payload.error) &&
      typeof payload.error.message === "string"
        ? payload.error.message
        : "Automatic hotspot sign-in is unavailable.";
    throw new Error(message);
  }
  if (
    !isRecord(payload) ||
    typeof payload.username !== "string" ||
    !/^[A-Z0-9]{8}$/.test(payload.username) ||
    typeof payload.chapResponse !== "string" ||
    !/^[a-f0-9]{32}$/i.test(payload.chapResponse)
  ) {
    throw new Error("The hotspot sign-in response is invalid.");
  }
  return {
    username: payload.username,
    chapResponse: payload.chapResponse,
  };
}
