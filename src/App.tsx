import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  Activity,
  ArrowRight,
  BarChart3,
  Bell,
  CalendarDays,
  Check,
  Clock3,
  Copy,
  CreditCard,
  Eye,
  EyeOff,
  FileText,
  Headphones,
  KeyRound,
  LayoutDashboard,
  LogIn,
  Menu,
  MessageSquare,
  Network,
  Package,
  Plus,
  QrCode,
  Router as RouterIcon,
  Settings,
  ShieldCheck,
  Smartphone,
  Ticket,
  Users,
  Wifi,
  X,
} from "lucide-react";
import { Link, Navigate, NavLink, Route, Routes, useLocation, useNavigate, useParams } from "react-router-dom";
import { AdminLiveMonitor } from "./LiveNetworkMonitor";
import { AdminShell as RedesignedAdminShell } from "./admin/AdminShell";
import {
  AdminAuthProvider,
  resolveSafeAdminDestination,
  useAdminAuth,
} from "./admin/AdminAuth";
import { OverviewPage } from "./admin/OverviewPage";
import { RoutersPage } from "./admin/RoutersPage";
import { CustomersPage, PackagesPage, VouchersPage } from "./admin/CommercePages";
import {
  LoginPageEditor,
  NotificationsPage,
  PaymentsPage,
  ReportsPage,
  SettingsPage,
} from "./admin/OperationsPages";
import { SmsPage } from "./admin/SmsPage";
import { SystemHealthPage, SystemHealthRouterDetailPage } from "./admin/SystemHealthPage";
import { CustomerLoginPage } from "./customerPortal/CustomerLoginPage";
import { CustomerPortalPage } from "./customerPortal/CustomerPortalPage";
import {
  extractQrTokenFromScan,
  formatVoucherData,
  formatVoucherDuration,
  loginWithQrToken,
  loginWithVoucherCredentials,
  type VoucherAuthResult,
} from "./voucherApi";
import { QrScanner } from "./voucher/QrScanner";
import { VoucherCard } from "./voucher/VoucherCard";
import {
  exchangeAutoConnectToken,
  fetchPackages,
  fetchSiteSettings,
  fetchPaymentStatus,
  initializePaystackCheckout,
  parsePublicSiteSettings,
  sendCustomerMessage,
} from "./api";
import {
  AdminApiError,
  getAdminGatewayOperationsAudit,
  getAdminSettings,
  updateAdminSettings,
  getAdminCustomerMessages,
  markAdminCustomerMessageRead,
  getAdminRouters,
  getAdminPackages,
  getCurrentAdmin,
  loginAdmin,
} from "./adminApi";
import type {
  AdminGatewayOperationsAudit,
  AdminGatewayJobStatus,
  AdminIdentity,
  AdminPackage,
  AdminRouter,
} from "./adminApi";
import { defaultImages, safeImageUrl } from "./config";
import {
  createLocalPurchase,
  createLocalPromotion,
  createLocalStaff,
  createLocalVouchers,
  disableLocalPromotion,
  disableLocalStaff,
  disableLocalVoucher,
  getLocalWorkspace,
  isLocalSimulationEnabled,
  updateLocalSettings,
} from "./localApi";
import type { LocalPurchaseResult, LocalWorkspace } from "./localApi";
import type { HotspotPackage, PortalLayout, PublicSiteSettings } from "./types";
import type { PaymentStatus } from "./api";
import { LanguageProvider, LanguageSelector, useLanguage } from "./i18n";

const hotspotLoginContextKey = "xlink-hotspot-login-context";
const autoConnectTokenKey = "xlink-hotspot-auto-connect-token";
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const defaultPortalLayout: PortalLayout = {
  sectionOrder: "hero-advertisements-packages",
  heroAlignment: "left",
  heroHeight: "standard",
  advertPosition: "center",
  advertSize: "medium",
  packageColumns: 3,
  theme: "original",
  typography: "system",
};
const portalPreviewStoragePrefix = "xlink-portal-preview:";
type PortalSectionName = "hero" | "advertisements" | "packages";
const portalSectionsByOrder: Record<PortalLayout["sectionOrder"], PortalSectionName[]> = {
  "hero-advertisements-packages": ["hero", "advertisements", "packages"],
  "hero-packages-advertisements": ["hero", "packages", "advertisements"],
  "advertisements-hero-packages": ["advertisements", "hero", "packages"],
  "advertisements-packages-hero": ["advertisements", "packages", "hero"],
  "packages-hero-advertisements": ["packages", "hero", "advertisements"],
  "packages-advertisements-hero": ["packages", "advertisements", "hero"],
};

function readPortalPreviewSettings(): PublicSiteSettings | null {
  const previewId = new URLSearchParams(window.location.search).get("portalPreview");
  if (!previewId || !/^[0-9a-f-]{36}$/i.test(previewId)) return null;

  const storageKey = `${portalPreviewStoragePrefix}${previewId}`;
  try {
    const storedValue = window.localStorage.getItem(storageKey);
    if (!storedValue) return null;
    const storedPreview: unknown = JSON.parse(storedValue);
    if (
      !isRecord(storedPreview) ||
      typeof storedPreview.expiresAt !== "number" ||
      storedPreview.expiresAt <= Date.now()
    ) {
      window.localStorage.removeItem(storageKey);
      return null;
    }
    return parsePublicSiteSettings(storedPreview.settings);
  } catch (cause) {
    console.warn("Unable to load the portal preview draft.", cause);
    return null;
  }
}

type MikroTikLoginContext = {
  linkLoginOnly: string;
  chapId: string;
  chapChallenge: string;
  destination?: string;
};

function isPrivateIpv4(hostname: string): boolean {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) return false;
  const octets = hostname.split(".").map(Number);
  if (octets.some((octet) => octet < 0 || octet > 255)) return false;
  return (
    octets[0] === 10 ||
    octets[0] === 127 ||
    (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
    (octets[0] === 192 && octets[1] === 168) ||
    (octets[0] === 169 && octets[1] === 254)
  );
}

function validateMikroTikLoginContext(value: unknown): MikroTikLoginContext | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.linkLoginOnly !== "string" ||
    typeof record.chapId !== "string" ||
    typeof record.chapChallenge !== "string" ||
    !/^(?:0|[1-9]\d{0,2})$/.test(record.chapId) ||
    Number(record.chapId) > 255 ||
    !/^[a-f0-9]{32}$/i.test(record.chapChallenge)
  ) {
    return null;
  }

  let loginUrl: URL;
  try {
    loginUrl = new URL(record.linkLoginOnly);
  } catch {
    return null;
  }
  if (
    loginUrl.protocol !== "http:" ||
    loginUrl.username ||
    loginUrl.password ||
    !isPrivateIpv4(loginUrl.hostname) ||
    !/^\/login\/?$/.test(loginUrl.pathname)
  ) {
    return null;
  }

  let destination: string | undefined;
  if (record.destination !== undefined && record.destination !== "") {
    if (typeof record.destination !== "string") return null;
    try {
      const destinationUrl = new URL(record.destination);
      if (
        !["http:", "https:"].includes(destinationUrl.protocol) ||
        destinationUrl.username ||
        destinationUrl.password
      ) {
        return null;
      }
      destination = destinationUrl.toString();
    } catch {
      return null;
    }
  }

  return {
    linkLoginOnly: loginUrl.toString(),
    chapId: record.chapId,
    chapChallenge: record.chapChallenge,
    ...(destination ? { destination } : {}),
  };
}

function parseMikroTikLoginContext(search: string): MikroTikLoginContext | null {
  const params = new URLSearchParams(search);
  const linkLoginOnly = params.get("link-login-only");
  const chapId = params.get("chap-id");
  const chapChallenge = params.get("chap-challenge");
  if (!linkLoginOnly || !chapId || !chapChallenge) return null;
  return validateMikroTikLoginContext({
    linkLoginOnly,
    chapId,
    chapChallenge,
    destination: params.get("link-orig") ?? params.get("dst") ?? undefined,
  });
}

function loadMikroTikLoginContext(): MikroTikLoginContext | null {
  try {
    const saved = window.sessionStorage.getItem(hotspotLoginContextKey);
    return saved ? validateMikroTikLoginContext(JSON.parse(saved)) : null;
  } catch {
    return null;
  }
}

function createAutoConnectToken(): string {
  const bytes = window.crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function submitMikroTikLogin(
  context: MikroTikLoginContext,
  credentials: { username: string; chapResponse: string },
): void {
  const form = document.createElement("form");
  form.method = "post";
  form.action = context.linkLoginOnly;
  form.autocomplete = "off";
  for (const [name, value] of [
    ["username", credentials.username],
    ["password", credentials.chapResponse],
    ["popup", "0"],
    ...(context.destination ? [["dst", context.destination]] : []),
  ]) {
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = name;
    input.value = value;
    form.append(input);
  }
  document.body.append(form);
  form.submit();
}

function Brand({
  compact = false,
  name,
  logoUrl,
}: {
  compact?: boolean;
  name?: string;
  logoUrl?: string;
}) {
  return (
    <a
      className={`brand${compact ? " brand--compact" : ""}${name ? " brand--custom" : ""}`}
      href="/"
      aria-label={`${name || "Xlink Hotspot"} home`}
    >
      {logoUrl ? (
        <img className="brand-custom-logo" src={logoUrl} alt="" />
      ) : (
        <svg className="brand-mark" aria-hidden="true" viewBox="0 0 56 48">
          <path d="M3 2h15l35 44H38L3 2Z" />
          <path d="M53 2H38L3 46h15L53 2Z" />
        </svg>
      )}
      {name ? (
        <span className="brand-custom-name">{name}</span>
      ) : (
        <span className="brand-wording">
          <span className="brand-name">link</span>
          <span className="brand-caption">HOTSPOT</span>
        </span>
      )}
    </a>
  );
}

function SiteHeader({ settings = null }: { settings?: PublicSiteSettings | null } = {}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const { pathname } = useLocation();
  const { t } = useLanguage();

  return (
    <header className="site-header">
      <div className="header-inner">
        <Brand
          name={settings?.portalName?.trim() || undefined}
          logoUrl={safeImageUrl(settings?.logoUrl, "")}
        />
        <div className="header-actions-mobile">
          <button
            className="menu-toggle"
            type="button"
            aria-label={menuOpen ? t("nav.menuClose") : t("nav.menuOpen")}
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((open) => !open)}
          >
            {menuOpen ? <X size={21} strokeWidth={1.7} /> : <Menu size={21} strokeWidth={1.7} />}
          </button>
        </div>
        <nav className={`main-nav${menuOpen ? " main-nav--open" : ""}`} aria-label="Main navigation">
          <Link className={`nav-link${pathname === "/" ? " nav-link--active" : ""}`} to="/" onClick={() => setMenuOpen(false)}>
            {t("nav.home")}
          </Link>
          <Link className="nav-link" to="/#packages" onClick={() => setMenuOpen(false)}>
            {t("nav.packages")}
          </Link>
          <Link className={`nav-link${pathname === "/how-it-works" ? " nav-link--active" : ""}`} to="/how-it-works" onClick={() => setMenuOpen(false)}>
            {t("how.eyebrow")}
          </Link>
          <Link className={`nav-link${pathname === "/support" ? " nav-link--active" : ""}`} to="/support" onClick={() => setMenuOpen(false)}>
            {t("nav.support")}
          </Link>
          <div className="nav-lang-row">
            <LanguageSelector />
          </div>
          <Link className="login-link" to="/login" onClick={() => setMenuOpen(false)}>
            <LogIn size={18} strokeWidth={1.8} />
            {t("nav.login")}
          </Link>
        </nav>
      </div>
    </header>
  );
}

async function copyTextToClipboard(value: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch {
      // Fall back for browsers that reject clipboard access outside secure contexts.
    }
  }

  const field = document.createElement("textarea");
  field.value = value;
  field.setAttribute("readonly", "");
  field.style.position = "fixed";
  field.style.left = "-9999px";
  field.style.top = "0";
  document.body.appendChild(field);
  field.focus();
  field.select();
  field.setSelectionRange(0, field.value.length);
  try {
    if (!document.execCommand("copy")) {
      throw new Error("Clipboard copy command was rejected.");
    }
  } finally {
    field.remove();
  }
}

function CopyableCredential({ label, value }: { label: string; value: string }) {
  const { t } = useLanguage();
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function copyCode() {
    setError(null);
    try {
      await copyTextToClipboard(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setError(t("receipt.copyError"));
    }
  }

  return (
    <div className="customer-code-copy">
      <strong>{label}</strong>
      <code>{value}</code>
      <button type="button" className="customer-copy-button" onClick={() => void copyCode()}>
        {copied ? <Check size={15} /> : <Copy size={15} />}
        {copied ? t("receipt.copied") : `${t("receipt.copy")} ${label.toLowerCase()}`}
      </button>
      {error && <span className="customer-code-copy-error" role="alert">{error}</span>}
    </div>
  );
}

function CopyableLogin({ username, password }: { username: string; password: string }) {
  const { t } = useLanguage();
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function copyLogin() {
    setError(null);
    try {
      await copyTextToClipboard(`${t("receipt.username")}: ${username}\n${t("receipt.password")}: ${password}`);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setError(t("receipt.copyError"));
    }
  }

  return (
    <div className="customer-login-copy">
      <button type="button" className="customer-copy-button" onClick={() => void copyLogin()}>
        {copied ? <Check size={15} /> : <Copy size={15} />}
        {copied ? t("receipt.copied") : t("receipt.copyLogin")}
      </button>
      {error && <span className="customer-code-copy-error" role="alert">{error}</span>}
    </div>
  );
}

function Hero({ title, message }: { title?: string; message?: string }) {
  const { t } = useLanguage();
  const displayTitle =
    !title?.trim() || title.trim() === "Stay Connected for Less."
      ? t("hero.defaultTitle")
      : title;
  const displayMessage =
    !message?.trim() || message.trim() === "Fast, affordable internet for your devices."
      ? (message?.trim() ? t("hero.defaultSubtitle") : "")
      : message;
  return (
    <section className="hero" id="home" aria-label="Xlink Hotspot">
      <div className="page-width hero-content">
        <h1>{displayTitle}</h1>
        {displayMessage && <p className="hero-description">{displayMessage}</p>}
      </div>
    </section>
  );
}

function AdvertisementsSection({
  advertisements,
  rotationSeconds,
}: {
  advertisements: NonNullable<PublicSiteSettings["advertisements"]>;
  rotationSeconds: number;
}) {
  const { t, language } = useLanguage();
  const [activeIndex, setActiveIndex] = useState(0);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dragOffset, setDragOffset] = useState(0);
  const [dragging, setDragging] = useState(false);
  const dragStartXRef = useRef<number | null>(null);
  const dragStartYRef = useRef<number | null>(null);
  const dragLockedAxisRef = useRef<"x" | "y" | null>(null);
  const didDragRef = useRef(false);
  const paused = hovered || focused || dragging;
  const total = advertisements.length;

  useEffect(() => {
    if (
      paused ||
      total < 2 ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) return;
    const timer = window.setInterval(() => {
      setActiveIndex((current) => (current + 1) % total);
    }, rotationSeconds * 1000);
    return () => window.clearInterval(timer);
  }, [total, paused, rotationSeconds]);

  if (!total) return null;
  const index = activeIndex % total;

  function startDrag(clientX: number, clientY: number) {
    if (total < 2) return;
    dragStartXRef.current = clientX;
    dragStartYRef.current = clientY;
    dragLockedAxisRef.current = null;
    didDragRef.current = false;
    setDragging(true);
    setDragOffset(0);
  }

  function moveDrag(clientX: number, clientY: number) {
    if (dragStartXRef.current === null || dragStartYRef.current === null) return;
    const dx = clientX - dragStartXRef.current;
    const dy = clientY - dragStartYRef.current;
    if (!dragLockedAxisRef.current) {
      if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
      dragLockedAxisRef.current = Math.abs(dx) >= Math.abs(dy) ? "x" : "y";
    }
    if (dragLockedAxisRef.current === "x") {
      if (Math.abs(dx) > 10) didDragRef.current = true;
      setDragOffset(dx);
    }
  }

  function endDrag() {
    if (dragStartXRef.current === null) return;
    const dx = dragOffset;
    dragStartXRef.current = null;
    dragStartYRef.current = null;
    dragLockedAxisRef.current = null;
    setDragging(false);
    setDragOffset(0);
    if (Math.abs(dx) > 40) {
      if (dx < 0) {
        setActiveIndex((current) => (current + 1) % total);
      } else {
        setActiveIndex((current) => (current - 1 + total) % total);
      }
    }
  }

  return (
    <section
      className="portal-advertisements"
      aria-label={t("adverts.title")}
      aria-roledescription="carousel"
      role="region"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => {
        setHovered(false);
        endDrag();
      }}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(event) => {
        const relatedTarget = event.relatedTarget;
        if (!(relatedTarget instanceof Node) || !event.currentTarget.contains(relatedTarget)) {
          setFocused(false);
        }
      }}
    >
      <div className="portal-advertisement-grid">
        <div
          className={`portal-advert-viewport${dragging ? " is-dragging" : ""}`}
          onTouchStart={(event) => {
            const touch = event.touches[0];
            if (touch) startDrag(touch.clientX, touch.clientY);
          }}
          onTouchMove={(event) => {
            const touch = event.touches[0];
            if (touch) moveDrag(touch.clientX, touch.clientY);
          }}
          onTouchEnd={endDrag}
          onTouchCancel={endDrag}
          onMouseDown={(event) => {
            if (event.button !== 0) return;
            startDrag(event.clientX, event.clientY);
          }}
          onMouseMove={(event) => moveDrag(event.clientX, event.clientY)}
          onMouseUp={endDrag}
        >
          <div
            className="portal-advert-track"
            style={{
              transform: `translate3d(calc(-${index * 100}% + ${dragOffset}px), 0, 0)`,
              transition: dragging ? "none" : undefined,
            }}
          >
            {advertisements.map((advert) => {
              const imageUrl = safeImageUrl(advert.imageUrl, "");
              const card = (
                <article className="portal-advert-card">
                  {imageUrl && <img src={imageUrl} alt="" draggable={false} />}
                  <div>
                    <h2>{advert.title}</h2>
                    {advert.description && <p>{advert.description}</p>}
                  </div>
                </article>
              );
              return (
                <div className="portal-advert-slide" key={advert.id}>
                  {advert.linkUrl ? (
                    <a
                      className="portal-advert-link"
                      href={advert.linkUrl}
                      rel="noopener noreferrer"
                      target="_blank"
                      draggable={false}
                      onClick={(event) => {
                        if (didDragRef.current) {
                          event.preventDefault();
                          didDragRef.current = false;
                        }
                      }}
                    >
                      {card}
                    </a>
                  ) : card}
                </div>
              );
            })}
          </div>
        </div>
        {total > 1 && (
          <div className="portal-advert-dots" role="tablist" aria-label={t("adverts.title")}>
            {advertisements.map((advert, dotIndex) => (
              <button
                key={advert.id}
                type="button"
                role="tab"
                aria-selected={dotIndex === index}
                aria-label={`${language === "fr" ? "Annonce" : "Slide"} ${dotIndex + 1} ${language === "fr" ? "sur" : "of"} ${total}`}
                className={`portal-advert-dot${dotIndex === index ? " is-active" : ""}`}
                onClick={() => setActiveIndex(dotIndex)}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function formatPrice(pricePesewas: number): string {
  const cedis = pricePesewas / 100;
  const amount = Number.isInteger(cedis)
    ? cedis.toLocaleString("en-GH")
    : cedis.toLocaleString("en-GH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `GH₵${amount}`;
}

function PackageCard({
  plan,
  onPurchase,
}: {
  plan: HotspotPackage;
  onPurchase: (plan: HotspotPackage) => void;
}) {
  const { t, formatCurrency, formatValidity: formatLocalValidity, translateDescription } = useLanguage();
  const benefits = plan.benefits ?? [];
  const description = translateDescription(plan.description);

  return (
    <article className="package-card">
      <div className="package-card-content">
        <div className="package-icon"><CalendarDays size={23} aria-hidden="true" /></div>
        <h3>{plan.name}</h3>
        {description.trim() && (
          <p className="package-description">{description}</p>
        )}
        <p className="package-price">{formatCurrency(plan.pricePesewas)}</p>
        <p className="package-validity">
          <Clock3 size={18} aria-hidden="true" />
          {formatLocalValidity(plan.validityHours)} · {t("packages.validityLabel")}
        </p>
        {benefits.length > 0 && (
          <ul className="package-benefits">
            {benefits.map((benefit) => (
              <li key={benefit}><Check size={17} aria-hidden="true" />{benefit}</li>
            ))}
          </ul>
        )}
        <button
          aria-label={`${t("packages.buyNow")} ${plan.name}`}
          className="purchase-button"
          type="button"
          onClick={() => onPurchase(plan)}
        >
          <span className="purchase-label">{t("packages.buyNow")} — {plan.name}</span>
          <span className="purchase-short-label" aria-hidden="true">{t("packages.buyNow")}</span>
          <ArrowRight size={18} aria-hidden="true" />
        </button>
      </div>
    </article>
  );
}

function PackagesSection({
  imageUrl,
  packages,
  loading,
  error,
  onPurchase,
}: {
  imageUrl: string;
  packages: HotspotPackage[];
  loading: boolean;
  error: string | null;
  onPurchase: (plan: HotspotPackage) => void;
}) {
  const { t } = useLanguage();
  return (
    <section
      className="packages-section"
      id="packages"
    >
      <div
        className="packages-photo"
        aria-hidden="true"
        style={{ backgroundImage: `url("${imageUrl}")` }}
      />
      <div className="packages-scrim" aria-hidden="true" />
      <div className="page-width packages-inner">
        <div className="section-heading">
          <p className="eyebrow"><span /> {t("packages.eyebrow").toUpperCase()}</p>
          <h2>{t("packages.title")}</h2>
          <p>{t("packages.subtitle")}</p>
        </div>

        {loading ? (
          <div className="packages-message" role="status">{t("packages.loading")}</div>
        ) : error ? (
          <div className="packages-message packages-message--error" role="alert">
            {t("packages.loadError")}
          </div>
        ) : packages.length === 0 ? (
          <div className="packages-message" role="status">
            {t("packages.empty")}
          </div>
        ) : (
          <div
            aria-label={t("packages.title")}
            className="package-grid"
            role="region"
            tabIndex={0}
          >
            {packages.map((plan) => (
              <PackageCard key={plan.id} plan={plan} onPurchase={onPurchase} />
            ))}
          </div>
        )}

        <p className="package-note">
          {t("payment.noEmail")}
        </p>
      </div>
    </section>
  );
}

function HowItWorks() {
  const { t } = useLanguage();
  return (
    <section className="how-section" id="how-it-works">
      <div className="page-width">
        <div className="how-heading">
          <p className="eyebrow"><span /> {t("how.eyebrow").toUpperCase()}</p>
          <h2>{t("how.title")}</h2>
        </div>
        <div className="steps-grid">
          <article className="step-card">
            <span className="step-number">01</span>
            <h3>{t("how.step1.title")}</h3>
            <p>{t("how.step1.desc")}</p>
          </article>
          <article className="step-card">
            <span className="step-number">02</span>
            <h3>{t("how.step2.title")}</h3>
            <p>{t("how.step2.desc")}</p>
          </article>
          <article className="step-card">
            <span className="step-number">03</span>
            <h3>{t("how.step3.title")}</h3>
            <p>{t("how.step3.desc")}</p>
          </article>
        </div>
      </div>
    </section>
  );
}

function PaymentPanel({
  settings,
  settingsError,
}: {
  settings: PublicSiteSettings | null;
  settingsError: boolean;
}) {
  const { t } = useLanguage();
  const methods = settings?.paymentMethods?.filter((method) => method.trim()) ?? [];

  return (
    <section className="payment-panel page-width" aria-label={t("payment.title")}>
      <div className="payment-methods">
        <Smartphone className="payment-icon" size={35} aria-hidden="true" />
        <div>
          <h3>{t("payment.methodLabel")}</h3>
          {methods.length ? (
            <p>{methods.join("  ·  ")}</p>
          ) : settingsError ? (
            <p className="muted-copy">{t("packages.loadError")}</p>
          ) : (
            <p className="muted-copy">MTN MoMo · Telecel Cash · AT Money</p>
          )}
        </div>
      </div>
      <div className="payment-security">
        <ShieldCheck size={35} aria-hidden="true" />
        <div>
          <h3>{t("payment.title")}</h3>
          <p className="muted-copy">{t("payment.desc")}</p>
        </div>
      </div>
    </section>
  );
}

function SiteFooter({
  settings,
  settingsError,
}: {
  settings: PublicSiteSettings | null;
  settingsError: boolean;
}) {
  const { t } = useLanguage();
  const phone = settings?.support?.phone?.trim();
  const hours = settings?.support?.hours?.trim();

  return (
    <footer className="site-footer" id="support">
      <div className="page-width">
        <div className="footer-main">
          <div className="footer-brand">
            <Brand compact />
            <p>{t("footer.tagline")}</p>
          </div>
          <div className="footer-support">
            <Headphones size={27} aria-hidden="true" />
            <div>
              <h3>{t("footer.support")}</h3>
              <p>
                {phone
                  ? <a href={`tel:${phone}`}>{phone}</a>
                  : settingsError
                    ? t("support.sendError")
                    : "—"}
              </p>
              {hours && <p>{hours}</p>}
            </div>
          </div>
          <div className="footer-connect">
            <Wifi size={30} aria-hidden="true" />
            <p>{t("hero.defaultTitle")}</p>
          </div>
        </div>
        <div className="footer-bottom">
          <span>© {new Date().getFullYear()} Xlink Hotspot · {t("footer.rights")}</span>
          <span>Ghana</span>
        </div>
      </div>
    </footer>
  );
}

function PurchaseNotice({
  plan,
  onClose,
  localMode,
  hotspotLoginContext,
}: {
  plan: HotspotPackage | null;
  onClose: () => void;
  localMode: boolean;
  hotspotLoginContext: MikroTikLoginContext | null;
}) {
  const { t, language, formatCurrency, formatDateTime, formatValidity: formatLocalValidity } = useLanguage();
  const [phone, setPhone] = useState("");
  const [recipientPhone, setRecipientPhone] = useState("");
  const [buyingForSomeoneElse, setBuyingForSomeoneElse] = useState(false);
  const [promotionCode, setPromotionCode] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [purchase, setPurchase] = useState<LocalPurchaseResult | null>(null);

  useEffect(() => {
    if (!plan) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [plan, onClose]);

  const selectedPlan = plan;
  if (!selectedPlan) return null;
  const selectedPackageId = selectedPlan.id;

  async function handlePurchase(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      setPurchase(await createLocalPurchase(
        selectedPackageId,
        phone,
        promotionCode.trim() || undefined,
        buyingForSomeoneElse ? recipientPhone : undefined,
        language,
      ));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("purchase.genericError"));
    } finally {
      setSaving(false);
    }
  }

  async function handlePaystackPurchase(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      let autoConnectToken: string | undefined;
      if (hotspotLoginContext) {
        try {
          autoConnectToken = createAutoConnectToken();
          window.sessionStorage.setItem(
            hotspotLoginContextKey,
            JSON.stringify(hotspotLoginContext),
          );
          window.sessionStorage.setItem(autoConnectTokenKey, autoConnectToken);
        } catch {
          autoConnectToken = undefined;
        }
      }
      const checkout = await initializePaystackCheckout({
        packageId: selectedPackageId,
        phone,
        ...(buyingForSomeoneElse ? { recipientPhone } : {}),
        buyingForSomeoneElse,
        ...(autoConnectToken ? { autoConnectToken } : {}),
        language,
      });
      window.location.assign(checkout.authorizationUrl);
    } catch (cause) {
      window.sessionStorage.removeItem(autoConnectTokenKey);
      setError(cause instanceof Error ? cause.message : t("purchase.genericError"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <section
        aria-labelledby="purchase-notice-title"
        aria-modal="true"
        className={`purchase-notice${purchase ? " purchase-notice--result" : ""}`}
        onMouseDown={(event) => event.stopPropagation()}
        role="dialog"
      >
        <button className="modal-close" type="button" aria-label={t("purchase.close")} onClick={onClose}>
          <X size={20} />
        </button>
        <div className="package-icon"><CalendarDays size={23} aria-hidden="true" /></div>
        <p className="eyebrow">{purchase ? t("receipt.eyebrow").toUpperCase() : t("purchase.eyebrow").toUpperCase()}</p>
        <h2 id="purchase-notice-title">{purchase?.packageName ?? selectedPlan.name}</h2>
        <p className="notice-price">{formatCurrency(purchase?.amountPesewas ?? selectedPlan.pricePesewas)} <span>· {formatLocalValidity(selectedPlan.validityHours)}</span></p>
        {purchase ? (
          <div className="local-purchase-result" role="status">
            <p>{t("receipt.subtitle")}</p>
            {purchase.voucher ? (
              <VoucherCard voucher={{ ...purchase.voucher, password: purchase.password }} />
            ) : (
              <>
                <CopyableCredential label={t("receipt.username")} value={purchase.username} />
                <CopyableCredential label={t("receipt.password")} value={purchase.password} />
                <CopyableLogin username={purchase.username} password={purchase.password} />
              </>
            )}
            <p>{t("purchase.phoneLabel")}: {purchase.phoneNumber}</p>
            <p>{t("receipt.reference")}: {purchase.reference}</p>
            <p>{t("receipt.expires")}: {formatDateTime(purchase.expiresAt)}</p>
            <Link to="/login" onClick={onClose}>{t("receipt.goToLogin")}</Link>
            <button className="purchase-button" type="button" onClick={onClose}>{t("receipt.done")}</button>
          </div>
        ) : localMode ? (
          <form className="local-checkout-form" onSubmit={handlePurchase}>
            <p className="notice-copy">{t("purchase.localMode")}</p>
            <label>{t("purchase.phoneLabel")}<input type="tel" autoComplete="tel" placeholder={t("purchase.phonePlaceholder")} value={phone} onChange={(event) => setPhone(event.target.value)} required /></label>
            <label className="purchase-gift-toggle"><input type="checkbox" checked={buyingForSomeoneElse} onChange={(event) => setBuyingForSomeoneElse(event.target.checked)} /> {t("purchase.giftToggle")}</label>
            {buyingForSomeoneElse && <label>{t("purchase.recipientLabel")}<input type="tel" autoComplete="tel" placeholder={t("purchase.recipientPlaceholder")} value={recipientPhone} onChange={(event) => setRecipientPhone(event.target.value)} required /></label>}
            <label>{t("purchase.promoLabel")}<input placeholder={t("purchase.promoPlaceholder")} value={promotionCode} onChange={(event) => setPromotionCode(event.target.value)} maxLength={20} /></label>
            {error && <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>}
            <button className="purchase-button" type="submit" disabled={saving}>{saving ? t("purchase.processing") : t("purchase.submitLocal")}</button>
          </form>
        ) : (
          <form className="local-checkout-form" onSubmit={handlePaystackPurchase}>
            <p className="notice-copy">{t("purchase.paystackNotice")}</p>
            <label>{t("purchase.phoneLabel")}<input type="tel" autoComplete="tel" placeholder={t("purchase.phonePlaceholder")} value={phone} onChange={(event) => setPhone(event.target.value)} required /></label>
            <label className="purchase-gift-toggle"><input type="checkbox" checked={buyingForSomeoneElse} onChange={(event) => setBuyingForSomeoneElse(event.target.checked)} /> {t("purchase.giftToggle")}</label>
            {buyingForSomeoneElse && <label>{t("purchase.recipientLabel")}<input type="tel" autoComplete="tel" placeholder={t("purchase.recipientPlaceholder")} value={recipientPhone} onChange={(event) => setRecipientPhone(event.target.value)} required /></label>}
            {error && <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>}
            <button className="purchase-button" type="submit" disabled={saving}>{saving ? t("purchase.processing") : t("purchase.submit")}</button>
          </form>
        )}
      </section>
    </div>
  );
}

function LoginPage() {
  const { t, formatDateTime } = useLanguage();
  const [localMode, setLocalMode] = useState(false);
  const [tab, setTab] = useState<"credentials" | "qr">("credentials");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [authResult, setAuthResult] = useState<VoucherAuthResult | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    isLocalSimulationEnabled().then(setLocalMode).catch(() => {});
  }, []);

  const readHotspotChapContext = () => {
    try {
      const raw = window.sessionStorage.getItem(hotspotLoginContextKey);
      if (!raw) return {};
      const parsed = JSON.parse(raw) as { chapId?: string; chapChallenge?: string };
      if (parsed?.chapId && parsed?.chapChallenge) {
        return { chapId: parsed.chapId, chapChallenge: parsed.chapChallenge };
      }
    } catch {
      // ignore invalid session storage
    }
    return {};
  };

  const handleQrDecoded = useCallback(async (rawScan: string) => {
    const token = extractQrTokenFromScan(rawScan);
    if (!token) {
      setError("This QR code does not contain a valid XLINK login token.");
      return;
    }
    setSubmitting(true);
    setError(null);
    setAuthResult(null);
    setStatusMessage("Validating QR login code…");
    try {
      const result = await loginWithQrToken(token);
      setAuthResult(result);
      setStatusMessage(
        result.routerConfirmed
          ? "Connected! MikroTik confirmed your hotspot session."
          : result.routerNotice || "Authenticated and session started.",
      );
    } catch (cause) {
      setStatusMessage(null);
      setError(cause instanceof Error ? cause.message : t("login.errorFallback"));
    } finally {
      setSubmitting(false);
    }
  }, [t]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const qrParam = params.get("qr");
    if (qrParam) {
      params.delete("qr");
      const cleanUrl = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ""}${window.location.hash}`;
      window.history.replaceState({}, document.title, cleanUrl);
      setTab("qr");
      void handleQrDecoded(qrParam);
    }
  }, [handleQrDecoded]);

  async function handleCredentialsSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    setStatusMessage(null);
    setAuthResult(null);
    try {
      const result = await loginWithVoucherCredentials({
        username: username.trim(),
        password: password.trim(),
        ...readHotspotChapContext(),
      });
      setAuthResult(result);
      setStatusMessage(
        result.routerConfirmed
          ? "Connected! MikroTik confirmed your hotspot session."
          : result.routerNotice || "Signed in successfully.",
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("login.errorFallback"));
    } finally {
      setSubmitting(false);
    }
  }

  function switchTab(next: "credentials" | "qr") {
    setTab(next);
    setError(null);
    setStatusMessage(null);
  }

  return (
    <div className="info-page login-page">
      <SiteHeader />
      <main className="unavailable-page">
        <div className="xl-hotspot-login-wrap">
          <p className="eyebrow"><span /> {t("login.eyebrow").toUpperCase()}</p>
          <h1>{t("login.title")}</h1>
          <p className="xl-hotspot-subtitle">
            Connect to XLINK Wi-Fi using your username &amp; password, or by scanning the QR code on your ticket.
          </p>

          <section className="customer-access-panel xl-hotspot-card">
            {localMode && <p className="local-mode-notice">{t("login.localNotice")}</p>}

            <div className="xl-login-tabs" role="tablist" aria-label="Sign-in methods">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "credentials"}
                className={`xl-login-tab${tab === "credentials" ? " is-active" : ""}`}
                onClick={() => switchTab("credentials")}
              >
                <KeyRound size={15} aria-hidden="true" />
                <span>Username &amp; Password</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "qr"}
                className={`xl-login-tab${tab === "qr" ? " is-active" : ""}`}
                onClick={() => switchTab("qr")}
              >
                <QrCode size={15} aria-hidden="true" />
                <span>Scan QR</span>
              </button>
            </div>

            {error && <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>}
            {statusMessage && !error && (
              <p className="xl-hotspot-status" role="status">{statusMessage}</p>
            )}

            {authResult && (
              <div className="xl-hotspot-success" role="status">
                <strong>Access verified</strong>
                <dl className="xl-hotspot-summary">
                  {authResult.voucher?.packageName || authResult.account?.packageName ? (
                    <div>
                      <dt>Package</dt>
                      <dd>{authResult.voucher?.packageName || authResult.account?.packageName}</dd>
                    </div>
                  ) : null}
                  {authResult.account?.username || authResult.voucher?.username || authResult.voucher?.voucherCode ? (
                    <div>
                      <dt>Username</dt>
                      <dd>{authResult.account?.username || authResult.voucher?.username || authResult.voucher?.voucherCode}</dd>
                    </div>
                  ) : null}
                  {authResult.voucher?.dataLimitBytes !== undefined ? (
                    <div>
                      <dt>Allowance</dt>
                      <dd>{formatVoucherData(authResult.voucher.dataLimitBytes)}</dd>
                    </div>
                  ) : null}
                  {authResult.voucher?.durationSeconds ? (
                    <div>
                      <dt>Validity</dt>
                      <dd>{formatVoucherDuration(authResult.voucher.durationSeconds)}</dd>
                    </div>
                  ) : null}
                  {authResult.account?.expiresAt || authResult.voucher?.expiresAt ? (
                    <div>
                      <dt>Expires</dt>
                      <dd>{formatDateTime(String(authResult.account?.expiresAt || authResult.voucher?.expiresAt))}</dd>
                    </div>
                  ) : null}
                  <div>
                    <dt>Router status</dt>
                    <dd>{authResult.routerConfirmed ? "Confirmed by MikroTik" : "Pending router / local test"}</dd>
                  </div>
                </dl>
                <div className="xl-hotspot-success-actions">
                  <Link className="purchase-button" to="/portal">
                    Open Customer Portal <ArrowRight size={16} />
                  </Link>
                </div>
              </div>
            )}

            {!authResult && tab === "credentials" && (
              <form className="local-checkout-form" onSubmit={handleCredentialsSubmit}>
                <label>
                  {t("login.usernameLabel")}
                  <input
                    autoComplete="username"
                    placeholder="Enter username"
                    value={username}
                    onChange={(event) => setUsername(event.target.value)}
                    required
                  />
                </label>
                <label>
                  {t("login.passwordLabel")}
                  <input
                    type="password"
                    autoComplete="current-password"
                    placeholder="Enter password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    required
                  />
                </label>
                <button className="purchase-button" type="submit" disabled={submitting}>
                  {submitting ? "Connecting…" : "Connect"}
                </button>
              </form>
            )}

            {!authResult && tab === "qr" && (
              <QrScanner
                busy={submitting}
                onScan={(decoded) => void handleQrDecoded(decoded)}
                onManualFallback={() => switchTab("credentials")}
              />
            )}
          </section>

          <Link className="purchase-button unavailable-back" to="/">
            {t("return.backHome")} <ArrowRight size={18} />
          </Link>
        </div>
      </main>
    </div>
  );
}

type NavTone = "teal" | "blue" | "emerald" | "amber" | "indigo" | "rose";
type NavItem = { to: string; label: string; icon: typeof Activity; tone: NavTone; end?: boolean; adminOnly?: boolean };
type NavSection = { title: string; items: NavItem[] };

const adminSections: NavSection[] = [
  {
    title: "Operations",
    items: [
      { to: "/admin", label: "Dashboard", icon: LayoutDashboard, tone: "teal", end: true },
      { to: "/admin/routers", label: "Routers", icon: RouterIcon, tone: "blue" },
      { to: "/admin/gateway-operations", label: "Gateway operations", icon: ShieldCheck, tone: "amber", adminOnly: true },
      { to: "/admin/live-monitor", label: "Live monitor", icon: Activity, tone: "emerald" },
      { to: "/admin/network", label: "Network", icon: Network, tone: "teal" },
    ],
  },
  {
    title: "Hotspot & sales",
    items: [
      { to: "/admin/packages", label: "Packages", icon: Package, tone: "indigo" },
      { to: "/admin/portal", label: "Captive portal", icon: Wifi, tone: "blue" },
      { to: "/admin/advertisements", label: "Adverts", icon: FileText, tone: "amber" },
      { to: "/admin/vouchers", label: "Vouchers", icon: Ticket, tone: "amber" },
      { to: "/admin/payments", label: "Payments", icon: CreditCard, tone: "emerald" },
      { to: "/admin/customers", label: "Customers", icon: Users, tone: "blue" },
    ],
  },
  {
    title: "Communications",
    items: [
      { to: "/admin/sms", label: "SMS hub", icon: MessageSquare, tone: "teal" },
      { to: "/admin/customer-messages", label: "Customer messages", icon: MessageSquare, tone: "blue" },
      { to: "/admin/notifications", label: "Notifications", icon: Bell, tone: "amber" },
    ],
  },
  {
    title: "Reports & audit",
    items: [
      { to: "/admin/reports", label: "Reports", icon: BarChart3, tone: "indigo" },
      { to: "/admin/audit", label: "Audit trail", icon: FileText, tone: "blue" },
    ],
  },
  {
    title: "Administration",
    items: [
      { to: "/admin/staff", label: "Team", icon: ShieldCheck, tone: "teal" },
      { to: "/admin/settings", label: "Settings", icon: Settings, tone: "amber" },
    ],
  },
];

const flatAdminNavigation = adminSections.flatMap((section) => section.items);

function AdminLoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const { status, setAuthenticated } = useAdminAuth();
  const destination = resolveSafeAdminDestination(
    (location.state as { from?: unknown } | null)?.from,
  );
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (status === "authenticated" && !loading) {
    return <Navigate to={destination} replace />;
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoading(true);
    setError(null);
    try {
      await loginAdmin(email, password);
      let verifiedAdmin: AdminIdentity;
      try {
        verifiedAdmin = await getCurrentAdmin();
      } catch (verifyCause) {
        if (verifyCause instanceof AdminApiError && verifyCause.status === 401) {
          throw new Error(
            "Your sign-in succeeded, but this browser did not keep the session cookie. Allow cookies for this site and try again.",
          );
        }
        throw verifyCause;
      }
      setAuthenticated(verifiedAdmin);
      navigate(destination, { replace: true });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to sign in.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="admin-login-page">
      <header className="admin-login-header"><Brand /></header>
      <form className="admin-login-card" onSubmit={handleSubmit}>
        <p className="admin-kicker">SECURE ADMINISTRATION</p>
        <h1>Sign in</h1>
        <p>Use your administrator account to continue.</p>
        <label>
          Email address
          <input type="email" autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} required maxLength={254} />
        </label>
        <label>
          Password
          <div className="password-input-wrap">
            <input
              type={showPassword ? "text" : "password"}
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
              maxLength={128}
            />
            <button
              type="button"
              className="password-toggle-btn"
              onClick={() => setShowPassword((prev) => !prev)}
              aria-label={showPassword ? "Hide password" : "Show password"}
              title={showPassword ? "Hide password" : "Show password"}
            >
              {showPassword ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
            </button>
          </div>
        </label>
        {error && <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>}
        <button className="purchase-button" type="submit" disabled={loading}>
          {loading ? "Signing in…" : "Sign in"}
        </button>
        <Link to="/" className="admin-back-link">Return to customer site</Link>
      </form>
    </main>
  );
}

function AdminRoot() {
  const location = useLocation();
  const { admin, status, error, refresh } = useAdminAuth();

  if (status === "idle" || status === "loading") {
    return <main className="admin-loading" role="status">Checking administrator session…</main>;
  }
  if (status === "error") {
    return (
      <main className="admin-loading admin-feedback--error" role="alert">
        <p>{error || "Unable to verify your administrator session."}</p>
        <button type="button" className="purchase-button" onClick={() => void refresh()}>
          Try again
        </button>
      </main>
    );
  }
  if (status === "unauthenticated" || !admin) {
    return (
      <Navigate
        to="/admin/login"
        state={{ from: `${location.pathname}${location.search}${location.hash}` }}
        replace
      />
    );
  }

  return (
    <Routes>
      <Route element={<RedesignedAdminShell admin={admin} />}>
        <Route index element={<OverviewPage />} />
        <Route path="live-monitor" element={<AdminLiveMonitor admin={admin} />} />
        <Route path="packages" element={<PackagesPage admin={admin} />} />
        <Route path="portal" element={<LoginPageEditor />} />
        <Route path="advertisements" element={<AdminAdvertisementsModule />} />
        <Route path="routers" element={<RoutersPage admin={admin} />} />
        <Route path="routers/:routerId/:section" element={<AdminRouterDetail />} />
        <Route path="gateway-operations" element={<AdminGatewayOperations admin={admin} />} />
        <Route path="payments" element={<PaymentsPage />} />
        <Route path="connections" element={<AdminLiveMonitor admin={admin} />} />
        <Route path="vouchers" element={<VouchersPage />} />
        <Route path="customers" element={<CustomersPage />} />
        <Route path="customers/hotspot" element={<CustomersPage />} />
        <Route path="customers/pppoe" element={<CustomersPage />} />
        <Route path="reports" element={<ReportsPage />} />
        <Route path="system-health" element={<SystemHealthPage admin={admin} />} />
        <Route path="system-health/routers/:routerId" element={<SystemHealthRouterDetailPage admin={admin} />} />
        <Route path="network" element={<Navigate to="/admin/settings/network" replace />} />
        <Route path="customer-messages" element={<AdminCustomerMessages admin={admin} />} />
        <Route path="notifications" element={<NotificationsPage />} />
        <Route path="audit" element={<Navigate to="/admin/settings/support" replace />} />
        <Route path="staff" element={<Navigate to="/admin/settings/team" replace />} />
        <Route path="settings" element={<SettingsPage admin={admin} />} />
        <Route path="settings/:section" element={<SettingsPage admin={admin} />} />
        <Route path="sms" element={<SmsPage admin={admin} />} />
        <Route path="sms/*" element={<SmsPage admin={admin} />} />
        <Route path="*" element={<LocalAdminPage admin={admin} />} />
      </Route>
    </Routes>
  );
}

const routerSections = [
  { slug: "hotspot", label: "Hotspot" },
  { slug: "interfaces", label: "Interfaces" },
  { slug: "pppoe", label: "PPPoE" },
  { slug: "diagnostics", label: "Diagnostics" },
];

function AdminRouterDetail() {
  const { routerId, section = "hotspot" } = useParams();
  const [routers, setRouters] = useState<AdminRouter[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    getAdminRouters()
      .then((result) => { if (active) setRouters(result); })
      .catch((cause) => {
        if (active) setError(cause instanceof Error ? cause.message : "Unable to load router profiles.");
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  const selectedRouter = routers.find((router) => router.id === routerId);

  if (loading) return <p className="admin-table-empty" role="status">Loading router profile…</p>;
  if (error) return <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>;
  if (!selectedRouter) {
    return (
      <div className="admin-routers-page">
        <section className="admin-panel admin-feature-unavailable">
          <div className="admin-empty-state"><RouterIcon size={28} /><h2>Router profile not found</h2><p>Select a saved router profile to manage its settings.</p><Link to="/admin/routers">Back to routers</Link></div>
        </section>
      </div>
    );
  }

  const setup = ((selectedRouter as unknown as Record<string, unknown>).setupProfile ?? {}) as Record<string, unknown>;
  const hotspot = ((selectedRouter as unknown as Record<string, unknown>).hotspotSettings ?? {}) as Record<string, unknown>;

  return (
    <div className="admin-routers-page">
      <div className="admin-page-heading">
        <div>
          <h2>{selectedRouter.displayName}</h2>
          <p>{selectedRouter.vendor === "ruijie" ? "Ruijie" : "MikroTik"} · {selectedRouter.managementAddress}</p>
        </div>
        <Link className="admin-secondary-button" to="/admin/routers">All routers</Link>
      </div>
      <nav className="router-feature-tabs" aria-label={`${selectedRouter.displayName} settings`}>
        {routerSections.map((item) => (
          <NavLink key={item.slug} to={`/admin/routers/${selectedRouter.id}/${item.slug}`} className={({ isActive }) => `router-feature-tab${isActive ? " router-feature-tab--active" : ""}`}>
            {item.label}
          </NavLink>
        ))}
      </nav>

      {section === "hotspot" && (
        <section className="admin-panel">
          <div className="admin-panel-heading"><h2>Hotspot profile</h2><span className={`admin-status-pill admin-status-pill--${selectedRouter.enabled ? "active" : "inactive"}`}>{selectedRouter.enabled ? "Enabled" : "Disabled"}</span></div>
          <div className="admin-router-detail-grid">
            <div className="admin-router-detail-field"><label>SSID</label><span>{String(hotspot.ssid || selectedRouter.displayName || "—")}</span></div>
            <div className="admin-router-detail-field"><label>Portal profile</label><span>{String(hotspot.portalProfile || "default")}</span></div>
            <div className="admin-router-detail-field"><label>Router state</label><span>{String(setup.routerState ?? "blank")}</span></div>
            <div className="admin-router-detail-field"><label>Capacity tier</label><span>{String(setup.capacity ?? "S")}</span></div>
            <div className="admin-router-detail-field"><label>Wi-Fi vouchers</label><span>{setup.wifiVouchers ? "Enabled" : "Disabled"}</span></div>
            <div className="admin-router-detail-field"><label>Branded portal</label><span>{setup.brandedPortal !== false ? "Enabled" : "Disabled"}</span></div>
            <div className="admin-router-detail-field"><label>Block sharing</label><span>{setup.blockHotspotSharing ? "Enabled" : "Disabled"}</span></div>
            <div className="admin-router-detail-field"><label>Management address</label><span>{selectedRouter.managementAddress}</span></div>
          </div>
        </section>
      )}

      {section === "interfaces" && (
        <section className="admin-panel">
          <div className="admin-panel-heading"><h2>Interface assignments</h2><span>Profile configuration</span></div>
          <div className="admin-router-detail-grid">
            <div className="admin-router-detail-field"><label>WAN / Internet port</label><span>{String(setup.internetPort ?? "ether1")}</span></div>
            <div className="admin-router-detail-field"><label>Login page address</label><span>{String(setup.loginPageAddress ?? "—")}</span></div>
            <div className="admin-router-detail-field"><label>Office network</label><span>{setup.officeNetwork ? "Configured" : "Not configured"}</span></div>
            <div className="admin-router-detail-field"><label>Vendor</label><span>{selectedRouter.vendor === "ruijie" ? "Ruijie" : "MikroTik RouterOS"}</span></div>
          </div>
          <div className="admin-integration-note" role="status" style={{ marginTop: "1rem" }}>
            <Network size={18} />
            <p>Live interface readings require an active RouterOS API connection. Saved profile values are shown above.</p>
          </div>
        </section>
      )}

      {section === "pppoe" && (
        <section className="admin-panel">
          <div className="admin-panel-heading"><h2>PPPoE lines</h2><span>{setup.pppoeLines ? "Configured" : "Not configured"}</span></div>
          <div className="admin-router-detail-grid">
            <div className="admin-router-detail-field"><label>PPPoE lines</label><span>{setup.pppoeLines ? "Enabled" : "Disabled"}</span></div>
            <div className="admin-router-detail-field"><label>Office isolation</label><span>{setup.officeNetwork ? "Enabled" : "Disabled"}</span></div>
          </div>
          {!setup.pppoeLines && (
            <div className="admin-table-empty" style={{ marginTop: "1rem" }}>PPPoE line services are not enabled in this router profile. Edit the router to enable PPPoE.</div>
          )}
        </section>
      )}

      {section === "diagnostics" && (
        <section className="admin-panel">
          <div className="admin-panel-heading"><h2>Connectivity diagnostics</h2><span>Saved profile</span></div>
          <div className="admin-router-detail-grid">
            <div className="admin-router-detail-field"><label>Router ID</label><span><code>{selectedRouter.id}</code></span></div>
            <div className="admin-router-detail-field"><label>Status</label><span className={`admin-status-pill admin-status-pill--${selectedRouter.enabled ? "active" : "inactive"}`}>{selectedRouter.enabled ? "Enabled" : "Disabled"}</span></div>
          </div>
          <div className="admin-integration-note" role="status" style={{ marginTop: "1rem" }}>
            <Network size={18} />
            <p>Live ping, latency, and packet-loss diagnostics require a RouterOS API credential. The saved profile is shown above.</p>
          </div>
        </section>
      )}
    </div>
  );
}

function AdminCustomerMessages({ admin }: { admin: AdminIdentity }) {
  const [messages, setMessages] = useState<Array<Record<string, unknown>>>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");

  useEffect(() => {
    let active = true;
    getAdminCustomerMessages()
      .then((result) => {
        if (active) setMessages(result.messages);
      })
      .catch((cause) => {
        if (active) setError(cause instanceof Error ? cause.message : "Unable to load customer messages.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, []);

  async function markAsRead(id: string) {
    setBusyId(id);
    setError(null);
    try {
      await markAdminCustomerMessageRead(id);
      setMessages((current) => current.map((item) =>
        String(item.id) === id ? { ...item, read: true, readAt: new Date().toISOString() } : item,
      ));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to mark the message as read.");
    } finally {
      setBusyId(null);
    }
  }

  const filtered = messages.filter((item) => {
    const matchesSearch = [item.name, item.phone, item.message]
      .some((value) => String(value ?? "").toLowerCase().includes(search.toLowerCase()));
    return matchesSearch &&
      (statusFilter === "all" || (statusFilter === "unread" ? item.read !== true : item.read === true));
  });

  if (loading) return <p className="admin-table-empty" role="status">Loading customer messages…</p>;

  return (
    <>
      <div className="admin-page-heading">
        <div><h2>Customer messages</h2><p>Read support messages sent from the customer support page.</p></div>
      </div>
      {error && <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>}
      <div className="admin-toolbar">
        <input
          className="admin-search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search messages"
          aria-label="Search customer messages"
        />
        <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)} aria-label="Filter customer messages">
          <option value="all">All messages</option>
          <option value="unread">Unread</option>
          <option value="read">Read</option>
        </select>
      </div>
      <section className="admin-panel">
        <div className="admin-panel-heading">
          <h2>Inbox</h2>
          <span>{filtered.length} message{filtered.length === 1 ? "" : "s"}</span>
        </div>
        {filtered.length ? (
          <div className="customer-message-inbox">
            {filtered.map((item) => {
              const id = String(item.id);
              const phone = String(item.phone ?? "");
              const isRead = item.read === true;
              return (
                <article className="customer-message-card" key={id}>
                  <div className="customer-message-card-heading">
                    <div>
                      <strong>{String(item.name ?? "Customer")}</strong>
                      <a href={`tel:${phone}`}>{phone}</a>
                    </div>
                    <span className={`admin-status-pill admin-status-pill--${isRead ? "neutral" : "info"}`}>
                      {isRead ? "Read" : "Unread"}
                    </span>
                  </div>
                  <p>{String(item.message ?? "")}</p>
                  <div className="customer-message-card-footer">
                    <time dateTime={String(item.createdAt ?? "")}>
                      {item.createdAt ? new Date(String(item.createdAt)).toLocaleString() : "Date unavailable"}
                    </time>
                    {!isRead && admin.role !== "support" && (
                      <button
                        type="button"
                        className="admin-table-action-button"
                        disabled={busyId === id}
                        onClick={() => void markAsRead(id)}
                      >
                        {busyId === id ? "Updating…" : "Mark read"}
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <div className="admin-table-empty">{messages.length ? "No messages match the filters." : "No customer messages yet."}</div>
        )}
      </section>
    </>
  );
}

type AdminAdvertisement = {
  id: string;
  title: string;
  description: string;
  imageUrl: string;
  linkUrl: string;
  enabled: boolean;
};

function createAdvertisementId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function AdminAdvertisementsModule() {
  const [advertisements, setAdvertisements] = useState<AdminAdvertisement[]>([]);
  const [rotationSeconds, setRotationSeconds] = useState(5);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    getAdminSettings()
      .then(({ settings }) => {
        const saved = Array.isArray(settings.advertisements) ? settings.advertisements : [];
        if (active) {
          setRotationSeconds(
            typeof settings.advertScrollDurationSeconds === "number" &&
              Number.isInteger(settings.advertScrollDurationSeconds)
              ? settings.advertScrollDurationSeconds
              : 5,
          );
          setAdvertisements(saved.map((value, index) => {
            const advert = typeof value === "object" && value !== null
              ? value as Record<string, unknown>
              : {};
            return {
              id: String(advert.id ?? `advert-${index + 1}`),
              title: String(advert.title ?? ""),
              description: String(advert.description ?? ""),
              imageUrl: String(advert.imageUrl ?? ""),
              linkUrl: String(advert.linkUrl ?? ""),
              enabled: advert.enabled !== false,
            };
          }));
        }
      })
      .catch((cause) => {
        if (active) setError(cause instanceof Error ? cause.message : "Unable to load adverts.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, []);

  function updateAdvert(id: string, patch: Partial<AdminAdvertisement>) {
    setAdvertisements((current) =>
      current.map((advert) => advert.id === id ? { ...advert, ...patch } : advert),
    );
  }

  async function saveAdvertisements(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    setActionMessage(null);
    try {
      await updateAdminSettings({
        advertisements,
        advertScrollDurationSeconds: rotationSeconds,
      });
      setActionMessage("Adverts saved and enabled adverts are now shown on the customer portal.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to save adverts.");
    } finally {
      setSaving(false);
    }
  }

  if (loading) return <p className="admin-table-empty" role="status">Loading adverts…</p>;
  if (error && advertisements.length === 0) {
    return <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>;
  }

  return (
    <>
      <div className="admin-page-heading">
        <div><h2>Adverts</h2><p>Create promotional cards for the customer captive portal. You can add up to 50.</p></div>
        <button
          className="admin-secondary-button"
          type="button"
          onClick={() => setAdvertisements((current) => current.length < 50
            ? [...current, {
                id: createAdvertisementId(),
                title: "",
                description: "",
                imageUrl: "",
                linkUrl: "",
                enabled: true,
              }]
            : current)}
          disabled={advertisements.length >= 50}
        >
          <Plus size={16} aria-hidden="true" /> Add advert
        </button>
      </div>
      {actionMessage && <p className="admin-feedback" role="status">{actionMessage}</p>}
      {error && <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>}
      <form className="admin-advertisement-form" onSubmit={saveAdvertisements}>
        <section className="admin-panel admin-advertisement-settings">
          <div className="admin-panel-heading"><h2>Rotation settings</h2></div>
          <label>
            Scroll duration (seconds)
            <input
              type="number"
              min="3"
              max="60"
              step="1"
              value={rotationSeconds}
              onChange={(event) => setRotationSeconds(Number(event.target.value))}
              required
            />
          </label>
          <p className="admin-settings-note">Enabled adverts rotate automatically after this interval. Choose from 3 to 60 seconds.</p>
        </section>
        {advertisements.length ? advertisements.map((advert, index) => (
          <section className="admin-panel admin-advertisement-card" key={advert.id}>
            <div className="admin-panel-heading">
              <h2>Advert {index + 1}</h2>
              <button
                type="button"
                className="admin-table-action-button admin-table-action-button--danger"
                onClick={() => setAdvertisements((current) => current.filter((item) => item.id !== advert.id))}
              >
                Remove
              </button>
            </div>
            <div className="admin-package-form-grid">
              <label>Title<input value={advert.title} onChange={(event) => updateAdvert(advert.id, { title: event.target.value })} maxLength={100} required /></label>
              <label>Image URL<input type="url" value={advert.imageUrl} onChange={(event) => updateAdvert(advert.id, { imageUrl: event.target.value })} maxLength={2048} /></label>
              <label>Link URL<input type="url" value={advert.linkUrl} onChange={(event) => updateAdvert(advert.id, { linkUrl: event.target.value })} maxLength={2048} /></label>
            </div>
            <label>Description<textarea value={advert.description} onChange={(event) => updateAdvert(advert.id, { description: event.target.value })} maxLength={500} /></label>
            <label className="purchase-gift-toggle">
              <input type="checkbox" checked={advert.enabled} onChange={(event) => updateAdvert(advert.id, { enabled: event.target.checked })} />
              Show this advert on the customer portal
            </label>
          </section>
        )) : (
          <section className="admin-panel admin-empty-state">
            <p>No adverts yet. Add one to promote an offer on the captive portal.</p>
          </section>
        )}
        <p className="admin-settings-note">Titles are required. Images and destination links are optional and must use HTTP or HTTPS URLs.</p>
        <button className="admin-primary-button" type="submit" disabled={saving}>{saving ? "Saving…" : "Save adverts"}</button>
      </form>
    </>
  );
}


function formatGatewayAuditDate(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Invalid timestamp" : date.toLocaleString();
}

function gatewayAuditPillVariant(category: string): "active" | "inactive" | "warning" | "info" | "neutral" {
  if (category === "completed") return "active";
  if (category === "pending") return "warning";
  if (category === "active") return "info";
  if (category === "failed" || category === "inconsistent") return "inactive";
  return "neutral";
}

function gatewayAuditCategoryLabel(category: string): string {
  if (category === "pending") return "Pending";
  if (category === "active") return "Active";
  if (category === "completed") return "Completed";
  if (category === "failed") return "Failed";
  return "Inconsistent";
}

function AdminGatewayOperations({ admin }: { admin: AdminIdentity }) {
  const [audit, setAudit] = useState<AdminGatewayOperationsAudit | null>(null);
  const [page, setPage] = useState(1);
  const [registrationPage, setRegistrationPage] = useState(1);
  const [status, setStatus] = useState<"all" | AdminGatewayJobStatus>("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (admin.role === "support") return;
    let active = true;
    setLoading(true);
    setAudit(null);
    setError(null);
    getAdminGatewayOperationsAudit({
      page,
      registrationPage,
      pageSize: 25,
      status,
    })
      .then((result) => {
        if (active) setAudit(result);
      })
      .catch((cause: unknown) => {
        if (active) {
          const detail = cause instanceof Error ? cause.message : "Please try again.";
          setError(`Unable to load the gateway operations audit. ${detail}`);
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [admin.role, page, registrationPage, status]);

  if (admin.role === "support") {
    return (
      <section className="admin-panel admin-empty-state" role="alert">
        <h2>Access restricted</h2>
        <p>Only owner and administrator accounts can review gateway operations.</p>
      </section>
    );
  }

  const jobPageCount = Math.max(audit?.pagination.totalPages ?? 0, 1);
  const registrationPageCount = Math.max(audit?.registrationAudit.pagination.totalPages ?? 0, 1);
  const statusCounts = audit?.statusCounts;

  return (
    <div className="admin-page">
      <div className="admin-page-heading">
        <div>
          <h2>Gateway operations audit</h2>
          <p>Read-only review of gateway jobs and their router registrations before agent startup.</p>
        </div>
      </div>

      <div className="admin-integration-note" role="note">
        <ShieldCheck size={18} aria-hidden="true" />
        <p>This audit never retries, provisions, revokes, deletes, or changes gateway records. Review all job pages and registration correlations; the displayed status totals cover the full queue.</p>
      </div>

      {error && <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>}

      <section className="admin-panel" aria-label="Gateway job totals">
        <div className="admin-panel-heading">
          <h2>Queue totals</h2>
          <span>
            {loading ? "Refreshing…" : error ? "Unavailable" : `${audit?.statusCounts.total ?? 0} jobs`}
          </span>
        </div>
        {error ? (
          <p className="admin-table-empty" role="status">Queue counts are unavailable until the audit request succeeds.</p>
        ) : (
          <div className="admin-status-list">
            {[
              ["Pending", statusCounts?.queued ?? 0, "warning"],
              ["Active", statusCounts?.running ?? 0, "info"],
              ["Completed", (statusCounts?.succeeded ?? 0) + (statusCounts?.cancelled ?? 0), "active"],
              ["Failed", statusCounts?.failed ?? 0, "inactive"],
              ["Unrecognized", statusCounts?.unrecognized ?? 0, "inactive"],
            ].map(([label, count, variant]) => (
              <div className="admin-status-row" key={String(label)}>
                <span className={`admin-status-pill admin-status-pill--${variant}`}>{label}</span>
                <strong>{count}</strong>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="admin-panel">
        <div className="admin-panel-heading">
          <h2>Gateway jobs</h2>
          <label>
            Filter status{" "}
            <select
              value={status}
              onChange={(event) => {
                setStatus(event.target.value as "all" | AdminGatewayJobStatus);
                setPage(1);
              }}
            >
              <option value="all">All statuses</option>
              <option value="queued">Queued</option>
              <option value="running">Running</option>
              <option value="succeeded">Succeeded</option>
              <option value="failed">Failed</option>
              <option value="cancelled">Cancelled</option>
            </select>
          </label>
        </div>
        {error ? (
          <div className="admin-table-empty" role="status">Gateway jobs are unavailable because the audit request failed.</div>
        ) : loading && !audit ? (
          <div className="admin-table-empty" role="status">Loading gateway jobs…</div>
        ) : audit?.jobs.length ? (
          <>
            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Classification</th>
                    <th>Job</th>
                    <th>Registration / peer</th>
                    <th>Job status</th>
                    <th>Timestamps</th>
                  </tr>
                </thead>
                <tbody>
                  {audit.jobs.map((job) => (
                    <tr key={job.jobId}>
                      <td>
                        <span className={`admin-status-pill admin-status-pill--${gatewayAuditPillVariant(job.category)}`}>
                          {gatewayAuditCategoryLabel(job.category)}
                        </span>
                        {job.issues.length > 0 && <small>{job.issues.join(", ").replace(/_/g, " ")}</small>}
                      </td>
                      <td>
                        <strong>{job.operation}</strong>
                        <small>{job.jobId}</small>
                        <small>Gateway {job.gatewayId} · router {job.routerIdentity}</small>
                      </td>
                      <td>
                        {job.registration ? (
                          <>
                            <strong>{job.registration.tunnelAddress ?? "No tunnel address"}</strong>
                            <small>Registration: {job.registration.status ?? "unknown"} · {job.registration.active === null ? "active state unknown" : job.registration.active ? "active" : "inactive"}</small>
                            <small>Peer: {job.registration.provisioningStatus ?? "unknown"}</small>
                            <small>Address reserved: {job.registration.tunnelAddressReserved === null ? "unknown" : job.registration.tunnelAddressReserved ? "yes" : "no"}</small>
                            <small>Registered: {formatGatewayAuditDate(job.registration.registeredAt)}</small>
                            <small>Last handshake: {formatGatewayAuditDate(job.registration.lastHandshakeAt)}</small>
                          </>
                        ) : <strong>No matching registration</strong>}
                      </td>
                      <td>
                        <span className={`admin-status-pill admin-status-pill--${gatewayAuditPillVariant(job.category)}`}>
                          {job.status}
                        </span>
                        <small>{job.active ? "Active job" : "Inactive job"} · {job.attempts} attempt(s)</small>
                        {job.errorCode && <small>Error: {job.errorCode}</small>}
                      </td>
                      <td>
                        <small>Created: {formatGatewayAuditDate(job.createdAt)}</small>
                        <small>Updated: {formatGatewayAuditDate(job.updatedAt)}</small>
                        <small>Completed: {formatGatewayAuditDate(job.completedAt)}</small>
                        {job.leaseExpiresAt && <small>Lease: {formatGatewayAuditDate(job.leaseExpiresAt)}</small>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="admin-page-heading">
              <span>Page {page} of {jobPageCount} · {audit.pagination.total} jobs</span>
              <div>
                <button className="admin-secondary-button" type="button" disabled={page <= 1 || loading} onClick={() => setPage((current) => current - 1)}>Previous</button>
                <button className="admin-secondary-button" type="button" disabled={page >= jobPageCount || loading} onClick={() => setPage((current) => current + 1)}>Next</button>
              </div>
            </div>
          </>
        ) : (
          <div className="admin-table-empty">No gateway jobs match this status filter.</div>
        )}
      </section>

      <section className="admin-panel">
        <div className="admin-panel-heading">
          <h2>Registration state audit</h2>
          <span>Registration rows with their latest gateway job reference</span>
        </div>
        {error ? (
          <div className="admin-table-empty" role="status">Registration audit is unavailable because the audit request failed.</div>
        ) : loading && !audit ? (
          <div className="admin-table-empty" role="status">Loading registration state…</div>
        ) : audit?.registrationAudit.records.length ? (
          <>
            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Registration</th>
                    <th>State</th>
                    <th>Peer / tunnel</th>
                    <th>Referenced job</th>
                    <th>Consistency / timestamps</th>
                  </tr>
                </thead>
                <tbody>
                  {audit.registrationAudit.records.map(({ registration, job, category, consistency, issues }) => (
                    <tr key={registration.id}>
                      <td>
                        <strong>{registration.routerIdentity ?? registration.id}</strong>
                        <small>Gateway {registration.gatewayId ?? "unknown"} · router {registration.routerId}</small>
                      </td>
                      <td>
                        <span className={`admin-status-pill admin-status-pill--${gatewayAuditPillVariant(category)}`}>
                          {gatewayAuditCategoryLabel(category)}
                        </span>
                        <small>Registration: {registration.status ?? "unknown"} · {registration.active === null ? "active state unknown" : registration.active ? "active" : "inactive"}</small>
                      </td>
                      <td>
                        <strong>{registration.tunnelAddress ?? "No tunnel address"}</strong>
                        <small>Peer: {registration.provisioningStatus ?? "unknown"}</small>
                        <small>Address reserved: {registration.tunnelAddressReserved === null ? "unknown" : registration.tunnelAddressReserved ? "yes" : "no"}</small>
                      </td>
                      <td>
                        {job ? <><strong>{job.operation} · {job.status}</strong><small>{job.jobId}</small></> : <strong>No linked job</strong>}
                      </td>
                      <td>
                        <span className={`admin-status-pill admin-status-pill--${consistency === "consistent" ? "active" : "inactive"}`}>{consistency}</span>
                        {issues.length > 0 && <small>{issues.join(", ").replace(/_/g, " ")}</small>}
                        <small>Registered: {formatGatewayAuditDate(registration.registeredAt)}</small>
                        <small>Last handshake: {formatGatewayAuditDate(registration.lastHandshakeAt)}</small>
                        <small>Updated: {formatGatewayAuditDate(registration.updatedAt)}</small>
                        <small>Job completed: {formatGatewayAuditDate(job?.completedAt)}</small>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="admin-page-heading">
              <span>Page {registrationPage} of {registrationPageCount} · {audit.registrationAudit.pagination.total} registrations</span>
              <div>
                <button className="admin-secondary-button" type="button" disabled={registrationPage <= 1 || loading} onClick={() => setRegistrationPage((current) => current - 1)}>Previous</button>
                <button className="admin-secondary-button" type="button" disabled={registrationPage >= registrationPageCount || loading} onClick={() => setRegistrationPage((current) => current + 1)}>Next</button>
              </div>
            </div>
          </>
        ) : (
          <div className="admin-table-empty">No gateway registrations are recorded.</div>
        )}
      </section>
    </div>
  );
}

function LocalDataTable({ headers, rows }: { headers: string[]; rows: string[][] }) {
  if (rows.length === 0) return <p className="admin-table-empty">No local records yet.</p>;
  return (
    <div className="admin-table-wrap">
      <table className="admin-table">
        <thead><tr>{headers.map((header) => <th key={header}>{header}</th>)}</tr></thead>
        <tbody>{rows.map((row, index) => <tr key={`${row[0]}-${index}`}>{row.map((cell, cellIndex) => <td key={`${cellIndex}-${cell}`}>{cell}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

function LocalAdminPage({ admin }: { admin: AdminIdentity }) {
  const { pathname } = useLocation();
  const feature = flatAdminNavigation.find((item) => item.to === pathname)?.label ?? "Administration";
  const [workspace, setWorkspace] = useState<LocalWorkspace | null>(null);
  const [packages, setPackages] = useState<AdminPackage[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [copiedCredential, setCopiedCredential] = useState<string | null>(null);
  const [copiedVoucherCode, setCopiedVoucherCode] = useState<string | null>(null);
  const [createdVoucherCredentials, setCreatedVoucherCredentials] = useState<Array<{ username: string; password: string; packageName: string }>>([]);
  const [busy, setBusy] = useState(false);
  const [localMode, setLocalMode] = useState<boolean | null>(null);
  const canManage = admin.role !== "support";
  const owner = admin.role === "owner";

  const refresh = useCallback(async () => {
    setError(null);
    try {
      setWorkspace(await getLocalWorkspace());
      if (pathname === "/admin/vouchers") setPackages(await getAdminPackages());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load local admin data.");
    }
  }, [pathname]);

  useEffect(() => {
    let active = true;
    isLocalSimulationEnabled()
      .then((enabled) => {
        if (!active) return;
        setLocalMode(enabled);
        if (enabled) void refresh();
      })
      .catch((cause) => {
        if (active) setError(cause instanceof Error ? cause.message : "Unable to load the workspace mode.");
      });
    return () => { active = false; };
  }, [refresh]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const values = new FormData(formElement);
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      if (pathname === "/admin/vouchers") {
        const created = await createLocalVouchers(
          String(values.get("packageId")),
          Number(values.get("count")),
        );
        setCreatedVoucherCredentials(created);
        setMessage(`Created ${created.length} voucher login${created.length === 1 ? "" : "s"}. Save the passwords now; they will not be shown again.`);
      } else if (pathname === "/admin/promotions") {
        await createLocalPromotion(String(values.get("code")), Number(values.get("percentOff")));
        setMessage("Local promotion created.");
      } else if (pathname === "/admin/staff") {
        await createLocalStaff(
          String(values.get("email")),
          String(values.get("password")),
          String(values.get("role")) === "support" ? "support" : "administrator",
        );
        setMessage("Local staff account created.");
      } else if (pathname === "/admin/settings") {
        await updateLocalSettings({
          support: {
            phone: String(values.get("phone") ?? "").trim(),
            hours: String(values.get("hours") ?? "").trim(),
          },
        });
        setMessage("Local site settings saved.");
      }
      formElement.reset();
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to save local changes.");
    } finally {
      setBusy(false);
    }
  }

  async function handleDisable(action: () => Promise<void>, label: string) {
    setError(null);
    setMessage(null);
    try {
      await action();
      setMessage(`${label} disabled.`);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : `Unable to disable ${label.toLowerCase()}.`);
    }
  }

  async function handleCopyCredential(value: string, label: string) {
    setError(null);
    setMessage(null);
    try {
      await copyTextToClipboard(value);
      setCopiedCredential(label);
      setMessage(`${label} copied.`);
      window.setTimeout(() => {
        setCopiedCredential((current) => current === label ? null : current);
      }, 2000);
    } catch {
      setError(`Could not copy ${label.toLowerCase()}. Check clipboard permissions and try again.`);
    }
  }

  async function handleCopyVoucher(username: string) {
    setError(null);
    setMessage(null);
    try {
      await copyTextToClipboard(username);
      setCopiedVoucherCode(username);
      setMessage(`Username ${username} copied.`);
      window.setTimeout(() => {
        setCopiedVoucherCode((current) => current === username ? null : current);
      }, 2000);
    } catch {
      setError("Could not copy the username. Check clipboard permissions and try again.");
    }
  }

  if (localMode === null && !error) return <p className="admin-table-empty" role="status">Checking workspace mode…</p>;
  if (localMode === false) {
    return (
      <section className="admin-panel admin-feature-unavailable">
        <div className="admin-empty-state"><ShieldCheck size={28} /><h2>{feature}</h2><p>This section requires business data or integrations that are not configured in this environment.</p></div>
      </section>
    );
  }
  if (!workspace && !error) return <p className="admin-table-empty" role="status">Loading local data…</p>;

  const data = workspace;
  const formatDate = (value: string | null | undefined) =>
    value ? new Date(value).toLocaleString() : "—";
  let section: ReactNode;

  if (data && pathname === "/admin/connections") {
    section = <>
      <section className="admin-integration-note" role="status"><Network size={20} /><p>These are simulated access grants, not live router connections. {data.network.message}</p></section>
      <LocalDataTable headers={["Customer", "Package", "Status", "Expires"]} rows={data.accounts.map((account) => [account.customerPhone, account.packageName, account.accessStatus, formatDate(account.expiresAt)])} />
    </>;
  } else if (data && pathname === "/admin/customers") {
    section = <LocalDataTable headers={["Phone", "Status", "Purchases", "Active access", "Joined"]} rows={data.customers.map((customer) => [customer.phoneNumber, customer.status, String(customer.purchaseCount), String(customer.activeSessions), formatDate(customer.createdAt)])} />;
  } else if (data && (pathname === "/admin/payments")) {
    section = <>
      <section className="admin-integration-note" role="status"><CreditCard size={20} /><p>Every row is a local simulated purchase. No Paystack transaction or real charge is made.</p></section>
      <LocalDataTable headers={["Reference", "Customer", "Package", "Amount", "Status", "Source", "Date"]} rows={data.transactions.map((transaction) => [transaction.reference, transaction.customerPhone, transaction.packageName, formatPrice(transaction.amountPesewas), transaction.status, transaction.provider, formatDate(transaction.createdAt)])} />
    </>;
  } else if (data && pathname === "/admin/vouchers") {
    section = <>
      {canManage && <form className="admin-panel admin-package-form" onSubmit={handleSubmit}>
        <div className="admin-panel-heading"><h2>Create local vouchers</h2><span>Codes are single-use</span></div>
        <div className="admin-package-form-grid">
          <label>Package<select name="packageId" required>{packages.filter((plan) => plan.enabled).map((plan) => <option key={plan.id} value={plan.id}>{plan.name} · {formatPrice(plan.pricePesewas)}</option>)}</select></label>
          <label>Number of voucher logins<input name="count" type="number" min="1" max="100" defaultValue="1" required /></label>
        </div>
        <button className="admin-primary-button" disabled={busy || packages.length === 0}>{busy ? "Creating…" : "Create voucher logins"}</button>
      </form>}
      {createdVoucherCredentials.length > 0 && <section className="admin-panel voucher-created-panel" aria-live="polite">
        <div className="admin-panel-heading"><h2>New voucher logins</h2><span>{createdVoucherCredentials.length} ready to share</span></div>
        <div className="voucher-created-list">{createdVoucherCredentials.map((voucher) => <div className="voucher-created-item" key={voucher.username}>
          <div><strong>{voucher.packageName}</strong><span>Username: <code>{voucher.username}</code></span><span>Password: <code>{voucher.password}</code></span></div>
          <div className="voucher-credential-actions">
            <button className="admin-table-action-button voucher-copy-button" type="button" onClick={() => void handleCopyCredential(voucher.username, `${voucher.username} username`)}>{copiedCredential === `${voucher.username} username` ? <Check size={14} /> : <Copy size={14} />}{copiedCredential === `${voucher.username} username` ? "Copied" : "Copy username"}</button>
            <button className="admin-table-action-button voucher-copy-button" type="button" onClick={() => void handleCopyCredential(voucher.password, `${voucher.username} password`)}>{copiedCredential === `${voucher.username} password` ? <Check size={14} /> : <Copy size={14} />}{copiedCredential === `${voucher.username} password` ? "Copied" : "Copy password"}</button>
            <button className="admin-table-action-button voucher-copy-button" type="button" onClick={() => void handleCopyCredential(`Username: ${voucher.username}\nPassword: ${voucher.password}`, `${voucher.username} login`)}>{copiedCredential === `${voucher.username} login` ? <Check size={14} /> : <Copy size={14} />}{copiedCredential === `${voucher.username} login` ? "Copied" : "Copy login"}</button>
          </div>
        </div>)}</div>
      </section>}
      <div className="admin-table-wrap"><table className="admin-table">
        <thead><tr><th>Username</th><th>Package</th><th>Status</th><th>Created</th>{canManage && <th>Action</th>}</tr></thead>
        <tbody>{data.vouchers.map((voucher) => <tr key={voucher.code}><td><div className="voucher-code-cell"><code>{voucher.code}</code><button className="admin-table-action-button voucher-copy-button" type="button" aria-label={`Copy username ${voucher.code}`} onClick={() => void handleCopyVoucher(voucher.code)}>{copiedVoucherCode === voucher.code ? <Check size={14} /> : <Copy size={14} />}{copiedVoucherCode === voucher.code ? "Copied" : "Copy"}</button></div></td><td>{voucher.packageName}</td><td>{voucher.disabled ? "Disabled" : voucher.usedAt ? "Redeemed" : "Available"}</td><td>{formatDate(voucher.createdAt)}</td>{canManage && <td>{!voucher.disabled && !voucher.usedAt && <button className="admin-table-action-button" type="button" onClick={() => void handleDisable(() => disableLocalVoucher(voucher.code), "Voucher")}>Disable</button>}</td>}</tr>)}</tbody>
      </table></div>
    </>;
  } else if (data && pathname === "/admin/reports") {
    section = <>
      <div className="admin-metric-grid">
        <article className="admin-metric-card"><span>Test sales today</span><strong>{formatPrice(data.summary.revenueTodayPesewas)}</strong></article>
        <article className="admin-metric-card"><span>Test sales this month</span><strong>{formatPrice(data.summary.revenueMonthPesewas)}</strong></article>
        <article className="admin-metric-card"><span>Test purchases</span><strong>{data.summary.successfulPayments}</strong></article>
        <article className="admin-metric-card"><span>Customers</span><strong>{data.summary.customers}</strong></article>
      </div>
      <LocalDataTable headers={["Date", "Package", "Customer", "Test amount"]} rows={data.transactions.map((transaction) => [formatDate(transaction.createdAt), transaction.packageName, transaction.customerPhone, formatPrice(transaction.amountPesewas)])} />
    </>;
  } else if (data && pathname === "/admin/promotions") {
    section = <>
      {canManage && <form className="admin-panel admin-package-form" onSubmit={handleSubmit}>
        <div className="admin-panel-heading"><h2>Create a local promotion</h2><span>Applied in local test checkout</span></div>
        <div className="admin-package-form-grid">
          <label>Promotion code<input name="code" minLength={3} maxLength={20} pattern="[A-Za-z0-9_-]{3,20}" required /></label>
          <label>Discount (%)<input name="percentOff" type="number" min="1" max="90" required /></label>
        </div>
        <button className="admin-primary-button" disabled={busy}>{busy ? "Saving…" : "Create promotion"}</button>
      </form>}
      <div className="admin-table-wrap"><table className="admin-table">
        <thead><tr><th>Code</th><th>Discount</th><th>Uses</th><th>Status</th>{canManage && <th>Action</th>}</tr></thead>
        <tbody>{data.promotions.map((promotion) => <tr key={promotion.code}><td>{promotion.code}</td><td>{promotion.percentOff}%</td><td>{promotion.redemptions}</td><td>{promotion.disabled ? "Disabled" : "Active"}</td>{canManage && <td>{!promotion.disabled && <button className="admin-table-action-button" type="button" onClick={() => void handleDisable(() => disableLocalPromotion(promotion.code), "Promotion")}>Disable</button>}</td>}</tr>)}</tbody>
      </table></div>
      {data.promotions.length === 0 && <p className="admin-table-empty">Create a code here, then customers can apply it during local test checkout.</p>}
    </>;
  } else if (data && pathname === "/admin/notifications") {
    section = <>
      <section className="admin-integration-note" role="status"><Bell size={20} /><p>This is the local activity feed. No SMS, email, or push notifications are sent.</p></section>
      <LocalDataTable headers={["Activity", "Type", "Reference", "Time"]} rows={data.auditEvents.map((event) => [event.action, event.resourceType, event.resourceId, formatDate(event.createdAt)])} />
    </>;
  } else if (data && pathname === "/admin/staff") {
    section = <>
      {owner && <form className="admin-panel admin-package-form" onSubmit={handleSubmit}>
        <div className="admin-panel-heading"><h2>Add local staff account</h2><span>Development-only</span></div>
        <div className="admin-package-form-grid">
          <label>Email<input name="email" type="email" autoComplete="off" maxLength={254} required /></label>
          <label>Temporary password<input name="password" type="password" minLength={14} maxLength={72} autoComplete="new-password" required /></label>
          <label>Role<select name="role"><option value="administrator">Administrator</option><option value="support">Support (read only)</option></select></label>
        </div>
        <button className="admin-primary-button" disabled={busy}>{busy ? "Creating…" : "Add staff account"}</button>
      </form>}
      <div className="admin-table-wrap"><table className="admin-table">
        <thead><tr><th>Email</th><th>Role</th><th>Status</th>{owner && <th>Action</th>}</tr></thead>
        <tbody>{data.staff.map((staff) => <tr key={staff.id}><td>{staff.email}</td><td>{staff.role}</td><td>{staff.active ? "Active" : "Disabled"}</td>{owner && <td>{staff.active && staff.id !== admin.id && <button className="admin-table-action-button" type="button" onClick={() => void handleDisable(() => disableLocalStaff(staff.id), "Staff account")}>Disable</button>}</td>}</tr>)}</tbody>
      </table></div>
    </>;
  } else if (data && pathname === "/admin/audit-logs") {
    section = <LocalDataTable headers={["Action", "Resource", "Reference", "Actor", "Time"]} rows={data.auditEvents.map((event) => [event.action, event.resourceType, event.resourceId, event.actorId, formatDate(event.createdAt)])} />;
  } else if (data && pathname === "/admin/settings") {
    section = <>
      <section className="admin-integration-note" role="status"><Settings size={20} /><p>Support details are saved locally and shown on the public Support page. Payment and router configuration require real integrations.</p></section>
      <form className="admin-panel admin-package-form" onSubmit={handleSubmit}>
        <div className="admin-panel-heading"><h2>Customer support details</h2></div>
        <div className="admin-package-form-grid">
          <label>Support phone<input name="phone" type="tel" defaultValue={data.settings.support?.phone ?? ""} maxLength={40} /></label>
          <label>Support hours<input name="hours" defaultValue={data.settings.support?.hours ?? ""} maxLength={120} /></label>
        </div>
        {canManage && <button className="admin-primary-button" disabled={busy}>{busy ? "Saving…" : "Save settings"}</button>}
      </form>
    </>;
  } else if (data && pathname === "/admin/ip-bindings") {
    section = <LocalDataTable headers={["Device", "IP Address", "MAC", "Customer", "Assigned", "Status"]} rows={data.ipBindings.map((binding) => [binding.deviceName, binding.ipAddress, binding.macAddress, binding.customerPhone, formatDate(binding.assignedAt), binding.status])} />;
  } else if (data && pathname === "/admin/expired-users") {
    section = <>
      <div className="admin-metric-grid">
        <article className="admin-metric-card"><span>Expired access grants</span><strong>{data.expiredUsers.length}</strong></article>
        <article className="admin-metric-card"><span>Expired vouchers</span><strong>{data.expiredVouchers.length}</strong></article>
      </div>
      <LocalDataTable headers={["Type", "Item", "Package", "Expires", "Status"]} rows={[
        ...data.expiredUsers.map((customer) => ["User", customer.customerPhone, customer.packageName, formatDate(customer.expiresAt), customer.status]),
        ...data.expiredVouchers.map((voucher) => ["Voucher", voucher.code, voucher.packageName, formatDate(voucher.expiresAt), voucher.status]),
      ]} />
    </>;
  } else if (data && pathname === "/admin/routers") {
    section = <LocalDataTable headers={["Router", "IP Address", "Location", "Status", "Uptime"]} rows={data.routers.map((router) => [router.name, router.ipAddress, router.location, router.status, router.uptime])} />;
  } else if (data && pathname === "/admin/access-points") {
    section = <LocalDataTable headers={["Access Point", "SSID", "IP Address", "Channel", "Clients", "Status"]} rows={data.accessPoints.map((point) => [point.name, point.ssid, point.ipAddress, point.channel, String(point.clients), point.status])} />;
  } else if (data && pathname === "/admin/network") {
    section = <section className="admin-integration-note" role="status"><Network size={20} /><p>{data.network.message} Router provisioning requires MikroTik hardware and secure credentials; local simulated purchases cannot enable a physical hotspot.</p></section>;
  } else {
    section = <section className="admin-integration-note" role="status"><ShieldCheck size={20} /><p>This workspace area is limited to local development data. Real payment processing and physical router operations require their live integrations.</p></section>;
  }

  return (
    <div className="admin-local-page">
      <div className="admin-page-heading"><div><h2>{feature}</h2><p>Local development data; no real payments or router access.</p></div></div>
      {error && <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>}
      {message && <p className="admin-feedback" role="status">{message}</p>}
      {section}
    </div>
  );
}

function InfoPage({ page }: { page: "how-it-works" | "support" }) {
  const { t } = useLanguage();
  const [settings, setSettings] = useState<PublicSiteSettings | null>(null);
  const [settingsError, setSettingsError] = useState(false);

  useEffect(() => {
    let active = true;
    fetchSiteSettings()
      .then((result) => {
        if (active) setSettings(result);
      })
      .catch((cause: unknown) => {
        console.error("Unable to load public hotspot settings", cause);
        if (active) setSettingsError(true);
      });

    return () => {
      active = false;
    };
  }, []);

  return (
    <div className="info-page">
      <SiteHeader settings={settings} />
      <main className="info-content">
        <p className="eyebrow"><span /> {page === "how-it-works" ? t("how.eyebrow").toUpperCase() : t("support.eyebrow").toUpperCase()}</p>
        <h1>{page === "how-it-works" ? t("how.title") : t("support.title")}</h1>
        {page === "how-it-works" ? (
          <HowItWorks />
        ) : (
          <>
            <PaymentPanel settings={settings} settingsError={settingsError} />
            <p className="support-intro">{t("support.subtitle")}</p>
            <CustomerMessageForm />
          </>
        )}
        <SiteFooter settings={settings} settingsError={settingsError} />
      </main>
    </div>
  );
}

function CustomerMessageForm() {
  const { t } = useLanguage();
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  async function submitMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSending(true);
    setError(null);
    setSuccess(null);
    try {
      await sendCustomerMessage({ name, phone, message });
      setSuccess(t("support.sent"));
      setName("");
      setPhone("");
      setMessage("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("support.sendError"));
    } finally {
      setSending(false);
    }
  }

  return (
    <section className="customer-message-panel" aria-labelledby="customer-message-title">
      <div className="customer-message-heading">
        <MessageSquare size={22} aria-hidden="true" />
        <div>
          <h2 id="customer-message-title">{t("support.formTitle")}</h2>
          <p>{t("support.subtitle")}</p>
        </div>
      </div>
      {success && <p className="customer-message-success" role="status">{success}</p>}
      {error && <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>}
      <form className="customer-message-form" onSubmit={submitMessage}>
        <label>
          {t("support.nameLabel")}
          <input placeholder={t("support.namePlaceholder")} value={name} onChange={(event) => setName(event.target.value)} maxLength={80} autoComplete="name" required />
        </label>
        <label>
          {t("support.phoneInputLabel")}
          <input placeholder={t("support.phoneInputPlaceholder")} value={phone} onChange={(event) => setPhone(event.target.value)} type="tel" maxLength={32} autoComplete="tel" required />
        </label>
        <label>
          {t("support.messageLabel")}
          <textarea placeholder={t("support.messagePlaceholder")} value={message} onChange={(event) => setMessage(event.target.value)} minLength={5} maxLength={1500} rows={5} required />
        </label>
        <button className="purchase-button" type="submit" disabled={sending}>
          {sending ? t("support.sending") : t("support.send")}
        </button>
      </form>
    </section>
  );
}

function PaymentReturnPage() {
  const { t } = useLanguage();
  const { search } = useLocation();
  const reference = new URLSearchParams(search).get("reference")?.trim() ?? "";
  const [status, setStatus] = useState<PaymentStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [autoConnectMessage, setAutoConnectMessage] = useState<string | null>(null);
  const attemptedAutoConnectReference = useRef<string | null>(null);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;

    async function poll() {
      if (!reference) {
        setError(t("return.missingRefBody"));
        return;
      }
      try {
        const result = await fetchPaymentStatus(reference);
        if (!active) return;
        setStatus(result);
        attempts += 1;
        const complete =
          result.status === "failed" ||
          result.status === "cancelled" ||
          (result.status === "success" &&
            result.activationStatus !== "pending" &&
            result.smsStatus !== "pending");
        if (!complete && attempts < 10) {
          timer = setTimeout(() => void poll(), 3000);
        }
      } catch (cause) {
        if (!active) return;
        setError(cause instanceof Error ? cause.message : t("return.errorBody"));
      }
    }

    void poll();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [reference, t]);

  useEffect(() => {
    if (
      status?.status !== "success" ||
      status.activationStatus !== "active" ||
      attemptedAutoConnectReference.current === reference
    ) {
      return;
    }

    attemptedAutoConnectReference.current = reference;
    const context = loadMikroTikLoginContext();
    let token: string | null = null;
    try {
      token = window.sessionStorage.getItem(autoConnectTokenKey);
    } catch {
      token = null;
    }
    if (!context || !token || !/^[a-f0-9]{64}$/i.test(token)) {
      setAutoConnectMessage(t("return.autoConnectUnavailable"));
      return;
    }

    const loginContext: MikroTikLoginContext = context;
    const autoConnectToken = token;
    let active = true;
    setAutoConnectMessage(t("return.autoConnectPending"));
    async function connect() {
      try {
        const credentials = await exchangeAutoConnectToken(
          reference,
          autoConnectToken,
          loginContext.chapId,
          loginContext.chapChallenge,
        );
        if (!active) return;
        try {
          window.sessionStorage.removeItem(autoConnectTokenKey);
          window.sessionStorage.removeItem(hotspotLoginContextKey);
        } catch {
          // The server consumes the token regardless of local storage availability.
        }
        submitMikroTikLogin(loginContext, credentials);
      } catch (cause) {
        if (!active) return;
        console.error(
          "Automatic hotspot sign-in failed.",
          cause instanceof Error ? cause.name : "UnknownError",
        );
        try {
          window.sessionStorage.removeItem(autoConnectTokenKey);
          window.sessionStorage.removeItem(hotspotLoginContextKey);
        } catch {
          // Session storage cleanup is best-effort; the token is one-time on the server.
        }
        setAutoConnectMessage(t("return.autoConnectUnavailable"));
      }
    }

    void connect();
    return () => {
      active = false;
    };
  }, [reference, status?.status, status?.activationStatus, t]);

  let message = t("return.loadingBody");
  if (error) message = error;
  else if (status?.status === "success" && status.activationStatus === "active") {
    message = `${t("return.successActiveBody")} (${status.packageName})`;
  } else if (status?.status === "success" && status.activationStatus === "failed") {
    message = t("return.successFailedBody");
  } else if (status?.status === "success") {
    message = t("return.successPendingBody");
  } else if (status?.status === "failed") {
    message = t("return.failedBody");
  } else if (status?.status === "cancelled") {
    message = t("return.cancelledBody");
  } else if (status?.status === "pending") {
    message = t("return.pendingBody");
  }
  const smsMessage = status?.smsStatus === "sent"
    ? t("return.smsSent")
    : status?.smsStatus === "failed"
      ? t("return.smsFailed")
      : status?.smsStatus === "not_configured"
        ? t("return.smsNotConfigured")
        : status?.smsStatus === "pending" && status?.status === "success"
          ? t("return.smsPending")
          : null;

  return (
    <div className="info-page">
      <SiteHeader />
      <main className="info-content">
        <p className="eyebrow"><span /> {t("return.eyebrow").toUpperCase()}</p>
        <h1>
          {error
            ? t("return.errorTitle")
            : status?.status === "success"
              ? t("return.successTitle")
              : status?.status === "failed"
                ? t("return.failedTitle")
                : status?.status === "cancelled"
                  ? t("return.cancelledTitle")
                  : t("return.pendingTitle")}
        </h1>
        <p role={error ? "alert" : "status"}>{message}</p>
        {autoConnectMessage && <p role="status">{autoConnectMessage}</p>}
        {smsMessage && <p role={status?.smsStatus === "failed" ? "alert" : "status"}>{smsMessage}</p>}
        {status?.reference && <p>{t("receipt.reference")}: <code>{status.reference}</code></p>}
        <Link className="purchase-button" to="/">{t("return.backHome")}</Link>
      </main>
    </div>
  );
}

function HomePage() {
  const { t } = useLanguage();
  const { search } = useLocation();
  const [previewSettings] = useState<PublicSiteSettings | null>(() => readPortalPreviewSettings());
  const [packages, setPackages] = useState<HotspotPackage[]>([]);
  const [settings, setSettings] = useState<PublicSiteSettings | null>(previewSettings);
  const [localMode, setLocalMode] = useState(false);
  const [hotspotLoginContext, setHotspotLoginContext] = useState<MikroTikLoginContext | null>(null);
  const [packagesLoading, setPackagesLoading] = useState(true);
  const [packagesError, setPackagesError] = useState<string | null>(null);
  const [selectedPackage, setSelectedPackage] = useState<HotspotPackage | null>(null);

  useEffect(() => {
    const context = parseMikroTikLoginContext(search);
    if (!context) {
      setHotspotLoginContext(null);
      return;
    }
    try {
      window.sessionStorage.setItem(hotspotLoginContextKey, JSON.stringify(context));
      setHotspotLoginContext(context);
    } catch {
      setHotspotLoginContext(null);
    }
  }, [search]);

  useEffect(() => {
    let active = true;

    isLocalSimulationEnabled()
      .then((enabled) => {
        if (active) setLocalMode(enabled);
      })
      .catch((cause) => {
        console.warn("Unable to determine local checkout availability.", cause);
      });

    fetchPackages()
      .then((result) => {
        if (active) setPackages(result);
      })
      .catch((cause: unknown) => {
        if (active) {
          console.error("Unable to load public hotspot packages", cause);
          setPackagesError("Packages are temporarily unavailable. Please try again later.");
        }
      })
      .finally(() => {
        if (active) setPackagesLoading(false);
      });

    if (!previewSettings) {
      fetchSiteSettings()
        .then((result) => {
          if (active) setSettings(result);
        })
        .catch((cause: unknown) => {
          console.error("Unable to load public hotspot settings", cause);
        });
    }

    return () => {
      active = false;
    };
  }, [previewSettings]);

  const heroImage = safeImageUrl(settings?.images?.heroUrl, defaultImages.hero);
  const packagesImage = safeImageUrl(settings?.images?.packagesUrl, defaultImages.packages);
  const layout = settings?.layout ?? defaultPortalLayout;
  const portalSections: Record<PortalSectionName, ReactNode> = {
    hero: <Hero title={settings?.heroTitle} message={settings?.portalMessage} />,
    advertisements: (
      <AdvertisementsSection
        advertisements={settings?.advertisements ?? []}
        rotationSeconds={settings?.advertScrollDurationSeconds ?? 5}
      />
    ),
    packages: settings?.packageDisplayEnabled === false ? (
      <section className="portal-packages-hidden" aria-label={t("nav.packages")}>
        {t("packages.disabled")}
      </section>
    ) : (
      <PackagesSection
        imageUrl={packagesImage}
        packages={packages}
        loading={packagesLoading}
        error={packagesError}
        onPurchase={setSelectedPackage}
      />
    ),
  };

  return (
    <div className="home-shell">
      {previewSettings && (
        <div className="portal-preview-banner" role="status">
          {t("hero.previewMessage")}
        </div>
      )}
      <SiteHeader settings={settings} />
      <main
        className="home-main"
        data-hero-alignment={layout.heroAlignment}
        data-hero-height={layout.heroHeight}
        data-advert-position={layout.advertPosition}
        data-advert-size={layout.advertSize}
        data-package-columns={layout.packageColumns}
        data-portal-theme={layout.theme}
        data-typography={layout.typography}
        style={{ backgroundImage: `url("${heroImage}")` }}
      >
        {portalSectionsByOrder[layout.sectionOrder].map((section) => (
          <Fragment key={section}>{portalSections[section]}</Fragment>
        ))}
      </main>
      <PurchaseNotice
        plan={selectedPackage}
        onClose={() => setSelectedPackage(null)}
        localMode={localMode}
        hotspotLoginContext={hotspotLoginContext}
      />
    </div>
  );
}

function ScrollToTop() {
  const { pathname } = useLocation();

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);

  return null;
}

export default function App() {
  const [defaultLanguage, setDefaultLanguage] = useState<"en" | "fr" | undefined>(undefined);

  useEffect(() => {
    fetchSiteSettings()
      .then((settings) => {
        if (settings.defaultLanguage === "fr" || settings.defaultLanguage === "en") {
          setDefaultLanguage(settings.defaultLanguage);
        }
      })
      .catch(() => {});
  }, []);

  return (
    <LanguageProvider defaultLanguage={defaultLanguage}>
      <AdminAuthProvider>
        <ScrollToTop />
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/how-it-works" element={<InfoPage page="how-it-works" />} />
          <Route path="/support" element={<InfoPage page="support" />} />
          <Route path="/payment/return" element={<PaymentReturnPage />} />
          <Route path="/login" element={<CustomerLoginPage />} />
          <Route path="/hotspot-login" element={<LoginPage />} />
          <Route path="/portal/*" element={<CustomerPortalPage />} />
          <Route path="/admin/login" element={<AdminLoginPage />} />
          <Route path="/admin/*" element={<AdminRoot />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </AdminAuthProvider>
    </LanguageProvider>
  );
}
