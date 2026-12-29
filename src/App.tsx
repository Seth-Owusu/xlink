import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  Activity,
  ArrowRight,
  BarChart3,
  Bell,
  CalendarDays,
  Check,
  ChevronRight,
  Clock3,
  Copy,
  CreditCard,
  Eye,
  EyeOff,
  FileText,
  Headphones,
  LayoutDashboard,
  LogIn,
  LogOut,
  Menu,
  MessageSquare,
  Moon,
  Network,
  Package,
  Plus,
  Router as RouterIcon,
  Send,
  Settings,
  ShieldCheck,
  Smartphone,
  Sun,
  Ticket,
  Users,
  Wifi,
  X,
} from "lucide-react";
import { Link, Navigate, NavLink, Outlet, Route, Routes, useLocation, useNavigate, useParams } from "react-router-dom";
import { AdminLiveMonitor } from "./LiveNetworkMonitor";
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
  claimAdminRouterApiCredentialHandoff,
  createAdminPackage,
  createAdminRouter,
  createAdminRouterEnrollment,
  createAdminRouterInstallationScript,
  type ClaimedRouterApiCredentials,
  disableAdminRouter,
  disableAdminPackage,
  getAdminDashboard,
  getAdminGatewayOperationsAudit,
  getAdminCustomers,
  getAdminConnections,
  getAdminTransactions,
  getAdminVouchers,
  getAdminReports,
  getAdminAudit,
  getAdminStaff,
  getAdminNotifications,
  getAdminNetwork,
  getAdminSettings,
  reconcileAdminRouterOperation,
  retryAdminActivation,
  disconnectAdminConnection,
  extendAdminConnection,
  blockAdminConnection,
  createAdminStaff,
  updateAdminStaff,
  deleteAdminStaff,
  generateAdminVouchers,
  disableAdminVoucher,
  updateAdminSettings,
  markAdminNotificationRead,
  deleteAdminNotification,
  getAdminCustomerMessages,
  markAdminCustomerMessageRead,
  getAdminRouters,
  getAdminPackages,
  getAdminGatewayReadiness,
  getAdminGatewayRegistrations,
  getAdminRouterEnrollment,
  getAdminRouterGatewayRegistration,
  getAdminRouterOnboardingStatus,
  provisionAdminRouterGateway,
  registerAdminRouterGateway,
  revokeAdminRouterGateway,
  getCurrentAdmin,
  loginAdmin,
  logoutAdmin,
  updateAdminRouter,
  updateAdminPackage,
  revokeAdminRouterEnrollment,
} from "./adminApi";
import type {
  AdminGatewayRevocation,
  AdminGatewayReadiness,
  AdminGatewayRegistration,
  AdminGatewayOperationsAudit,
  AdminGatewayJobStatus,
  AdminIdentity,
  AdminPackage,
  AdminRouter,
  AdminRouterEnrollment,
  AdminRouterInstallationScript,
  AdminRouterInput,
  AdminRouterMapping,
  AdminRouterOnboardingStatus,
  RouterOnboardingMode,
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
  getLocalCustomerAccess,
  getLocalWorkspace,
  isLocalSimulationEnabled,
  updateLocalSettings,
} from "./localApi";
import type { LocalPurchaseResult, LocalWorkspace } from "./localApi";
import type { HotspotPackage, PortalLayout, PublicSiteSettings } from "./types";
import type { PaymentStatus } from "./api";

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
const portalPreviewWidths = { desktop: 1280, tablet: 768, phone: 390 } as const;
type PortalPreviewSize = keyof typeof portalPreviewWidths;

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

  return (
    <header className="site-header">
      <div className="header-inner">
        <Brand
          name={settings?.portalName?.trim() || undefined}
          logoUrl={safeImageUrl(settings?.logoUrl, "")}
        />
        <button
          className="menu-toggle"
          type="button"
          aria-label={menuOpen ? "Close navigation" : "Open navigation"}
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((open) => !open)}
        >
          {menuOpen ? <X size={21} strokeWidth={1.7} /> : <Menu size={21} strokeWidth={1.7} />}
        </button>
        <nav className={`main-nav${menuOpen ? " main-nav--open" : ""}`} aria-label="Main navigation">
          <Link className={`nav-link${pathname === "/" ? " nav-link--active" : ""}`} to="/" onClick={() => setMenuOpen(false)}>
            Home
          </Link>
          <Link className="nav-link" to="/#packages" onClick={() => setMenuOpen(false)}>
            Packages
          </Link>
          <Link className={`nav-link${pathname === "/how-it-works" ? " nav-link--active" : ""}`} to="/how-it-works" onClick={() => setMenuOpen(false)}>
            How It Works
          </Link>
          <Link className={`nav-link${pathname === "/support" ? " nav-link--active" : ""}`} to="/support" onClick={() => setMenuOpen(false)}>
            Support
          </Link>
          <Link className="login-link" to="/login" onClick={() => setMenuOpen(false)}>
            <LogIn size={18} strokeWidth={1.8} />
            Login
          </Link>
        </nav>
      </div>
    </header>
  );
}

function downloadCsv(filename: string, headers: string[], rows: Array<Array<unknown>>) {
  const escape = (value: unknown) => `"${String(value ?? "").split('"').join('""')}"`;
  const csv = [headers, ...rows].map((row) => row.map(escape).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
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
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function copyCode() {
    setError(null);
    try {
      await copyTextToClipboard(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("Could not copy the code. Check clipboard permissions and try again.");
    }
  }

  return (
    <div className="customer-code-copy">
      <strong>{label}</strong>
      <code>{value}</code>
      <button type="button" className="customer-copy-button" onClick={() => void copyCode()}>
        {copied ? <Check size={15} /> : <Copy size={15} />}
        {copied ? "Copied" : `Copy ${label.toLowerCase()}`}
      </button>
      {error && <span className="customer-code-copy-error" role="alert">{error}</span>}
    </div>
  );
}

function CopyableLogin({ username, password }: { username: string; password: string }) {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function copyLogin() {
    setError(null);
    try {
      await copyTextToClipboard(`Username: ${username}\nPassword: ${password}`);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("Could not copy the login. Select the username and password to copy them manually.");
    }
  }

  return (
    <div className="customer-login-copy">
      <button type="button" className="customer-copy-button" onClick={() => void copyLogin()}>
        {copied ? <Check size={15} /> : <Copy size={15} />}
        {copied ? "Login copied" : "Copy username and password"}
      </button>
      {error && <span className="customer-code-copy-error" role="alert">{error}</span>}
    </div>
  );
}

function Hero({ title, message }: { title?: string; message?: string }) {
  return (
    <section className="hero" id="home" aria-label="Xlink Hotspot">
      <div className="page-width hero-content">
        <h1>{title?.trim() || "Stay Connected for Less."}</h1>
        {message?.trim() && <p className="hero-description">{message}</p>}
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
  const [activeIndex, setActiveIndex] = useState(0);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;

  useEffect(() => {
    if (
      paused ||
      advertisements.length < 2 ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) return;
    const timer = window.setInterval(() => {
      setActiveIndex((index) => (index + 1) % advertisements.length);
    }, rotationSeconds * 1000);
    return () => window.clearInterval(timer);
  }, [advertisements.length, paused, rotationSeconds]);

  if (!advertisements.length) return null;
  const index = activeIndex % advertisements.length;
  const advert = advertisements[index];
  const imageUrl = safeImageUrl(advert.imageUrl, "");
  const content = (
    <article className="portal-advert-card" key={advert.id}>
      {imageUrl && <img src={imageUrl} alt="" />}
      <div>
        <h2>{advert.title}</h2>
        {advert.description && <p>{advert.description}</p>}
      </div>
    </article>
  );

  return (
    <section
      className="portal-advertisements"
      aria-label="Sponsored offers"
      aria-roledescription="carousel"
      role="region"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(event) => {
        const relatedTarget = event.relatedTarget;
        if (!(relatedTarget instanceof Node) || !event.currentTarget.contains(relatedTarget)) {
          setFocused(false);
        }
      }}
    >
      <div className="portal-advertisement-grid">
        {advert.linkUrl ? (
          <a className="portal-advert-link" href={advert.linkUrl} rel="noopener noreferrer" target="_blank">
            {content}
          </a>
        ) : content}
        {advertisements.length > 1 && (
          <div className="portal-advert-controls">
            <button
              type="button"
              aria-label="Previous advert"
              onClick={() => setActiveIndex((index - 1 + advertisements.length) % advertisements.length)}
            >
              <ChevronRight size={18} aria-hidden="true" />
            </button>
            <span>{index + 1} of {advertisements.length}</span>
            <button
              type="button"
              aria-label="Next advert"
              onClick={() => setActiveIndex((index + 1) % advertisements.length)}
            >
              <ChevronRight size={18} aria-hidden="true" />
            </button>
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

function formatValidity(hours: number): string {
  return `${hours} ${hours === 1 ? "hour" : "hours"}`;
}

function PackageCard({
  plan,
  onPurchase,
}: {
  plan: HotspotPackage;
  onPurchase: (plan: HotspotPackage) => void;
}) {
  const benefits = plan.benefits ?? [];

  return (
    <article className="package-card">
      <div className="package-card-content">
        <div className="package-icon"><CalendarDays size={23} aria-hidden="true" /></div>
        <h3>{plan.name}</h3>
        {plan.description?.trim() && (
          <p className="package-description">{plan.description}</p>
        )}
        <p className="package-price">{formatPrice(plan.pricePesewas)}</p>
        <p className="package-validity">
          <Clock3 size={18} aria-hidden="true" />
          {formatValidity(plan.validityHours)} validity
        </p>
        {benefits.length > 0 && (
          <ul className="package-benefits">
            {benefits.map((benefit) => (
              <li key={benefit}><Check size={17} aria-hidden="true" />{benefit}</li>
            ))}
          </ul>
        )}
        <button
          aria-label={`Buy ${plan.name}`}
          className="purchase-button"
          type="button"
          onClick={() => onPurchase(plan)}
        >
          <span className="purchase-label">Buy {plan.name}</span>
          <span className="purchase-short-label" aria-hidden="true">Buy</span>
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
          <p className="eyebrow"><span /> CHOOSE YOUR PACKAGE</p>
          <h2>Stay Connected</h2>
          <p>Choose the package duration that works for you.</p>
        </div>

        {loading ? (
          <div className="packages-message" role="status">Loading available packages…</div>
        ) : error ? (
          <div className="packages-message packages-message--error" role="alert">
            {error}
          </div>
        ) : packages.length === 0 ? (
          <div className="packages-message" role="status">
            No Wi-Fi packages are available right now. Please check back soon.
          </div>
        ) : (
          <div
            aria-label="Available Wi-Fi packages"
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
          Package prices and validity are shown as configured.
        </p>
      </div>
    </section>
  );
}

function HowItWorks() {
  return (
    <section className="how-section" id="how-it-works">
      <div className="page-width">
        <div className="how-heading">
          <p className="eyebrow"><span /> GET ONLINE IN THREE STEPS</p>
          <h2>Simple from start to finish.</h2>
        </div>
        <div className="steps-grid">
          <article className="step-card">
            <span className="step-number">01</span>
            <h3>Choose a package</h3>
            <p>Select the plan that fits your day, your week, and your budget.</p>
          </article>
          <article className="step-card">
            <span className="step-number">02</span>
            <h3>Pay securely</h3>
            <p>Complete payment through the channels enabled for Xlink Hotspot.</p>
          </article>
          <article className="step-card">
            <span className="step-number">03</span>
            <h3>Connect and go</h3>
            <p>Once payment is verified, follow the connection instructions to get online.</p>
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
  const methods = settings?.paymentMethods?.filter((method) => method.trim()) ?? [];

  return (
    <section className="payment-panel page-width" aria-label="Payment information">
      <div className="payment-methods">
        <Smartphone className="payment-icon" size={35} aria-hidden="true" />
        <div>
          <h3>Payment methods</h3>
          {methods.length ? (
            <p>{methods.join("  ·  ")}</p>
          ) : settingsError ? (
            <p className="muted-copy">Payment availability could not be loaded.</p>
          ) : (
            <p className="muted-copy">Available channels will appear here when enabled.</p>
          )}
        </div>
      </div>
      <div className="payment-security">
        <ShieldCheck size={35} aria-hidden="true" />
        <div>
          <h3>Secure checkout</h3>
          <p className="muted-copy">Payment provider details appear at checkout when available.</p>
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
  const phone = settings?.support?.phone?.trim();
  const hours = settings?.support?.hours?.trim();

  return (
    <footer className="site-footer" id="support">
      <div className="page-width">
        <div className="footer-main">
          <div className="footer-brand">
            <Brand compact />
            <p>Better Connection. A Brighter You.</p>
          </div>
          <div className="footer-support">
            <Headphones size={27} aria-hidden="true" />
            <div>
              <h3>Need help?</h3>
              <p>
                {phone
                  ? <a href={`tel:${phone}`}>{phone}</a>
                  : settingsError
                    ? "Support details could not be loaded."
                    : "Support contact will be listed here."}
              </p>
              {hours && <p>{hours}</p>}
            </div>
          </div>
          <div className="footer-connect">
            <Wifi size={30} aria-hidden="true" />
            <p>Stay connected<br />wherever you are.</p>
          </div>
        </div>
        <div className="footer-bottom">
          <span>© {new Date().getFullYear()} Xlink Hotspot</span>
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
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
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
      ));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to complete local test checkout.");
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
        email,
        ...(autoConnectToken ? { autoConnectToken } : {}),
      });
      window.location.assign(checkout.authorizationUrl);
    } catch (cause) {
      window.sessionStorage.removeItem(autoConnectTokenKey);
      setError(cause instanceof Error ? cause.message : "Unable to start secure checkout.");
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
        <button className="modal-close" type="button" aria-label="Close" onClick={onClose}>
          <X size={20} />
        </button>
        <div className="package-icon"><CalendarDays size={23} aria-hidden="true" /></div>
        <p className="eyebrow">{purchase ? "LOCAL TEST PURCHASE" : "PACKAGE SELECTED"}</p>
        <h2 id="purchase-notice-title">{purchase?.packageName ?? selectedPlan.name}</h2>
        <p className="notice-price">{formatPrice(purchase?.amountPesewas ?? selectedPlan.pricePesewas)} <span>· {formatValidity(selectedPlan.validityHours)}</span></p>
        {purchase ? (
          <div className="local-purchase-result" role="status">
            <p>Your local test purchase is complete. No real payment was taken and no router was contacted.</p>
            <p>Use these to log in to Wi-Fi:</p>
            <CopyableCredential label="Username" value={purchase.username} />
            <CopyableCredential label="Password" value={purchase.password} />
            <CopyableLogin username={purchase.username} password={purchase.password} />
            <p>Phone: {purchase.phoneNumber}</p>
            <p>Reference: {purchase.reference}</p>
            <p>Expires: {new Date(purchase.expiresAt).toLocaleString()}</p>
            <Link to="/login" onClick={onClose}>View access</Link>
            <button className="purchase-button" type="button" onClick={onClose}>Done</button>
          </div>
        ) : localMode ? (
          <form className="local-checkout-form" onSubmit={handlePurchase}>
            <p className="notice-copy">Local test mode only. No real money is charged and no router is contacted.</p>
            <label>Mobile Money number to pay with<input type="tel" autoComplete="tel" placeholder="024 123 4567" value={phone} onChange={(event) => setPhone(event.target.value)} required /></label>
            <label className="purchase-gift-toggle"><input type="checkbox" checked={buyingForSomeoneElse} onChange={(event) => setBuyingForSomeoneElse(event.target.checked)} /> I’m buying this package for someone else</label>
            {buyingForSomeoneElse && <label>Recipient’s mobile number<input type="tel" autoComplete="tel" placeholder="024 123 4567" value={recipientPhone} onChange={(event) => setRecipientPhone(event.target.value)} required /></label>}
            <label>Promotion code (optional)<input value={promotionCode} onChange={(event) => setPromotionCode(event.target.value)} maxLength={20} /></label>
            {error && <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>}
            <button className="purchase-button" type="submit" disabled={saving}>{saving ? "Completing test purchase…" : "Complete test purchase"}</button>
          </form>
        ) : (
          <form className="local-checkout-form" onSubmit={handlePaystackPurchase}>
            <p className="notice-copy">Secure Paystack checkout. Payment is unavailable until hotspot access can be provisioned; no charge will be taken before then.</p>
            <label>Mobile Money number to pay with<input type="tel" autoComplete="tel" placeholder="024 123 4567" value={phone} onChange={(event) => setPhone(event.target.value)} required /></label>
            <label>Email address<input type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} maxLength={254} required /></label>
            <label className="purchase-gift-toggle"><input type="checkbox" checked={buyingForSomeoneElse} onChange={(event) => setBuyingForSomeoneElse(event.target.checked)} /> I’m buying this package for someone else</label>
            {buyingForSomeoneElse && <label>Recipient’s mobile number<input type="tel" autoComplete="tel" placeholder="024 123 4567" value={recipientPhone} onChange={(event) => setRecipientPhone(event.target.value)} required /></label>}
            {error && <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>}
            <button className="purchase-button" type="submit" disabled={saving}>{saving ? "Connecting to checkout…" : "Continue to secure checkout"}</button>
          </form>
        )}
      </section>
    </div>
  );
}

function LoginPage() {
  const [localMode, setLocalMode] = useState(false);
  const [loadingMode, setLoadingMode] = useState(true);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<Array<{ packageName: string; expiresAt: string }>>([]);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    isLocalSimulationEnabled()
      .then(setLocalMode)
      .catch((cause) => setError(cause instanceof Error ? cause.message : "Local service is unavailable."))
      .finally(() => setLoadingMode(false));
  }, []);

  async function handleAccess(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    setAccounts([]);
    try {
      const result = await getLocalCustomerAccess(username, password);
      setAccounts(result.accounts);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to retrieve Wi-Fi access.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="info-page login-page">
      <SiteHeader />
      <main className="unavailable-page">
        <div>
          <p className="eyebrow"><span /> XLINK HOTSPOT</p>
          <h1>{localMode ? "Your Wi-Fi access" : "Customer access"}</h1>
          {loadingMode ? <p role="status">Connecting to Xlink…</p> : localMode ? (
            <section className="customer-access-panel">
              <p className="local-mode-notice">Local test mode. Access is simulated; no physical hotspot router is connected.</p>
              <form className="local-checkout-form" onSubmit={handleAccess}>
                <label>Username<input autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value.toUpperCase())} minLength={8} maxLength={8} pattern="[A-Z0-9]{8}" required /></label>
                <label>Password<input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value.toUpperCase())} minLength={8} maxLength={16} pattern="[A-Z0-9]{8,16}" required /></label>
                <button className="purchase-button" type="submit" disabled={submitting}>{submitting ? "Signing in…" : "Log in"}</button>
                {accounts.length > 0 && <div role="status">{accounts.map((account) => <p key={`${account.packageName}-${account.expiresAt}`}><strong>{account.packageName}</strong> — active until {new Date(account.expiresAt).toLocaleString()}</p>)}</div>}
              </form>
              {error && <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>}
            </section>
          ) : (
            <p>{error ?? "Customer access is unavailable until the service is connected."}</p>
          )}
          <Link className="purchase-button unavailable-back" to="/">Back to home <ArrowRight size={18} /></Link>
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

function statusPillVariant(status: unknown): "active" | "inactive" | "warning" | "info" | "neutral" {
  const s = String(status ?? "").toLowerCase().trim();
  if (["success", "active", "online", "connected", "sent", "delivered", "enabled", "low", "running", "true"].includes(s)) {
    return "active";
  }
  if (["unused", "info", "medium", "payment", "router"].includes(s)) {
    return "info";
  }
  if (["pending", "expired", "warning", "unverified", "not_configured", "activation", "uncertain", "activation_uncertain"].includes(s)) {
    return "warning";
  }
  if (["failed", "disabled", "blocked", "offline", "disconnected", "high", "critical", "inactive", "security", "cancelled", "false"].includes(s)) {
    return "inactive";
  }
  return "neutral";
}

function roleBadgeVariant(role: unknown): "owner" | "administrator" | "support" {
  const r = String(role ?? "").toLowerCase().trim();
  if (r === "owner") return "owner";
  if (r === "administrator") return "administrator";
  return "support";
}

function AdminLoginPage() {
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoading(true);
    setError(null);
    try {
      await loginAdmin(email, password);
      navigate("/admin", { replace: true });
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
  const [admin, setAdmin] = useState<AdminIdentity | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    getCurrentAdmin()
      .then((identity) => {
        if (active) setAdmin(identity);
      })
      .catch((cause: unknown) => {
        if (active) {
          if (cause instanceof Error && !cause.message.includes("Sign in is required")) {
            setError(cause.message);
          }
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, []);

  if (loading) {
    return <main className="admin-loading" role="status">Checking administrator session…</main>;
  }
  if (!admin) {
    return error
      ? <main className="admin-loading admin-feedback--error" role="alert">{error}</main>
      : <Navigate to="/admin/login" replace />;
  }

  return (
    <Routes>
      <Route element={<AdminShell admin={admin} />}>
        <Route index element={<AdminOverview />} />
        <Route path="live-monitor" element={<AdminLiveMonitor admin={admin} />} />
        <Route path="packages" element={<AdminPackages admin={admin} />} />
        <Route path="portal" element={<AdminPortalModule />} />
        <Route path="advertisements" element={<AdminAdvertisementsModule />} />
        <Route path="routers" element={<AdminRouters admin={admin} />} />
        <Route path="routers/:routerId/:section" element={<AdminRouterDetail />} />
        <Route path="gateway-operations" element={<AdminGatewayOperations admin={admin} />} />
        <Route path="payments" element={<AdminDataModule />} />
        <Route path="connections" element={<AdminLiveMonitor admin={admin} />} />
        <Route path="vouchers" element={<AdminDataModule />} />
        <Route path="customers" element={<AdminDataModule />} />
        <Route path="customers/hotspot" element={<AdminDataModule />} />
        <Route path="customers/pppoe" element={<AdminDataModule />} />
        <Route path="reports" element={<AdminDataModule />} />
        <Route path="network" element={<AdminDataModule />} />
        <Route path="customer-messages" element={<AdminCustomerMessages admin={admin} />} />
        <Route path="notifications" element={<AdminDataModule />} />
        <Route path="audit" element={<AdminDataModule />} />
        <Route path="staff" element={<AdminDataModule />} />
        <Route path="settings" element={<AdminDataModule />} />
        <Route path="settings/:section" element={<AdminDataModule />} />
        <Route path="sms" element={<AdminSmsHub />} />
        <Route path="sms/*" element={<AdminSmsHub />} />
        <Route path="*" element={<LocalAdminPage admin={admin} />} />
      </Route>
    </Routes>
  );
}

function AdminShell({ admin }: { admin: AdminIdentity }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [loggingOut, setLoggingOut] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">(() =>
    window.localStorage.getItem("xlink-admin-theme") === "dark" ? "dark" : "light",
  );
  const activeItem = flatAdminNavigation.find((item) =>
    item.end ? location.pathname === item.to : location.pathname.startsWith(item.to),
  );
  const title = activeItem?.label ?? "Administration";

  async function handleLogout() {
    setLoggingOut(true);
    try {
      await logoutAdmin();
      navigate("/admin/login", { replace: true });
    } catch (cause) {
      console.error("Administrator logout failed", cause);
      setLoggingOut(false);
    }
  }

  function toggleTheme() {
    const nextTheme = theme === "dark" ? "light" : "dark";
    window.localStorage.setItem("xlink-admin-theme", nextTheme);
    setTheme(nextTheme);
  }

  return (
    <div className={`admin-shell${mobileNavOpen ? " admin-shell--nav-open" : ""}`} data-theme={theme}>
      {mobileNavOpen && (
        <button
          type="button"
          className="admin-sidebar-overlay"
          aria-label="Close navigation"
          onClick={() => setMobileNavOpen(false)}
        />
      )}
      <aside className="admin-sidebar">
        <div className="admin-sidebar-header">
          <div className="admin-brand"><Brand compact /></div>
          <button
            type="button"
            className="admin-sidebar-close"
            aria-label="Close navigation"
            onClick={() => setMobileNavOpen(false)}
          >
            <X size={20} aria-hidden="true" />
          </button>
        </div>
        <nav id="admin-navigation" className="admin-sidebar-nav" aria-label="Administration">
          {adminSections.map((section) => (
            <div className="admin-nav-section" key={section.title}>
              <p className="admin-sidebar-section-title">{section.title}</p>
              {section.items
                .filter((item) => !item.adminOnly || admin.role !== "support")
                .map(({ to, label, icon: Icon, tone, end }) => (
                <NavLink key={to} to={to} end={end} title={label} data-tone={tone} onClick={() => setMobileNavOpen(false)} className={({ isActive }) => `admin-nav-link${isActive ? " admin-nav-link--active" : ""}`}>
                  <span className="admin-nav-icon"><Icon size={17} aria-hidden="true" /></span>
                  <span>{label}</span>
                </NavLink>
                ))}
            </div>
          ))}
        </nav>
        <div className="admin-sidebar-bottom">
          <span className="admin-role-label">{admin.role}</span>
          <button type="button" onClick={handleLogout} disabled={loggingOut}>
            <LogOut size={17} /> <span>{loggingOut ? "Signing out…" : "Sign out"}</span>
          </button>
        </div>
      </aside>
      <div className="admin-main">
        <header className="admin-topbar">
          <div>
            <p className="admin-breadcrumb">XLINK / ADMINISTRATION</p>
            <h1>{title}</h1>
          </div>
          <div className="admin-topbar-actions">
            <button
              type="button"
              className="admin-theme-toggle"
              aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
              aria-pressed={theme === "dark"}
              title={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
              onClick={toggleTheme}
            >
              {theme === "dark" ? <Sun size={18} aria-hidden="true" /> : <Moon size={18} aria-hidden="true" />}
            </button>
            <button
              type="button"
              className="admin-mobile-nav-toggle"
              aria-expanded={mobileNavOpen}
              aria-controls="admin-navigation"
              aria-label={mobileNavOpen ? "Close menu" : "Open menu"}
              onClick={() => setMobileNavOpen((open) => !open)}
            >
              {mobileNavOpen ? <X size={18} /> : <Menu size={18} />}
              {mobileNavOpen ? "Close menu" : "Menu"}
            </button>
            <div className="admin-profile">
              <span className="admin-avatar">{admin.email.slice(0, 1).toUpperCase()}</span>
              <span><strong>{admin.email}</strong><small>{admin.role}</small></span>
            </div>
          </div>
        </header>
        <main className="admin-content"><Outlet /></main>
      </div>
    </div>
  );
}

function AdminOverview() {
  const [dashboard, setDashboard] = useState<Awaited<ReturnType<typeof getAdminDashboard>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [network, setNetwork] = useState<Awaited<ReturnType<typeof getAdminNetwork>> | null>(null);
  const [networkError, setNetworkError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    getAdminDashboard()
      .then((result) => { if (active) setDashboard(result); })
      .catch((cause) => { if (active) setError(cause instanceof Error ? cause.message : "Unable to load dashboard data."); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    getAdminNetwork()
      .then((result) => { if (active) setNetwork(result); })
      .catch((cause) => {
        if (active) setNetworkError(cause instanceof Error ? cause.message : "Unable to load live router status.");
      });
    return () => { active = false; };
  }, []);

  if (error) return <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>;
  if (!dashboard) return <p className="admin-table-empty" role="status">Loading dashboard…</p>;
  const { summary } = dashboard;

  const kpiCards: Array<{ label: string; value: string; sub?: string; to: string; icon: typeof Activity; tone: "emerald" | "teal" | "blue" | "indigo" }> = [
    { label: "Revenue today", value: formatPrice(summary.revenueTodayPesewas), sub: `${summary.paymentsToday ?? 0} payments received`, to: "/admin/payments", icon: CreditCard, tone: "emerald" },
    { label: "Revenue this month", value: formatPrice(summary.revenueMonthPesewas), sub: `${summary.paymentsMonth ?? 0} payments received`, to: "/admin/payments", icon: BarChart3, tone: "teal" },
    { label: "Active sessions", value: String(summary.activeSessions), sub: "connected hotspot users", to: "/admin/connections", icon: Wifi, tone: "blue" },
    { label: "Registered customers", value: String(summary.totalCustomers), sub: "customer accounts", to: "/admin/customers", icon: Users, tone: "indigo" },
  ];

  return (
    <div className="admin-overview">
      <div className="admin-page-heading admin-overview-heading">
        <div>
          <h2>Router and business overview</h2>
          <p>Router connection and resource information is sourced from registered MikroTik routers.</p>
        </div>
        <Link className="admin-primary-button" to="/admin/routers"><Plus size={16} /> Add router</Link>
      </div>
      <section className="admin-panel admin-router-overview">
        <div className="admin-panel-heading">
          <h2>Registered routers</h2>
          <Link to="/admin/routers" className="admin-panel-link">Manage routers <ChevronRight size={14} /></Link>
        </div>
        {networkError && <p className="admin-feedback admin-feedback--error" role="alert">{networkError}</p>}
        {!network && !networkError && <p className="admin-table-empty" role="status">Checking live router connections…</p>}
        {network && (
          <>
            <div className="admin-router-summary">
              <span className="admin-router-chip admin-router-chip--online"><strong>{network.routers.filter((router) => router.manageable === true && router.status === "online").length}</strong> Manageable</span>
              <span className="admin-router-chip admin-router-chip--offline"><strong>{network.routers.filter((router) => !(router.manageable === true && router.status === "online") && router.status === "offline").length}</strong> Disconnected</span>
              <span className="admin-router-chip admin-router-chip--unknown"><strong>{network.routers.filter((router) => !(router.manageable === true && router.status === "online") && router.status !== "offline").length}</strong> Not verified</span>
            </div>
            {network.routers.length ? (
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead><tr><th>Router</th><th>Vendor / model</th><th>Address</th><th>Live connection</th><th>Last health check</th><th>Management</th></tr></thead>
                  <tbody>{network.routers.map((router) => {
                    const isManageable = router.manageable === true && router.status === "online";
                    const label = isManageable
                      ? (router.simulated ? "RouterOS manageable (simulated)" : "RouterOS manageable")
                      : router.tunnelStatus === "connected"
                        ? "Tunnel connected · not manageable"
                        : router.status === "offline"
                          ? "Management offline"
                          : "Not verified";
                    const pill = isManageable ? "active" : router.status === "offline" ? "inactive" : "neutral";
                    return (
                    <tr key={router.id}>
                      <td><strong>{router.name}</strong></td>
                      <td>{router.vendor === "mikrotik" ? "MikroTik" : router.vendor ?? "—"}<small>{router.model ?? "Model not specified"}</small></td>
                      <td><code>{router.address}</code></td>
                      <td>
                        <span className={`admin-status-pill admin-status-pill--${pill}`}>{label}</span>
                        {!isManageable && router.managementReason && <small>{router.managementReason}</small>}
                      </td>
                      <td>{router.lastHealthCheckAt ? new Date(router.lastHealthCheckAt).toLocaleString() : "No live check recorded"}</td>
                      <td><Link className="admin-table-link" to="/admin/routers">Open router management</Link></td>
                    </tr>
                  );
                  })}</tbody>
                </table>
              </div>
            ) : <p className="admin-table-empty">No enabled router profiles are registered.</p>}
            {network.unavailableReason && <p className="admin-integration-note" role="status">{network.unavailableReason}</p>}
          </>
        )}
      </section>
      <div className="admin-metric-grid admin-metric-grid--4">
        {kpiCards.map(({ label, value, sub, to, icon: Icon, tone }) => (
          <Link to={to} className={`admin-metric-card admin-metric-card--link admin-metric-card--${tone}`} key={label}>
            <div className="admin-metric-card-icon"><Icon size={19} /></div>
            <div>
              <span>{label}</span>
              <strong>{value}</strong>
              {sub && <small>{sub}</small>}
            </div>
          </Link>
        ))}
      </div>

      <div className="admin-overview-grid">
        <section className="admin-panel">
          <div className="admin-panel-heading">
            <h2>Recent transactions</h2>
            <Link to="/admin/payments" className="admin-panel-link">View all <ChevronRight size={14} /></Link>
          </div>
          {dashboard.recentTransactions.length ? (
            <div className="admin-table-wrap"><table className="admin-table">
              <thead><tr><th>Reference</th><th>Customer</th><th>Package</th><th>Amount</th><th>Status</th><th>Date</th></tr></thead>
              <tbody>{dashboard.recentTransactions.map((transaction) => <tr key={transaction.reference}>
                <td><code>{transaction.reference}</code></td>
                <td>{transaction.customerPhone ?? "—"}</td>
                <td>{transaction.packageName ?? "—"}</td>
                <td><strong>{formatPrice(transaction.amountPesewas)}</strong></td>
                <td><span className={`admin-status-pill admin-status-pill--${statusPillVariant(transaction.status)}`}>{transaction.status}</span></td>
                <td>{new Date(transaction.createdAt).toLocaleString()}</td>
              </tr>)}</tbody>
            </table></div>
          ) : <div className="admin-table-empty">No transactions have been recorded.</div>}
        </section>

        <section className="admin-panel">
          <div className="admin-panel-heading"><h2>System status</h2></div>
          <div className="admin-status-list">
            <div className="admin-status-row">
              <span className="admin-status-dot admin-status-dot--active" />
              <span>Hotspot portal</span>
              <span className="admin-status-label">Operational</span>
            </div>
            <div className="admin-status-row">
              <span className={`admin-status-dot ${summary.totalRouters > 0 ? "admin-status-dot--active" : "admin-status-dot--inactive"}`} />
              <span>Router profiles</span>
              <span className="admin-status-label">{summary.totalRouters} saved</span>
            </div>
            <div className="admin-status-row">
              <span className="admin-status-dot admin-status-dot--active" />
              <span>Payment processing</span>
              <span className="admin-status-label">{summary.successfulTransactions} processed</span>
            </div>
            <div className="admin-status-row">
              <span className={`admin-status-dot ${summary.failedTransactions > 0 ? "admin-status-dot--warning" : "admin-status-dot--active"}`} />
              <span>Failed payments</span>
              <span className="admin-status-label">{summary.failedTransactions}</span>
            </div>
          </div>
          <div className="admin-panel-footer">
            <Link to="/admin/live-monitor" className="admin-secondary-button">Open live monitor</Link>
            <Link to="/admin/network" className="admin-secondary-button">Network status</Link>
          </div>
        </section>
      </div>

      <section className="admin-panel admin-top-buyers-panel">
        <div className="admin-panel-heading">
          <div>
            <h2>Top buyers</h2>
            <p>Ranked by total spend on successful purchases.</p>
          </div>
          <Link to="/admin/customers" className="admin-panel-link">View customers <ChevronRight size={14} /></Link>
        </div>
        {dashboard.topBuyers.length ? (
          <ol className="admin-top-buyers-list" aria-label="Top buyers by total spend">
            {dashboard.topBuyers.map((buyer, index) => (
              <li className="admin-top-buyer-row" key={buyer.buyerPhone}>
                <span className="admin-top-buyer-rank">{index + 1}</span>
                <div className="admin-top-buyer-details">
                  <strong>{buyer.buyerPhone}</strong>
                  <small>
                    {buyer.purchaseCount} {buyer.purchaseCount === 1 ? "purchase" : "purchases"}
                    {" · "}{formatPrice(buyer.compensationPesewas)} compensation tracked
                  </small>
                </div>
                <strong className="admin-top-buyer-total">{formatPrice(buyer.totalSpentPesewas)}</strong>
              </li>
            ))}
          </ol>
        ) : (
          <p className="admin-table-empty">No successful purchases yet.</p>
        )}
      </section>

      <section className="admin-panel admin-compensation-panel">
        <div className="admin-panel-heading">
          <div>
            <h2>Customer compensation</h2>
            <p>Tracked from successful purchases at the rate saved when each purchase started.</p>
          </div>
          <Link to="/admin/settings" className="admin-panel-link">Configure rate <ChevronRight size={14} /></Link>
        </div>
        <div className="admin-compensation-total">
          <strong>{formatPrice(summary.compensationTrackedPesewas)}</strong>
          <span>Total compensation tracked</span>
        </div>
        <p className="admin-settings-note">
          Current rate: {summary.customerCompensationRatePercent}%. This is reporting only; it does not create a customer balance or change checkout totals.
        </p>
      </section>

      <section className="admin-panel admin-quick-actions">
        <div className="admin-panel-heading"><h2>Quick access</h2></div>
        <div className="admin-quick-actions-grid">
          <Link to="/admin/packages" data-tone="indigo"><span className="admin-quick-icon"><Package size={17} /></span><span>Packages</span></Link>
          <Link to="/admin/vouchers" data-tone="amber"><span className="admin-quick-icon"><Ticket size={17} /></span><span>Vouchers</span></Link>
          <Link to="/admin/customers" data-tone="blue"><span className="admin-quick-icon"><Users size={17} /></span><span>Customers</span></Link>
          <Link to="/admin/payments" data-tone="emerald"><span className="admin-quick-icon"><CreditCard size={17} /></span><span>Payments</span></Link>
          <Link to="/admin/reports" data-tone="indigo"><span className="admin-quick-icon"><BarChart3 size={17} /></span><span>Reports</span></Link>
          <Link to="/admin/staff" data-tone="teal"><span className="admin-quick-icon"><ShieldCheck size={17} /></span><span>Team</span></Link>
        </div>
      </section>
    </div>
  );
}

function AdminPackages({ admin }: { admin: AdminIdentity }) {
  const [packages, setPackages] = useState<AdminPackage[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [editing, setEditing] = useState<AdminPackage | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const canEdit = admin.role !== "support";

  const loadPackages = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setPackages(await getAdminPackages());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load packages.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadPackages(); }, [loadPackages]);

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const price = Number(form.get("price"));
    const durationHours = Number(form.get("duration"));
    const uploadKbps = form.get("uploadKbps") === "" ? null : Number(form.get("uploadKbps"));
    const downloadKbps = form.get("downloadKbps") === "" ? null : Number(form.get("downloadKbps"));
    const deviceLimit = form.get("deviceLimit") === "" ? null : Number(form.get("deviceLimit"));
    const packageData = {
      name: String(form.get("name") ?? "").trim(),
      description: String(form.get("description") ?? "").trim(),
      pricePesewas: Math.round(price * 100),
      currency: "GHS" as const,
      durationSeconds: Math.round(durationHours * 3600),
      enabled: form.get("enabled") === "on",
      benefits: String(form.get("benefits") ?? "").split("\n").map((item) => item.trim()).filter(Boolean),
      speedLimits: {
        uploadKbps: uploadKbps === null ? null : Math.round(uploadKbps),
        downloadKbps: downloadKbps === null ? null : Math.round(downloadKbps),
      },
      deviceLimit: deviceLimit === null ? null : Math.round(deviceLimit),
      sessionPolicy: String(form.get("sessionPolicy")) === "multiple" ? "multiple" as const : "single" as const,
    };
    if (
      !packageData.name ||
      !Number.isFinite(price) ||
      price <= 0 ||
      !Number.isSafeInteger(packageData.pricePesewas) ||
      !Number.isFinite(durationHours) ||
      durationHours <= 0 ||
      !Number.isSafeInteger(packageData.durationSeconds) ||
      [uploadKbps, downloadKbps].some((value) => value !== null && (!Number.isSafeInteger(value) || value < 1)) ||
      (deviceLimit !== null && (!Number.isSafeInteger(deviceLimit) || deviceLimit < 1))
    ) {
      setError("Enter a name, positive price, and valid duration.");
      return;
    }

    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      if (editing) await updateAdminPackage(editing.id, packageData);
      else await createAdminPackage(packageData);
      setMessage(editing ? "Package updated." : "Package created.");
      setEditing(null);
      setFormOpen(false);
      await loadPackages();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to save package.");
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(plan: AdminPackage) {
    if (!window.confirm(`Delete ${plan.name} from the customer portal? Existing transaction records will be preserved.`)) return;
    setError(null);
    setMessage(null);
    try {
      await disableAdminPackage(plan.id);
      setMessage(`${plan.name} deleted from the customer portal. Historical purchase records are preserved.`);
      await loadPackages();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to delete package.");
    }
  }

  function openCreateForm() {
    setEditing(null);
    setFormOpen(true);
    setMessage(null);
  }

  function openEditForm(plan: AdminPackage) {
    setEditing(plan);
    setFormOpen(true);
    setMessage(null);
  }

  return (
    <div className="admin-packages-page">
      <div className="admin-page-heading">
        <div><h2>Packages & pricing</h2><p>Manage the plans shown on the customer portal.</p></div>
        {canEdit && <button type="button" className="admin-primary-button" onClick={openCreateForm}><Package size={17} /> Add package</button>}
      </div>
      {error && <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>}
      {message && <p className="admin-feedback" role="status">{message}</p>}
      {formOpen && (
        <form className="admin-panel admin-package-form" onSubmit={handleSave}>
          <div className="admin-panel-heading"><h2>{editing ? "Edit package" : "New package"}</h2></div>
          <div className="admin-package-form-grid">
            <label>Package name<input name="name" defaultValue={editing?.name ?? ""} required maxLength={80} /></label>
            <label>Price (GH₵)<input name="price" type="number" min="0.01" step="0.01" defaultValue={editing ? (editing.pricePesewas / 100).toFixed(2) : ""} required /></label>
            <label>Validity (hours)<input name="duration" type="number" min="0.01" step="any" defaultValue={editing ? editing.durationSeconds / 3600 : ""} required /></label>
            <label>Upload limit (Kbps)<input name="uploadKbps" type="number" min="1" step="1" defaultValue={editing?.speedLimits?.uploadKbps ?? ""} /></label>
            <label>Download limit (Kbps)<input name="downloadKbps" type="number" min="1" step="1" defaultValue={editing?.speedLimits?.downloadKbps ?? ""} /></label>
            <label>Device limit<input name="deviceLimit" type="number" min="1" step="1" defaultValue={editing?.deviceLimit ?? ""} /></label>
            <label>Session policy<select name="sessionPolicy" defaultValue={editing?.sessionPolicy ?? "single"}><option value="single">Single session</option><option value="multiple">Multiple sessions</option></select></label>
            <label className="admin-package-description-field">Description<input name="description" defaultValue={editing?.description ?? ""} maxLength={500} /></label>
            <label className="admin-package-description-field">Benefits (one per line)<textarea name="benefits" rows={3} defaultValue={editing?.benefits?.join("\n") ?? ""} /></label>
            <label className="admin-toggle-field"><input name="enabled" type="checkbox" defaultChecked={editing?.enabled ?? true} /> Enabled on customer portal</label>
          </div>
          <div className="admin-form-actions"><button className="admin-primary-button" type="submit" disabled={saving}>{saving ? "Saving…" : editing ? "Save changes" : "Create package"}</button><button className="admin-secondary-button" type="button" onClick={() => setFormOpen(false)}>Cancel</button></div>
        </form>
      )}
      <section className="admin-panel">
        <div className="admin-panel-heading"><h2>Catalog</h2><span>{packages.length} packages</span></div>
        {loading ? <p className="admin-table-empty" role="status">Loading packages…</p> : packages.length === 0 ? (
          <p className="admin-table-empty">No packages are configured in the database.</p>
        ) : (
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead><tr><th>Package</th><th>Price</th><th>Duration</th><th>Status</th>{canEdit && <th>Actions</th>}</tr></thead>
              <tbody>
                {packages.map((plan) => (
                  <tr key={plan.id}>
                    <td><strong>{plan.name}</strong>{plan.description && <small>{plan.description}</small>}</td>
                    <td><strong>{formatPrice(plan.pricePesewas)}</strong></td>
                    <td>{formatValidity(plan.validityHours)}</td>
                    <td><span className={`admin-status-pill admin-status-pill--${plan.enabled ? "active" : "inactive"}`}>{plan.enabled ? "Enabled" : "Disabled"}</span></td>
                    {canEdit && <td><div className="admin-table-actions"><button type="button" onClick={() => openEditForm(plan)}>Edit</button>{plan.enabled && <button type="button" className="admin-table-action-button--danger" onClick={() => void handleDelete(plan)}>Delete</button>}</div></td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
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
          <div className="admin-panel-heading"><h2>Hotspot profile</h2><span className={`admin-status-pill admin-status-pill--${selectedRouter.status === "active" ? "active" : "inactive"}`}>{selectedRouter.status}</span></div>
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
            <div className="admin-router-detail-field"><label>Status</label><span className={`admin-status-pill admin-status-pill--${selectedRouter.status === "active" ? "active" : "inactive"}`}>{selectedRouter.status}</span></div>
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

function AdminDataModule() {
  const { pathname } = useLocation();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<unknown>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [packages, setPackages] = useState<AdminPackage[]>([]);
  const [generatedVouchers, setGeneratedVouchers] = useState<Array<Record<string, unknown>>>([]);
  const [reportStart, setReportStart] = useState("");
  const [reportEnd, setReportEnd] = useState("");
  const [staffModal, setStaffModal] = useState<{row: Record<string, unknown>; field: "role"|"email"|"password"|"active"} | null>(null);
  const [staffModalValue, setStaffModalValue] = useState("");

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    setActionMessage(null);
    setSearch("");
    setStatusFilter("all");
    const loader =
      pathname === "/admin/payments" ? getAdminTransactions :
      (pathname === "/admin/customers" || pathname === "/admin/customers/hotspot") ? getAdminCustomers :
      pathname === "/admin/customers/pppoe" ? getAdminCustomers :
      pathname === "/admin/connections" ? getAdminConnections :
      pathname === "/admin/vouchers" ? getAdminVouchers :
      pathname === "/admin/staff" ? getAdminStaff :
      pathname === "/admin/audit" ? getAdminAudit :
      pathname === "/admin/reports" ? getAdminReports :
      pathname === "/admin/network" ? getAdminNetwork :
      pathname === "/admin/notifications" ? getAdminNotifications :
      pathname.startsWith("/admin/settings") ? getAdminSettings :
      null;
    if (!loader) {
      setLoading(false);
      return () => { active = false; };
    }
    if (pathname === "/admin/vouchers" || pathname === "/admin/settings") {
      getAdminPackages().then((result) => { if (active) setPackages(result); }).catch(() => {});
    }
    loader()
      .then((result) => { if (active) setData(result); })
      .catch((cause) => { if (active) setError(cause instanceof Error ? cause.message : "Unable to load this module."); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [pathname]);

  if (loading) return <p className="admin-table-empty" role="status">Loading…</p>;
  if (error) return <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>;
  if (!data) return <div className="admin-empty-state"><ShieldCheck size={28} /><p>This module has no data source configured.</p></div>;

  if (pathname === "/admin/payments") {
    const transactions = (data as { transactions: Array<Record<string, unknown>> }).transactions;
    const filtered = transactions.filter((row) =>
      (String(row.reference ?? "").toLowerCase().includes(search.toLowerCase()) ||
        String(row.customerPhone ?? "").toLowerCase().includes(search.toLowerCase()) ||
        String(row.packageName ?? "").toLowerCase().includes(search.toLowerCase())) &&
      (statusFilter === "all" || String(row.status) === statusFilter),
    );
    async function retryActivation(id: string) {
      setActionBusy(true);
      setError(null);
      setActionMessage(null);
      try {
        await retryAdminActivation(id);
        setActionMessage("Hotspot activation completed.");
        const refreshed = await getAdminTransactions();
        setData(refreshed);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Unable to retry activation.");
      } finally {
        setActionBusy(false);
      }
    }
    async function reconcileOperation(commandId: string) {
      setActionBusy(true);
      setError(null);
      setActionMessage(null);
      try {
        const result = await reconcileAdminRouterOperation(commandId);
        if (result.outcome === "found_succeeded") {
          setActionMessage("Operation confirmed on router — user exists.");
        } else if (result.outcome === "not_found_retryable") {
          setActionMessage("User not found on router — safe to retry activation.");
        } else {
          setActionMessage(`Reconciliation status: ${result.reconciliationStatus ?? result.status}.`);
        }
        const refreshed = await getAdminTransactions();
        setData(refreshed);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Unable to reconcile router operation.");
      } finally {
        setActionBusy(false);
      }
    }
    return <>
      <div className="admin-page-heading">
        <div><h2>Payments & revenue</h2><p>Track checkout transactions, confirmations, and hotspot activations.</p></div>
      </div>
      {actionMessage && <p className="admin-feedback" role="status">{actionMessage}</p>}
      <div className="admin-toolbar">
        <input className="admin-search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search reference, phone, or package" aria-label="Search payments" />
        <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} aria-label="Filter payment status">
          <option value="all">All statuses</option>
          <option value="success">Success</option>
          <option value="pending">Pending</option>
          <option value="failed">Failed</option>
        </select>
      </div>
      <section className="admin-panel">
        <div className="admin-panel-heading"><h2>Transactions</h2><span>{filtered.length} records</span></div>
        {filtered.length ? (
          <div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>Reference</th><th>Customer</th><th>Router</th><th>Package</th><th>Amount</th><th>Status</th><th>Activation</th><th>Date</th><th>Action</th></tr></thead><tbody>
            {filtered.map((row) => {
              const isUncertain = row.errorCode === "activation_uncertain" && row.activationStatus === "failed";
              const lastCommandId = typeof row.lastCommandId === "string" && row.lastCommandId.trim() ? row.lastCommandId.trim() : null;
              return <tr key={String(row.id)}>
                <td><code>{String(row.reference)}</code></td>
                <td>{String(row.customerPhone ?? "—")}</td>
                <td>{String(row.routerName ?? "Legacy / unassigned")}</td>
                <td>{String(row.packageName ?? "—")}</td>
                <td><strong>{formatPrice(Number(row.amountPesewas))}</strong></td>
                <td><span className={`admin-status-pill admin-status-pill--${statusPillVariant(row.status)}`}>{String(row.status)}</span></td>
                <td>
                  <span className={`admin-status-pill admin-status-pill--${statusPillVariant(isUncertain ? "uncertain" : row.activationStatus)}`}>
                    {isUncertain ? "uncertain" : String(row.activationStatus)}
                  </span>
                  {lastCommandId && <div><small><code>{lastCommandId}</code></small></div>}
                </td>
                <td>{new Date(String(row.createdAt)).toLocaleString()}</td>
                <td>
                  {row.status === "success" && row.activationStatus === "failed" ? (
                    <div className="admin-table-actions">
                      {isUncertain && lastCommandId && (
                        <button type="button" className="admin-table-action-button" disabled={actionBusy} onClick={() => void reconcileOperation(lastCommandId)}>
                          {actionBusy ? "Checking…" : "Reconcile"}
                        </button>
                      )}
                      <button type="button" className="admin-table-action-button admin-table-action-button--primary" disabled={actionBusy} onClick={() => void retryActivation(String(row.id))}>
                        {actionBusy ? "Retrying…" : "Retry activation"}
                      </button>
                    </div>
                  ) : "—"}
                </td>
              </tr>;
            })}
          </tbody></table></div>
        ) : <div className="admin-table-empty">No transactions match the current filter.</div>}
      </section>
    </>;
  }
  if (pathname === "/admin/customers" || pathname === "/admin/customers/hotspot" || pathname === "/admin/customers/pppoe") {
    const customers = (data as { customers: Array<Record<string, unknown>> }).customers;
    const filtered = customers.filter((row) =>
      String(row.phoneNumber ?? "").toLowerCase().includes(search.toLowerCase()) &&
      (statusFilter === "all" || String(row.status) === statusFilter),
    );
    return <>
      <div className="admin-page-heading">
        <div><h2>Customers</h2><p>Registered hotspot subscribers, purchase history, and active session counts.</p></div>
      </div>
      <div className="admin-toolbar">
        <input className="admin-search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search by phone number" aria-label="Search customers" />
        <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} aria-label="Filter customer status">
          <option value="all">All customers</option>
          <option value="active">Active</option>
          <option value="disabled">Disabled</option>
        </select>
      </div>
      <section className="admin-panel">
        <div className="admin-panel-heading"><h2>Customer directory</h2><span>{filtered.length} accounts</span></div>
        {filtered.length ? (
          <div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>Phone</th><th>Status</th><th>Purchases</th><th>Total spent</th><th>Active sessions</th><th>Joined</th></tr></thead><tbody>
            {filtered.map((row) => <tr key={String(row.id)}>
              <td><strong>{String(row.phoneNumber)}</strong></td>
              <td><span className={`admin-status-pill admin-status-pill--${statusPillVariant(row.status)}`}>{String(row.status)}</span></td>
              <td>{String(row.purchaseCount)}</td>
              <td><strong>{formatPrice(Number(row.totalPesewas))}</strong></td>
              <td><span className={`admin-status-pill admin-status-pill--${Number(row.activeSessions) > 0 ? "info" : "neutral"}`}>{String(row.activeSessions)} active</span></td>
              <td>{new Date(String(row.createdAt)).toLocaleString()}</td>
            </tr>)}
          </tbody></table></div>
        ) : <div className="admin-table-empty">No customer records match the filters.</div>}
      </section>
    </>;
  }
  if (pathname === "/admin/connections") {
    const result = data as { connections: Array<Record<string, unknown>>; liveDataAvailable: boolean; unavailableReason: string };
    async function connectionAction(id: string, action: "disconnect" | "extend" | "block") {
      setActionBusy(true);
      setError(null);
      setActionMessage(null);
      try {
        if (action === "disconnect") await disconnectAdminConnection(id);
        if (action === "block") await blockAdminConnection(id);
        if (action === "extend") await extendAdminConnection(id, 24 * 60 * 60);
        setActionMessage(action === "extend" ? "Access extended by 24 hours." : `Access ${action === "block" ? "blocked" : "disconnected"}.`);
        setData(await getAdminConnections());
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Unable to update the connection.");
      } finally {
        setActionBusy(false);
      }
    }
    return <>
      {result.unavailableReason && <section className="admin-integration-note" role="status"><Network size={20} /><p>{result.unavailableReason}</p></section>}
      {actionMessage && <p className="admin-feedback" role="status">{actionMessage}</p>}
      <section className="admin-panel">
        <div className="admin-panel-heading"><h2>Hotspot connections</h2><span>{result.connections.length} sessions</span></div>
        <div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>Username</th><th>Customer</th><th>Package</th><th>Status</th><th>Expires</th><th>Actions</th></tr></thead><tbody>
          {result.connections.map((row) => <tr key={String(row.id)}>
            <td><code>{String(row.username)}</code></td><td>{String(row.customerPhone ?? "—")}</td><td>{String(row.packageName ?? "—")}</td>
            <td><span className={`admin-status-pill admin-status-pill--${statusPillVariant(row.status)}`}>{String(row.status)}</span></td>
            <td>{row.expiresAt ? new Date(String(row.expiresAt)).toLocaleString() : "—"}</td>
            <td><div className="admin-table-actions">
              <button type="button" className="admin-table-action-button admin-table-action-button--primary" disabled={actionBusy} onClick={() => void connectionAction(String(row.id), "extend")}>Extend 24h</button>
              <button type="button" className="admin-table-action-button" disabled={actionBusy} onClick={() => void connectionAction(String(row.id), "disconnect")}>Disconnect</button>
              <button type="button" className="admin-table-action-button admin-table-action-button--danger" disabled={actionBusy} onClick={() => void connectionAction(String(row.id), "block")}>Block</button>
            </div></td>
          </tr>)}
        </tbody></table></div>
      </section>
    </>;
  }
  if (pathname === "/admin/vouchers") {
    const result = data as { vouchers: Array<Record<string, unknown>> };
    const filtered = result.vouchers.filter((row) =>
      (String(row.packageName ?? "").toLowerCase().includes(search.toLowerCase()) || String(row.id).includes(search)) &&
      (statusFilter === "all" || row.status === statusFilter),
    );
    async function generate(event: FormEvent<HTMLFormElement>) {
      event.preventDefault();
      const form = event.currentTarget;
      const values = new FormData(form);
      setActionBusy(true);
      setError(null);
      try {
        const generated = await generateAdminVouchers({
          packageId: String(values.get("packageId")),
          quantity: Number(values.get("quantity")),
          expiresAt: String(values.get("expiresAt") || "") ? new Date(`${values.get("expiresAt")}T23:59:59.999Z`).toISOString() : null,
        });
        setGeneratedVouchers(generated.vouchers);
        setActionMessage(`${generated.vouchers.length} secure voucher codes generated.`);
        form.reset();
        setData(await getAdminVouchers());
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Unable to generate vouchers.");
      } finally {
        setActionBusy(false);
      }
    }
    async function disableVoucher(row: Record<string, unknown>) {
      if (!window.confirm("Disable this voucher? It can no longer be used.")) return;
      setActionBusy(true);
      try {
        await disableAdminVoucher(String(row.id));
        setActionMessage("Voucher disabled.");
        setData(await getAdminVouchers());
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Unable to disable voucher.");
      } finally {
        setActionBusy(false);
      }
    }
    const rows = filtered.map((row) => [row.packageName ?? "—", row.status, `${row.usageCount}/${row.usageLimit}`, row.expiresAt ? new Date(String(row.expiresAt)).toLocaleString() : "—", new Date(String(row.createdAt)).toLocaleString()]);
    return <>
      {actionMessage && <p className="admin-feedback" role="status">{actionMessage}</p>}
      <form className="admin-panel admin-package-form" onSubmit={generate}>
        <div className="admin-panel-heading"><h2>Generate vouchers</h2><span>Secure server-generated codes</span></div>
        <div className="admin-package-form-grid">
          <label>Package<select name="packageId" required>{packages.filter((plan) => plan.enabled).map((plan) => <option value={plan.id} key={plan.id}>{plan.name} · {formatPrice(plan.pricePesewas)}</option>)}</select></label>
          <label>Quantity<input name="quantity" type="number" min="1" max="100" defaultValue="1" required /></label>
          <label>Expiry date (optional)<input name="expiresAt" type="date" /></label>
        </div>
        <button className="admin-primary-button" type="submit" disabled={actionBusy || packages.length === 0}>{actionBusy ? "Generating…" : "Generate vouchers"}</button>
      </form>
      {generatedVouchers.length > 0 && <section className="admin-panel"><div className="admin-panel-heading"><h2>Generated voucher codes</h2><button type="button" className="admin-secondary-button" onClick={() => window.print()}>Print cards</button></div><div className="voucher-created-grid">{generatedVouchers.map((voucher) => <div className="voucher-created-card" key={String(voucher.id)}><strong>{String(voucher.code)}</strong><span>{String(voucher.packageName)}</span></div>)}</div></section>}
      <div className="admin-toolbar">
        <input className="admin-search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search vouchers" aria-label="Search vouchers" />
        <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)} aria-label="Filter voucher status"><option value="all">All statuses</option><option value="unused">Unused</option><option value="active">Active</option><option value="used">Used</option><option value="expired">Expired</option><option value="disabled">Disabled</option></select>
        <button type="button" className="admin-secondary-button" onClick={() => downloadCsv("xlink-vouchers.csv", ["Package", "Status", "Uses", "Expires", "Created"], rows)}>Export CSV</button>
      </div>
      <section className="admin-panel">
        <div className="admin-panel-heading"><h2>Voucher inventory</h2><span>{filtered.length} vouchers</span></div>
        {filtered.length ? <div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>Package</th><th>Status</th><th>Uses</th><th>Expires</th><th>Created</th><th>Action</th></tr></thead><tbody>{filtered.map((row) => <tr key={String(row.id)}>
          <td><strong>{String(row.packageName ?? "—")}</strong></td>
          <td><span className={`admin-status-pill admin-status-pill--${statusPillVariant(row.status)}`}>{String(row.status)}</span></td>
          <td>{String(row.usageCount)}/{String(row.usageLimit)}</td>
          <td>{row.expiresAt ? new Date(String(row.expiresAt)).toLocaleString() : "—"}</td>
          <td>{new Date(String(row.createdAt)).toLocaleString()}</td>
          <td>{row.status !== "disabled" ? <button type="button" className="admin-table-action-button admin-table-action-button--danger" disabled={actionBusy} onClick={() => void disableVoucher(row)}>Disable</button> : "—"}</td>
        </tr>)}</tbody></table></div> : <div className="admin-table-empty">No vouchers match the filters.</div>}
      </section>
    </>;
  }
  if (pathname === "/admin/staff") {
    const result = data as { staff: Array<Record<string, unknown>> };
    const filtered = result.staff.filter((row) =>
      String(row.email).toLowerCase().includes(search.toLowerCase()) &&
      (statusFilter === "all" || (statusFilter === "active" ? row.active === true : row.active === false)),
    );
    async function createStaff(event: FormEvent<HTMLFormElement>) {
      event.preventDefault();
      const form = event.currentTarget;
      const values = new FormData(form);
      setActionBusy(true);
      setError(null);
      try {
        await createAdminStaff({
          email: String(values.get("email")),
          password: String(values.get("password")),
          role: String(values.get("role")) as "owner" | "administrator" | "support",
        });
        setActionMessage("Staff account created.");
        form.reset();
        setData(await getAdminStaff());
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Unable to create staff.");
      } finally {
        setActionBusy(false);
      }
    }
    function openStaffModal(row: Record<string, unknown>, field: "role"|"email"|"password"|"active") {
      setStaffModal({ row, field });
      if (field === "role") setStaffModalValue(String(row.role));
      else if (field === "email") setStaffModalValue(String(row.email));
      else setStaffModalValue("");
    }
    async function submitStaffModal(event: FormEvent<HTMLFormElement>) {
      event.preventDefault();
      if (!staffModal) return;
      const { row, field } = staffModal;
      let input: Record<string, unknown> = {};
      if (field === "active") { input = { active: row.active !== true }; }
      else if (field === "role") {
        if (!["owner","administrator","support"].includes(staffModalValue)) return;
        input = { role: staffModalValue };
      } else { input = { [field]: staffModalValue }; }
      setActionBusy(true); setError(null);
      try {
        await updateAdminStaff(String(row.id), input as Parameters<typeof updateAdminStaff>[1]);
        setActionMessage(field === "password" ? "Password reset." : "Staff account updated.");
        setStaffModal(null);
        setData(await getAdminStaff());
      } catch (cause) { setError(cause instanceof Error ? cause.message : "Unable to update staff."); }
      finally { setActionBusy(false); }
    }
    async function toggleStaffActive(row: Record<string, unknown>) {
      setActionBusy(true); setError(null);
      try {
        await updateAdminStaff(String(row.id), { active: row.active !== true } as Parameters<typeof updateAdminStaff>[1]);
        setActionMessage("Staff account updated.");
        setData(await getAdminStaff());
      } catch (cause) { setError(cause instanceof Error ? cause.message : "Unable to update staff."); }
      finally { setActionBusy(false); }
    }
    async function removeStaff(row: Record<string, unknown>) {
      if (!window.confirm(`Delete ${String(row.email)}? This cannot be undone.`)) return;
      setActionBusy(true);
      try {
        await deleteAdminStaff(String(row.id));
        setActionMessage("Staff account deleted.");
        setData(await getAdminStaff());
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Unable to delete staff.");
      } finally {
        setActionBusy(false);
      }
    }
    return <>
      {staffModal && staffModal.field !== "active" && (
        <div className="admin-modal-backdrop" onClick={() => setStaffModal(null)}>
          <div className="admin-modal" onClick={(e) => e.stopPropagation()}>
            <div className="admin-modal-heading">
              <h3>{staffModal.field === "role" ? "Change role" : staffModal.field === "email" ? "Edit email" : "Reset password"}</h3>
              <button type="button" className="admin-modal-close" aria-label="Close modal" onClick={() => setStaffModal(null)}><X size={18} /></button>
            </div>
            <form onSubmit={submitStaffModal} className="admin-modal-form">
              {staffModal.field === "role" ? (
                <label>Role<select value={staffModalValue} onChange={(e) => setStaffModalValue(e.target.value)} required>
                  <option value="administrator">Administrator</option>
                  <option value="support">Support</option>
                  <option value="owner">Owner</option>
                </select></label>
              ) : staffModal.field === "email" ? (
                <label>Email<input type="email" value={staffModalValue} onChange={(e) => setStaffModalValue(e.target.value)} required maxLength={254} /></label>
              ) : (
                <label>New password (14–72 characters)<input type="password" value={staffModalValue} onChange={(e) => setStaffModalValue(e.target.value)} required minLength={14} maxLength={72} /></label>
              )}
              <div className="admin-form-actions">
                <button className="admin-primary-button" type="submit" disabled={actionBusy}>{actionBusy ? "Saving…" : "Save"}</button>
                <button className="admin-secondary-button" type="button" onClick={() => setStaffModal(null)}>Cancel</button>
              </div>
            </form>
          </div>
        </div>
      )}
      {actionMessage && <p className="admin-feedback" role="status">{actionMessage}</p>}
      <form className="admin-panel admin-package-form" onSubmit={createStaff}>
        <div className="admin-panel-heading"><h2>Create staff account</h2><span>Owner access required</span></div>
        <div className="admin-package-form-grid">
          <label>Email<input name="email" type="email" required maxLength={254} /></label>
          <label>Password<input name="password" type="password" minLength={14} maxLength={72} required /></label>
          <label>Role<select name="role"><option value="administrator">Administrator</option><option value="support">Support</option><option value="owner">Owner</option></select></label>
        </div>
        <button className="admin-primary-button" type="submit" disabled={actionBusy}>{actionBusy ? "Saving…" : "Create staff"}</button>
      </form>
      <div className="admin-toolbar">
        <input className="admin-search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search staff" aria-label="Search staff" />
        <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)} aria-label="Filter staff status"><option value="all">All staff</option><option value="active">Active</option><option value="inactive">Inactive</option></select>
      </div>
      <section className="admin-panel">
        <div className="admin-panel-heading"><h2>Team members</h2><span>{filtered.length} accounts</span></div>
        {filtered.length ? <div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>Email</th><th>Role</th><th>Status</th><th>Last login</th><th>Actions</th></tr></thead><tbody>{filtered.map((row) => <tr key={String(row.id)}>
          <td><strong>{String(row.email)}</strong></td>
          <td><span className={`admin-role-badge admin-role-badge--${roleBadgeVariant(row.role)}`}>{String(row.role)}</span></td>
          <td><span className={`admin-status-pill admin-status-pill--${row.active ? "active" : "inactive"}`}>{row.active ? "Active" : "Inactive"}</span></td>
          <td>{row.lastLoginAt ? new Date(String(row.lastLoginAt)).toLocaleString() : "Never"}</td>
          <td><div className="admin-table-actions">
            <button type="button" className="admin-table-action-button" disabled={actionBusy} onClick={() => openStaffModal(row, "email")}>Edit email</button>
            <button type="button" className="admin-table-action-button" disabled={actionBusy} onClick={() => openStaffModal(row, "role")}>Role</button>
            <button type="button" className="admin-table-action-button" disabled={actionBusy} onClick={() => openStaffModal(row, "password")}>Reset password</button>
            <button type="button" className="admin-table-action-button" disabled={actionBusy} onClick={() => void toggleStaffActive(row)}>{row.active ? "Deactivate" : "Activate"}</button>
            <button type="button" className="admin-table-action-button admin-table-action-button--danger" disabled={actionBusy} onClick={() => void removeStaff(row)}>Delete</button>
          </div></td>
        </tr>)}</tbody></table></div> : <div className="admin-table-empty">No staff accounts match the filters.</div>}
      </section>
    </>;
  }
  if (pathname === "/admin/audit") {
    const result = data as { events: Array<Record<string, unknown>> };
    return (
      <section className="admin-panel">
        <div className="admin-panel-heading"><h2>Audit trail</h2><span>{result.events.length} recorded events</span></div>
        {result.events.length ? (
          <div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>Action</th><th>Resource</th><th>Actor</th><th>IP address</th><th>Date</th></tr></thead><tbody>
            {result.events.map((row, idx) => <tr key={String(row.id ?? idx)}>
              <td><span className="admin-status-pill admin-status-pill--info">{String(row.action)}</span></td>
              <td><code>{`${row.resourceType}:${row.resourceId}`}</code></td>
              <td>{String(row.actor ?? "—")}</td>
              <td><code>{String(row.ipAddress ?? "—")}</code></td>
              <td>{new Date(String(row.createdAt)).toLocaleString()}</td>
            </tr>)}
          </tbody></table></div>
        ) : <div className="admin-table-empty">No audit events recorded yet.</div>}
      </section>
    );
  }
  if (pathname === "/admin/reports") {
    const result = data as {
      revenueByStatus: Array<Record<string, unknown>>;
      packageSales: Array<Record<string, unknown>>;
      customerGrowth: Array<Record<string, unknown>>;
      voucherStats: Array<Record<string, unknown>>;
      failedPayments: number;
      connectionStats: Array<Record<string, unknown>>;
    };
    async function refreshReports() {
      setActionBusy(true);
      setError(null);
      try {
        setData(await getAdminReports(reportStart, reportEnd));
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Unable to load reports.");
      } finally {
        setActionBusy(false);
      }
    }
    const paymentRows: Array<Array<string | number>> = result.revenueByStatus.map((row) => [String(row._id), Number(row.count), Number(row.amountPesewas)]);
    const packageRows: Array<Array<string | number>> = result.packageSales.map((row) => [String(row._id), Number(row.sales), Number(row.revenuePesewas)]);
    const customerRows: Array<Array<string | number>> = (result.customerGrowth ?? []).map((row) => [String(row._id), Number(row.customers)]);
    return <>
      <div className="admin-toolbar">
        <label>Start<input type="date" value={reportStart} onChange={(event) => setReportStart(event.target.value)} /></label>
        <label>End<input type="date" value={reportEnd} onChange={(event) => setReportEnd(event.target.value)} /></label>
        <button type="button" className="admin-primary-button" disabled={actionBusy} onClick={() => void refreshReports()}>{actionBusy ? "Loading…" : "Apply dates"}</button>
      </div>
      <div className="admin-metric-grid">
        <article className="admin-metric-card admin-metric-card--rose"><span>Failed payments</span><strong>{String(result.failedPayments ?? 0)}</strong></article>
        {(result.connectionStats ?? []).map((row) => <article className="admin-metric-card admin-metric-card--teal" key={String(row._id)}><span>{String(row._id)} connections</span><strong>{String(row.count)}</strong></article>)}
      </div>
      <section className="admin-panel"><div className="admin-panel-heading"><h2>Payment totals</h2><button type="button" className="admin-secondary-button" onClick={() => downloadCsv("xlink-payment-report.csv", ["Status", "Count", "Amount Pesewas"], paymentRows)}>Export CSV</button></div><LocalDataTable headers={["Status", "Count", "Amount"]} rows={paymentRows.map((row) => [String(row[0]), String(row[1]), formatPrice(Number(row[2]))])} /></section>
      <section className="admin-panel"><div className="admin-panel-heading"><h2>Package sales</h2><button type="button" className="admin-secondary-button" onClick={() => downloadCsv("xlink-package-sales.csv", ["Package", "Sales", "Revenue Pesewas"], packageRows)}>Export CSV</button></div><LocalDataTable headers={["Package", "Sales", "Revenue"]} rows={packageRows.map((row) => [String(row[0]), String(row[1]), formatPrice(Number(row[2]))])} /></section>
      <section className="admin-panel"><div className="admin-panel-heading"><h2>Customer growth</h2><button type="button" className="admin-secondary-button" onClick={() => downloadCsv("xlink-customer-growth.csv", ["Date", "Customers"], customerRows)}>Export CSV</button></div>{customerRows.length ? <LocalDataTable headers={["Date", "Customers"]} rows={customerRows.map((row) => [String(row[0]), String(row[1])])} /> : <div className="admin-table-empty">No customer growth in this date range.</div>}</section>
    </>;
  }
  if (pathname === "/admin/network") {
    const result = data as { routers: Array<Record<string, unknown>>; accessPoints: Array<Record<string, unknown>>; unavailableReason: string };
    const live = result.routers.find((row) => row.liveMetricsAvailable);
    const liveStatus = live?.liveStatus as Record<string, unknown> | undefined;
    const interfaceTraffic = (live?.interfaceTraffic as Array<Record<string, unknown>> | undefined) ?? [];
    const activeSessions = (live?.activeSessions as Array<Record<string, unknown>> | undefined) ?? [];
    return <>
      {result.unavailableReason && <section className="admin-integration-note" role="status"><Network size={20} /><p>{result.unavailableReason}</p></section>}
      {liveStatus ? <><div className="admin-metric-grid">
        <article className="admin-metric-card admin-metric-card--teal"><span>Router identity</span><strong>{String(liveStatus.identity ?? "Unknown")}</strong></article>
        <article className="admin-metric-card admin-metric-card--blue"><span>RouterOS</span><strong>{String(liveStatus.routerOsVersion ?? "Unknown")}</strong></article>
        <article className="admin-metric-card admin-metric-card--emerald"><span>Uptime</span><strong>{String(liveStatus.uptime ?? "Unknown")}</strong></article>
        <article className="admin-metric-card admin-metric-card--amber"><span>CPU</span><strong>{liveStatus.cpuLoad != null ? `${liveStatus.cpuLoad}%` : "Unavailable"}</strong></article>
        <article className="admin-metric-card admin-metric-card--indigo"><span>Memory</span><strong>{liveStatus.freeMemory != null && liveStatus.totalMemory != null ? `${liveStatus.freeMemory}/${liveStatus.totalMemory}` : "Unavailable"}</strong></article>
      </div>
      <section className="admin-panel"><div className="admin-panel-heading"><h2>Interface traffic</h2></div><LocalDataTable headers={["Interface", "Running", "Received bytes", "Transmitted bytes"]} rows={interfaceTraffic.map((row) => [String(row.name), String(row.running), String(row.receiveBytes ?? "—"), String(row.transmitBytes ?? "—")])} /></section>
      <section className="admin-panel"><div className="admin-panel-heading"><h2>Active HotSpot sessions</h2></div>{activeSessions.length ? <LocalDataTable headers={["Username", "Address", "MAC", "Uptime"]} rows={activeSessions.map((row) => [String(row.user ?? "—"), String(row.address ?? "—"), String(row["mac-address"] ?? "—"), String(row.uptime ?? "—")])} /> : <div className="admin-table-empty">No active HotSpot sessions returned by the router.</div>}</section></> : null}
      <section className="admin-panel">
        <div className="admin-panel-heading"><h2>Registered routers</h2><span>{result.routers.length} profiles</span></div>
        <div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>Router</th><th>Vendor</th><th>Model</th><th>Address</th><th>Saved status</th></tr></thead><tbody>
          {result.routers.map((row, idx) => <tr key={String(row.id ?? idx)}>
            <td><strong>{String(row.name)}</strong></td>
            <td>{String(row.vendor)}</td>
            <td>{String(row.model || "—")}</td>
            <td><code>{String(row.address)}</code></td>
            <td><span className={`admin-status-pill admin-status-pill--${statusPillVariant(row.status)}`}>{String(row.status)}</span></td>
          </tr>)}
        </tbody></table></div>
      </section>
      {result.accessPoints.length === 0 && <div className="admin-table-empty">Access Point Not Configured</div>}
    </>;
  }
  if (pathname === "/admin/notifications") {
    const result = data as { notifications: Array<{ severity: string; title: string; count: number }> };
    const notifications = result.notifications as Array<{ id: string; type?: string; severity: string; title: string; message?: string; count: number; read?: boolean; createdAt?: string }>;
    const filtered = notifications.filter((row) =>
      (row.title.toLowerCase().includes(search.toLowerCase()) || (row.message ?? "").toLowerCase().includes(search.toLowerCase())) &&
      (statusFilter === "all" || (statusFilter === "unread" ? row.read !== true : row.read === true) || (row.type && row.type === statusFilter)),
    );
    async function notificationAction(row: typeof notifications[number], action: "read" | "delete") {
      if (action === "delete" && !window.confirm(`Delete notification "${row.title}"?`)) return;
      setActionBusy(true);
      setError(null);
      try {
        if (action === "read") await markAdminNotificationRead(row.id, row.read !== true);
        else await deleteAdminNotification(row.id);
        setActionMessage(action === "read" ? "Notification read status updated." : "Notification deleted.");
        setData(await getAdminNotifications());
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Unable to update notification.");
      } finally {
        setActionBusy(false);
      }
    }
    return <>
      {actionMessage && <p className="admin-feedback" role="status">{actionMessage}</p>}
      <div className="admin-toolbar">
        <input className="admin-search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search notifications" aria-label="Search notifications" />
        <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)} aria-label="Filter notifications"><option value="all">All notifications</option><option value="unread">Unread</option><option value="read">Read</option><option value="payment">Payments</option><option value="router">Routers</option><option value="activation">Activation</option><option value="security">Security</option></select>
      </div>
      <section className="admin-panel">
        <div className="admin-panel-heading"><h2>System alerts</h2><span>{filtered.length} alerts</span></div>
        {filtered.length ? <div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>Severity</th><th>Type</th><th>Notification</th><th>Status</th><th>Actions</th></tr></thead><tbody>{filtered.map((row) => {
          const isRead = !(row.id.startsWith("activation") || row.id.startsWith("offline") || row.id.startsWith("failed")) && Boolean(row.read);
          return (
            <tr key={row.id}>
              <td><span className={`admin-status-pill admin-status-pill--${statusPillVariant(row.severity)}`}>{row.severity}</span></td>
              <td><span className={`admin-status-pill admin-status-pill--${statusPillVariant(row.type ?? "system")}`}>{row.type ?? "system"}</span></td>
              <td><strong>{row.title}</strong><small>{row.message ?? ""}</small></td>
              <td><span className={`admin-status-pill admin-status-pill--${isRead ? "neutral" : "info"}`}>{isRead ? "Read" : "Unread"}</span></td>
              <td>{row.id.length === 24 ? <div className="admin-table-actions"><button type="button" className="admin-table-action-button" disabled={actionBusy} onClick={() => void notificationAction(row, "read")}>{row.read ? "Mark unread" : "Mark read"}</button><button type="button" className="admin-table-action-button admin-table-action-button--danger" disabled={actionBusy} onClick={() => void notificationAction(row, "delete")}>Delete</button></div> : "—"}</td>
            </tr>
          );
        })}</tbody></table></div> : <div className="admin-table-empty">No notifications match the filters.</div>}
      </section>
    </>;
  }
  if (pathname.startsWith("/admin/settings")) {
    const result = data as { settings: Record<string, unknown> };
    const settings = result.settings;
    async function saveSettings(event: FormEvent<HTMLFormElement>) {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      setActionBusy(true);
      setError(null);
      try {
        await updateAdminSettings({
          businessName: String(values.get("businessName") ?? "").trim(),
          businessContact: String(values.get("businessContact") ?? "").trim(),
          supportPhone: String(values.get("supportPhone") ?? "").trim(),
          supportHours: String(values.get("supportHours") ?? "").trim(),
          wifiSsid: String(values.get("wifiSsid") ?? "").trim(),
          currency: String(values.get("currency") ?? "GHS"),
          timezone: String(values.get("timezone") ?? "").trim(),
          customerCompensationRatePercent: Number(values.get("customerCompensationRatePercent")),
        });
        setActionMessage("Settings saved.");
        setData(await getAdminSettings());
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Unable to save settings.");
      } finally {
        setActionBusy(false);
      }
    }
    return <>
      {actionMessage && <p className="admin-feedback" role="status">{actionMessage}</p>}
      <form className="admin-panel admin-package-form" onSubmit={saveSettings}>
        <div className="admin-panel-heading"><h2>Business settings</h2><span className="admin-status-pill admin-status-pill--active">Active</span></div>
        <div className="admin-package-form-grid">
          <label>Business name<input name="businessName" defaultValue={String(settings.businessName ?? "XLINK HOTSPOT")} maxLength={100} required /></label>
          <label>Business contact<input name="businessContact" defaultValue={String(settings.businessContact ?? "")} maxLength={30} /></label>
          <label>Support contact<input name="supportPhone" defaultValue={String(settings.supportPhone ?? "")} maxLength={30} /></label>
          <label>Support hours<input name="supportHours" defaultValue={String(settings.supportHours ?? "")} maxLength={100} /></label>
          <label>Wi-Fi SSID<input name="wifiSsid" defaultValue={String(settings.wifiSsid ?? "XLINK HOTSPOT")} maxLength={32} /></label>
          <label>Currency<select name="currency" defaultValue={String(settings.currency ?? "GHS")}><option value="GHS">GHS / GH₵</option></select></label>
          <label>Timezone<input name="timezone" defaultValue={String(settings.timezone ?? "Africa/Accra")} maxLength={80} /></label>
          <label>
            Customer compensation rate (%)
            <input
              name="customerCompensationRatePercent"
              type="number"
              min="0"
              max="100"
              step="0.1"
              defaultValue={Number(settings.customerCompensationRatePercent ?? 0)}
              required
            />
          </label>
        </div>
        <p className="admin-settings-note">
          Starts at 0%. The saved rate is recorded for future successful purchases only; compensation is tracked for reporting and is not automatically applied to checkout.
        </p>
        <button className="admin-primary-button" type="submit" disabled={actionBusy}>{actionBusy ? "Saving…" : "Save settings"}</button>
      </form>
    </>;
  }
  return null;
}

function AdminPortalModule() {
  const [settings, setSettings] = useState<Record<string, unknown> | null>(null);
  const [previewSize, setPreviewSize] = useState<PortalPreviewSize>("desktop");
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    getAdminSettings()
      .then(({ settings: loadedSettings }) => {
        if (active) setSettings(loadedSettings);
      })
      .catch((cause) => {
        if (active) setError(cause instanceof Error ? cause.message : "Unable to load portal settings.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, []);

  async function savePortal(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setSaving(true);
    setError(null);
    setActionMessage(null);
    try {
      await updateAdminSettings({
        portalName: String(values.get("portalName") ?? "").trim(),
        heroTitle: String(values.get("heroTitle") ?? "").trim(),
        portalMessage: String(values.get("portalMessage") ?? "").trim(),
        logoUrl: String(values.get("logoUrl") ?? "").trim(),
        images: {
          heroUrl: String(values.get("heroUrl") ?? "").trim(),
          packagesUrl: String(values.get("packagesUrl") ?? "").trim(),
        },
        packageDisplayEnabled: values.get("packageDisplayEnabled") === "on",
        layout: {
          sectionOrder: String(values.get("sectionOrder") ?? defaultPortalLayout.sectionOrder),
          heroAlignment: String(values.get("heroAlignment") ?? defaultPortalLayout.heroAlignment),
          heroHeight: String(values.get("heroHeight") ?? defaultPortalLayout.heroHeight),
          advertPosition: String(values.get("advertPosition") ?? defaultPortalLayout.advertPosition),
          advertSize: String(values.get("advertSize") ?? defaultPortalLayout.advertSize),
          packageColumns: Number(values.get("packageColumns") ?? defaultPortalLayout.packageColumns),
          theme: String(values.get("theme") ?? defaultPortalLayout.theme),
          typography: String(values.get("typography") ?? defaultPortalLayout.typography),
        },
      });
      const refreshed = await getAdminSettings();
      setSettings(refreshed.settings);
      setActionMessage("Captive portal updated.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to save portal settings.");
    } finally {
      setSaving(false);
    }
  }

  function previewPortal(form: HTMLFormElement) {
    if (!form.reportValidity()) return;
    const values = new FormData(form);
    const advertisements = Array.isArray(settings?.advertisements)
      ? settings.advertisements
          .filter((advert) => isRecord(advert) && advert.enabled === true)
          .map((advert, index) => ({
            id: String(advert.id ?? `advert-${index + 1}`),
            title: String(advert.title ?? ""),
            description: String(advert.description ?? ""),
            imageUrl: String(advert.imageUrl ?? ""),
            linkUrl: String(advert.linkUrl ?? ""),
          }))
      : [];
    const previewSettings = {
      portalName: String(values.get("portalName") ?? "").trim(),
      heroTitle: String(values.get("heroTitle") ?? "").trim(),
      portalMessage: String(values.get("portalMessage") ?? "").trim(),
      logoUrl: String(values.get("logoUrl") ?? "").trim(),
      images: {
        heroUrl: String(values.get("heroUrl") ?? "").trim(),
        packagesUrl: String(values.get("packagesUrl") ?? "").trim(),
      },
      packageDisplayEnabled: values.get("packageDisplayEnabled") === "on",
      advertScrollDurationSeconds: Number(settings?.advertScrollDurationSeconds ?? 5),
      advertisements,
      layout: {
        sectionOrder: String(values.get("sectionOrder") ?? defaultPortalLayout.sectionOrder),
        heroAlignment: String(values.get("heroAlignment") ?? defaultPortalLayout.heroAlignment),
        heroHeight: String(values.get("heroHeight") ?? defaultPortalLayout.heroHeight),
        advertPosition: String(values.get("advertPosition") ?? defaultPortalLayout.advertPosition),
        advertSize: String(values.get("advertSize") ?? defaultPortalLayout.advertSize),
        packageColumns: Number(values.get("packageColumns") ?? defaultPortalLayout.packageColumns),
        theme: String(values.get("theme") ?? defaultPortalLayout.theme),
        typography: String(values.get("typography") ?? defaultPortalLayout.typography),
      },
    };
    let previewKey: string | null = null;
    try {
      previewKey = `${portalPreviewStoragePrefix}${window.crypto.randomUUID()}`;
      window.localStorage.setItem(previewKey, JSON.stringify({
        expiresAt: Date.now() + 30 * 60 * 1000,
        settings: previewSettings,
      }));
      const nextPreviewUrl = new URL("/", window.location.origin);
      nextPreviewUrl.searchParams.set("portalPreview", previewKey.slice(portalPreviewStoragePrefix.length));
      setPreviewUrl(nextPreviewUrl.toString());
      setError(null);
    } catch (cause) {
      if (previewKey) {
        try {
          window.localStorage.removeItem(previewKey);
        } catch (cleanupCause) {
          console.warn("Unable to clear the failed portal preview draft.", cleanupCause);
        }
      }
      setError(cause instanceof Error ? cause.message : "Unable to open the portal preview.");
    }
  }

  if (loading) return <p className="admin-table-empty" role="status">Loading portal settings…</p>;
  if (error && !settings) return <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>;
  if (!settings) return null;
  const images = settings.images && typeof settings.images === "object"
    ? settings.images as Record<string, unknown>
    : {};
  const layout = settings.layout && typeof settings.layout === "object"
    ? settings.layout as Record<string, unknown>
    : {};

  return (
    <>
      <div className="admin-page-heading">
        <div><h2>Captive portal</h2><p>Edit the customer-facing Wi-Fi landing page and preview it before sharing.</p></div>
        <div className="portal-preview-actions">
          <label className="portal-preview-size-control">
            Preview size
            <select
              value={previewSize}
              onChange={(event) => {
                const nextSize = event.target.value;
                if (nextSize === "desktop" || nextSize === "tablet" || nextSize === "phone") {
                  setPreviewSize(nextSize);
                }
              }}
            >
              <option value="desktop">Desktop</option>
              <option value="tablet">Tablet</option>
              <option value="phone">Phone</option>
            </select>
          </label>
          <button
            className="admin-primary-button"
            type="button"
            form="admin-portal-settings-form"
            onClick={(event) => {
              const form = event.currentTarget.form;
              if (form) previewPortal(form);
            }}
          >
            Preview changes
          </button>
          <Link className="admin-secondary-button" to="/" target="_blank" rel="noreferrer">View live portal</Link>
        </div>
      </div>
      {actionMessage && <p className="admin-feedback" role="status">{actionMessage}</p>}
      {error && <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>}
      <form id="admin-portal-settings-form" className="admin-panel admin-package-form" onSubmit={savePortal}>
        <div className="admin-panel-heading"><h2>Portal branding and content</h2></div>
        <div className="admin-package-form-grid">
          <label>Portal name<input name="portalName" defaultValue={String(settings.portalName ?? "XLINK HOTSPOT")} maxLength={100} required /></label>
          <label>Main headline<input name="heroTitle" defaultValue={String(settings.heroTitle ?? "Stay Connected for Less.")} maxLength={100} required /></label>
          <label>Logo image URL<input name="logoUrl" type="url" defaultValue={String(settings.logoUrl ?? "")} maxLength={2048} /></label>
          <label>Welcome background image URL<input name="heroUrl" type="url" defaultValue={String(images.heroUrl ?? "")} maxLength={2048} /></label>
          <label>Packages background image URL<input name="packagesUrl" type="url" defaultValue={String(images.packagesUrl ?? "")} maxLength={2048} /></label>
        </div>
        <label>Welcome message<textarea name="portalMessage" defaultValue={String(settings.portalMessage ?? "")} maxLength={500} /></label>
        <label className="purchase-gift-toggle">
          <input name="packageDisplayEnabled" type="checkbox" defaultChecked={settings.packageDisplayEnabled !== false} />
          Show packages on the customer portal
        </label>
        <section className="portal-layout-controls">
          <div className="admin-panel-heading"><h3>Portal layout</h3></div>
          <div className="admin-package-form-grid">
            <label>Section order
              <select name="sectionOrder" defaultValue={String(layout.sectionOrder ?? defaultPortalLayout.sectionOrder)}>
                <option value="hero-advertisements-packages">Welcome → adverts → packages</option>
                <option value="hero-packages-advertisements">Welcome → packages → adverts</option>
                <option value="advertisements-hero-packages">Adverts → welcome → packages</option>
                <option value="advertisements-packages-hero">Adverts → packages → welcome</option>
                <option value="packages-hero-advertisements">Packages → welcome → adverts</option>
                <option value="packages-advertisements-hero">Packages → adverts → welcome</option>
              </select>
            </label>
            <label>Welcome alignment
              <select name="heroAlignment" defaultValue={String(layout.heroAlignment ?? defaultPortalLayout.heroAlignment)}>
                <option value="left">Left</option><option value="center">Center</option>
              </select>
            </label>
            <label>Welcome section height
              <select name="heroHeight" defaultValue={String(layout.heroHeight ?? defaultPortalLayout.heroHeight)}>
                <option value="compact">Compact</option><option value="standard">Standard</option><option value="tall">Tall</option>
              </select>
            </label>
            <label>Advert position
              <select name="advertPosition" defaultValue={String(layout.advertPosition ?? defaultPortalLayout.advertPosition)}>
                <option value="left">Left</option><option value="center">Center</option><option value="right">Right</option>
              </select>
            </label>
            <label>Advert size
              <select name="advertSize" defaultValue={String(layout.advertSize ?? defaultPortalLayout.advertSize)}>
                <option value="small">Small</option><option value="medium">Medium</option><option value="large">Large</option>
              </select>
            </label>
            <label>Package columns on desktop
              <select name="packageColumns" defaultValue={String(layout.packageColumns ?? defaultPortalLayout.packageColumns)}>
                <option value="1">1 column</option><option value="2">2 columns</option>
                <option value="3">3 columns</option><option value="4">4 columns</option>
              </select>
            </label>
            <label>Portal color theme
              <select name="theme" defaultValue={String(layout.theme ?? defaultPortalLayout.theme)}>
                <option value="original">Original</option><option value="ocean">Ocean</option>
                <option value="forest">Forest</option><option value="sunset">Sunset</option>
              </select>
            </label>
            <label>Typography
              <select name="typography" defaultValue={String(layout.typography ?? defaultPortalLayout.typography)}>
                <option value="system">System</option><option value="modern">Modern</option><option value="classic">Classic</option>
              </select>
            </label>
          </div>
        </section>
        <p className="admin-settings-note">Images must use an HTTP or HTTPS URL. Leave an image URL blank to use the portal default.</p>
        <button className="admin-primary-button" type="submit" disabled={saving}>{saving ? "Saving…" : "Save portal"}</button>
      </form>
      {previewUrl && (
        <section className="portal-preview-panel" aria-label="Portal preview">
          <div className="admin-panel-heading">
            <h2>{previewSize === "phone" ? "Phone" : previewSize === "tablet" ? "Tablet" : "Desktop"} preview</h2>
            <span>{portalPreviewWidths[previewSize]}px viewport</span>
          </div>
          <div className="portal-preview-frame">
            <iframe
              title={`Unsaved portal preview at ${previewSize} size`}
              src={previewUrl}
              style={{ width: portalPreviewWidths[previewSize], height: 820 }}
            />
          </div>
        </section>
      )}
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


function AdminSmsHub() {
  const { pathname } = useLocation();
  const [tab, setTab] = useState<"send"|"log"|"settings">(
    pathname.includes("bulk") ? "send" : pathname.includes("reminders") ? "settings" : "send"
  );
  const [recipient, setRecipient] = useState("");
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  const [smsError, setSmsError] = useState<string | null>(null);
  const charCount = message.length;
  const segments = Math.ceil(charCount / 160) || 1;

  async function handleSend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSending(true); setSent(null); setSmsError(null);
    try {
      // SMS provider not configured — show informative message
      await new Promise((_, reject) => setTimeout(() => reject(new Error("SMS provider is not configured. Connect an SMS gateway in Settings to enable delivery.")), 300));
    } catch (cause) {
      setSmsError(cause instanceof Error ? cause.message : "Unable to send.");
    } finally { setSending(false); }
  }

  return (
    <div className="admin-sms-hub">
      <div className="admin-page-heading">
        <div><h2>SMS hub</h2><p>Manage outbound messages and notification rules.</p></div>
      </div>

      <div className="admin-sms-status-bar">
        <div className="admin-sms-status-item">
          <span className="admin-status-dot admin-status-dot--inactive" />
          <span>Gateway</span>
          <span className="admin-status-label">Not configured</span>
        </div>
        <div className="admin-sms-status-item">
          <MessageSquare size={16} />
          <span>Credits</span>
          <span className="admin-status-label">—</span>
        </div>
      </div>

      <div className="admin-sms-tabs">
        <button type="button" className={`admin-sms-tab${tab === "send" ? " admin-sms-tab--active" : ""}`} onClick={() => setTab("send")}>
          <Send size={15} /> Send message
        </button>
        <button type="button" className={`admin-sms-tab${tab === "log" ? " admin-sms-tab--active" : ""}`} onClick={() => setTab("log")}>
          <FileText size={15} /> Dispatch log
        </button>
        <button type="button" className={`admin-sms-tab${tab === "settings" ? " admin-sms-tab--active" : ""}`} onClick={() => setTab("settings")}>
          <Settings size={15} /> Rules
        </button>
      </div>

      {tab === "send" && (
        <section className="admin-panel">
          <div className="admin-panel-heading"><h2>Compose message</h2><span>Manual message</span></div>
          <div className="admin-integration-note" role="status">
            <Smartphone size={18} />
            <p>No SMS provider is connected. Configure a gateway in Settings to enable message delivery.</p>
          </div>
          {smsError && <p className="admin-feedback admin-feedback--error" role="alert">{smsError}</p>}
          {sent && <p className="admin-feedback" role="status">{sent}</p>}
          <form className="admin-sms-form" onSubmit={handleSend}>
            <label>
              Recipient phone
              <input type="tel" placeholder="+233 24 XXX XXXX" value={recipient} onChange={(e) => setRecipient(e.target.value)} required />
            </label>
            <label>
              Message
              <textarea rows={4} placeholder="Type your message…" value={message} onChange={(e) => setMessage(e.target.value)} maxLength={918} required />
              <span className="admin-sms-char-count">{charCount} chars · {segments} segment{segments !== 1 ? "s" : ""}</span>
            </label>
            <div className="admin-sms-quick-templates">
              <span>Quick fill:</span>
              <button type="button" onClick={() => setMessage("Your XLINK hotspot account is active. Username: [user] Password: [pass]")}>Credentials</button>
              <button type="button" onClick={() => setMessage("Your XLINK hotspot package expires in 24 hours. Renew at [portal].")}>Expiry reminder</button>
              <button type="button" onClick={() => setMessage("XLINK payment of GH₵[amount] received. Your account is now active.")}>Payment confirm</button>
            </div>
            <button className="admin-primary-button" type="submit" disabled={sending}>{sending ? "Sending…" : <><Send size={15} /> Send message</>}</button>
          </form>
        </section>
      )}

      {tab === "log" && (
        <section className="admin-panel">
          <div className="admin-panel-heading"><h2>Dispatch log</h2><span>Recent outbound SMS</span></div>
          <div className="admin-table-empty">No messages have been dispatched. SMS delivery logs will appear here once a gateway is configured.</div>
        </section>
      )}

      {tab === "settings" && (
        <section className="admin-panel">
          <div className="admin-panel-heading"><h2>Notification rules</h2><span>Automated triggers</span></div>
          <div className="admin-sms-rules-list">
            {[
              { label: "Send credentials on purchase", sub: "Automatically deliver login details after a successful payment." },
              { label: "Package expiry reminder", sub: "Notify customers 24 hours before their package expires." },
              { label: "Failed payment alert", sub: "Alert admins when a payment fails to process." },
              { label: "Account blocked notification", sub: "Notify customer when their account is blocked." },
            ].map((rule) => (
              <div className="admin-sms-rule-row" key={rule.label}>
                <div>
                  <strong>{rule.label}</strong>
                  <p>{rule.sub}</p>
                </div>
                <span className="admin-status-pill admin-status-pill--inactive">Off — no gateway</span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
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

function AdminRouters({ admin }: { admin: AdminIdentity }) {
  const [routers, setRouters] = useState<AdminRouter[]>([]);
  const [packages, setPackages] = useState<AdminPackage[]>([]);
  const [editing, setEditing] = useState<AdminRouter | null>(null);
  const [routerVendor, setRouterVendor] = useState<"mikrotik" | "ruijie">("mikrotik");
  const [packageMappings, setPackageMappings] = useState<AdminRouterMapping[]>([]);
  const [formOpen, setFormOpen] = useState(false);
  const [setupStep, setSetupStep] = useState<1 | 2>(1);
  const [setupRouterState, setSetupRouterState] = useState<"blank" | "working">("blank");
  const [enrollmentRouter, setEnrollmentRouter] = useState<AdminRouter | null>(null);
  const [enrollment, setEnrollment] = useState<AdminRouterEnrollment | null>(null);
  const [enrollmentToken, setEnrollmentToken] = useState<string | null>(null);
  const [installationScript, setInstallationScript] = useState<AdminRouterInstallationScript | null>(null);
  const [onboardingMode, setOnboardingMode] = useState<RouterOnboardingMode>("fresh-xlink");
  const [onboardingStatus, setOnboardingStatus] = useState<AdminRouterOnboardingStatus | null>(null);
  const [onboardingRefreshing, setOnboardingRefreshing] = useState(false);
  const [claimedCredentials, setClaimedCredentials] = useState<ClaimedRouterApiCredentials | null>(null);
  const [claimingCredentials, setClaimingCredentials] = useState(false);
  const [installationDialogOpen, setInstallationDialogOpen] = useState(false);
  const [installationSaving, setInstallationSaving] = useState(false);
  const [installationCopied, setInstallationCopied] = useState(false);
  const [enrollmentLoading, setEnrollmentLoading] = useState(false);
  const [enrollmentSaving, setEnrollmentSaving] = useState(false);
  const [enrollmentError, setEnrollmentError] = useState<string | null>(null);
  const [gatewayRegistration, setGatewayRegistration] = useState<AdminGatewayRegistration | null>(null);
  const [gatewayRegistrations, setGatewayRegistrations] = useState<Record<string, AdminGatewayRegistration>>({});
  const [gatewayPublicKey, setGatewayPublicKey] = useState("");
  const [gatewaySaving, setGatewaySaving] = useState(false);
  const [gatewayReadiness, setGatewayReadiness] = useState<AdminGatewayReadiness>({
    status: "unavailable",
    reason: "Gateway readiness has not been verified.",
  });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [connectionStatuses, setConnectionStatuses] = useState<Record<string, "unknown" | "online" | "offline">>({});
  const [networkRouters, setNetworkRouters] = useState<Record<string, {
    managementConnectionStatus?: string;
    routerOsStatus?: string;
    manageable?: boolean;
    simulated?: boolean;
    managementReason?: string | null;
  }>>({});
  const [connectionStatusMessage, setConnectionStatusMessage] = useState<string | null>(null);
  const canManage = admin.role !== "support";

  const loadRouters = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [routerRecords, packageRecords] = await Promise.all([
        getAdminRouters(),
        getAdminPackages(),
      ]);
      setRouters(routerRecords);
      setPackages(packageRecords);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load router configuration.");
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshGatewayRegistrations = useCallback(async () => {
    try {
      const registrations = await getAdminGatewayRegistrations();
      setGatewayRegistrations(Object.fromEntries(registrations.map((item) => [item.routerId, item])));
      if (enrollmentRouter) {
        setGatewayRegistration(
          registrations.find((item) => item.routerId === enrollmentRouter.id) ?? null,
        );
      }
    } catch (cause) {
      setConnectionStatusMessage(cause instanceof Error ? cause.message : "Unable to retrieve gateway status.");
    }
  }, [enrollmentRouter]);

  useEffect(() => {
    if (!enrollmentRouter) return;
    let active = true;
    const refreshEnrollmentStatus = async () => {
      try {
        const status = await getAdminRouterEnrollment(enrollmentRouter.id);
        if (!active) return;
        setEnrollment(status);
        setRouters((current) => current.map((router) =>
          router.id === enrollmentRouter.id
            ? {
                ...router,
                registrationStatus: status.status === "expired" ? "pending" : status.status,
              }
            : router
        ));
      } catch (cause) {
        if (active) {
          setEnrollmentError(cause instanceof Error ? cause.message : "Unable to refresh router enrollment status.");
        }
      }
    };
    void refreshEnrollmentStatus();
    const intervalId = window.setInterval(() => void refreshEnrollmentStatus(), 15000);
    return () => {
      active = false;
      window.clearInterval(intervalId);
    };
  }, [enrollmentRouter?.id]);

  useEffect(() => {
    let active = true;
    const refreshConnectionStatuses = async () => {
      try {
        const network = await getAdminNetwork();
        if (!active) return;
        setConnectionStatuses(
          Object.fromEntries(
            network.routers.map((router) => [
              router.id,
              router.manageable === true && router.status === "online" ? "online" : router.status === "offline" ? "offline" : "unknown",
            ]),
          ),
        );
        setNetworkRouters(
          Object.fromEntries(
            network.routers.map((router) => [
              router.id,
              {
                managementConnectionStatus: router.managementConnectionStatus,
                routerOsStatus: router.routerOsStatus,
                manageable: router.manageable,
                simulated: router.simulated,
                managementReason: router.managementReason,
              },
            ]),
          ),
        );
        setConnectionStatusMessage(network.unavailableReason || null);
      } catch (cause) {
        if (active) {
          setConnectionStatuses({});
          setNetworkRouters({});
          setConnectionStatusMessage(cause instanceof Error ? cause.message : "Unable to retrieve live router status.");
        }
      }
    };
    void loadRouters();
    void refreshConnectionStatuses();
    void refreshGatewayRegistrations();
    const intervalId = window.setInterval(() => void refreshConnectionStatuses(), 15000);
    const gatewayIntervalId = window.setInterval(() => void refreshGatewayRegistrations(), 15000);
    return () => {
      active = false;
      window.clearInterval(intervalId);
      window.clearInterval(gatewayIntervalId);
    };
  }, [loadRouters, refreshGatewayRegistrations]);

  useEffect(() => {
    let active = true;
    const refresh = () => {
      void getAdminGatewayReadiness()
        .then((readiness) => {
          if (active) setGatewayReadiness(readiness);
        })
        .catch((cause) => {
          if (active) {
            setGatewayReadiness({
              status: "unavailable",
              reason: cause instanceof Error ? cause.message : "Gateway readiness could not be verified.",
            });
          }
        });
    };
    refresh();
    const intervalId = window.setInterval(refresh, 15000);
    return () => {
      active = false;
      window.clearInterval(intervalId);
    };
  }, []);

  function openCreateForm() {
    setEditing(null);
    setRouterVendor("mikrotik");
    setPackageMappings([]);
    setSetupStep(1);
    setSetupRouterState("blank");
    setFormOpen(true);
    setMessage(null);
  }

  function openEditForm(router: AdminRouter) {
    setEditing(router);
    setRouterVendor(router.vendor === "ruijie" ? "ruijie" : "mikrotik");
    setPackageMappings(router.hotspotSettings.packageMappings.map((mapping) => ({ ...mapping })));
    setSetupStep(1);
    setSetupRouterState(router.setupProfile.routerState);
    setFormOpen(true);
    setMessage(null);
  }

  async function openEnrollment(router: AdminRouter) {
    setEnrollmentRouter(router);
    setEnrollment(null);
    setEnrollmentToken(null);
    setInstallationScript(null);
    setInstallationDialogOpen(false);
    setInstallationCopied(false);
    setEnrollmentError(null);
    setGatewayRegistration(null);
    setGatewayPublicKey("");
    setEnrollmentLoading(true);
    try {
      const [status, registration] = await Promise.all([
        getAdminRouterEnrollment(router.id),
        getAdminRouterGatewayRegistration(router.id),
      ]);
      setEnrollment(status);
      setGatewayRegistration(registration);
      if (registration) {
        setGatewayRegistrations((current) => ({ ...current, [router.id]: registration }));
      }
    } catch (cause) {
      setEnrollmentError(cause instanceof Error ? cause.message : "Unable to load router enrollment status.");
    } finally {
      setEnrollmentLoading(false);
    }
  }

  function closeEnrollment() {
    setEnrollmentRouter(null);
    setEnrollment(null);
    setEnrollmentToken(null);
    setInstallationScript(null);
    setInstallationDialogOpen(false);
    setInstallationCopied(false);
    setEnrollmentError(null);
    setGatewayRegistration(null);
    setGatewayPublicKey("");
  }

  async function handleCreateEnrollment() {
    if (!enrollmentRouter) return;
    setEnrollmentSaving(true);
    setEnrollmentError(null);
    setEnrollmentToken(null);
    try {
      const result = await createAdminRouterEnrollment(enrollmentRouter.id);
      const { token, ...status } = result.enrollment;
      setEnrollment(status);
      setEnrollmentToken(token);
      setRouters((current) => current.map((router) =>
        router.id === enrollmentRouter.id
          ? { ...router, registrationStatus: "pending" }
          : router
      ));
    } catch (cause) {
      setEnrollmentError(cause instanceof Error ? cause.message : "Unable to create router enrollment.");
    } finally {
      setEnrollmentSaving(false);
    }
  }

  async function handleGenerateInstallationScript(regenerate = false, routerOverride?: AdminRouter) {
    const targetRouter = routerOverride ?? enrollmentRouter;
    if (!targetRouter) return;
    if (
      regenerate &&
      !window.confirm("Regenerate this script? The previous installation authorization will stop working.")
    ) return;
    setInstallationSaving(true);
    setEnrollmentError(null);
    setInstallationCopied(false);
    try {
      const generated = await createAdminRouterInstallationScript(targetRouter.id, { mode: onboardingMode });
      setInstallationScript(generated);
      setInstallationDialogOpen(true);
      void refreshOnboardingStatus(targetRouter.id);
      const registered = routerOverride
        ? routerOverride.registrationStatus === "registered"
        : enrollment?.status === "registered";
      setEnrollmentRouter(targetRouter);
      setGatewayRegistration(gatewayRegistrations[targetRouter.id] ?? null);
      setEnrollment((current) => current?.routerId === targetRouter.id
        ? {
            ...current,
            status: registered ? "registered" : "pending",
            expiresAt: generated.expiresAt,
          }
        : {
            routerId: targetRouter.id,
            status: registered ? "registered" : "pending",
            createdAt: new Date().toISOString(),
            expiresAt: generated.expiresAt,
            registeredAt: targetRouter.registeredAt ?? null,
          });
      setRouters((current) => current.map((router) =>
        router.id === targetRouter.id
          ? { ...router, registrationStatus: registered ? "registered" : "pending" }
          : router
      ));
    } catch (cause) {
      setEnrollmentError(cause instanceof Error ? cause.message : "Unable to generate the RouterOS installation script.");
    } finally {
      setInstallationSaving(false);
    }
  }

  async function refreshOnboardingStatus(routerId: string) {
    setOnboardingRefreshing(true);
    try {
      const status = await getAdminRouterOnboardingStatus(routerId);
      setOnboardingStatus(status);
    } catch {
      setOnboardingStatus(null);
    } finally {
      setOnboardingRefreshing(false);
    }
  }

  async function handleCopyInstallationScript() {
    if (!installationScript) return;
    try {
      await copyTextToClipboard(installationScript.script);
      setInstallationCopied(true);
    } catch (cause) {
      setEnrollmentError(cause instanceof Error ? cause.message : "Unable to copy the installation script.");
    }
  }

  async function handleRevokeEnrollment() {
    if (!enrollmentRouter || !window.confirm("Revoke this pending enrollment request? Its token will stop working.")) return;
    setEnrollmentSaving(true);
    setEnrollmentError(null);
    setEnrollmentToken(null);
    setInstallationScript(null);
    setInstallationDialogOpen(false);
    setInstallationCopied(false);
    try {
      const status = await revokeAdminRouterEnrollment(enrollmentRouter.id);
      setEnrollment(status);
      setRouters((current) => current.map((router) =>
        router.id === enrollmentRouter.id
          ? { ...router, registrationStatus: "unregistered", registeredAt: null }
          : router
      ));
    } catch (cause) {
      setEnrollmentError(cause instanceof Error ? cause.message : "Unable to revoke router enrollment.");
    } finally {
      setEnrollmentSaving(false);
    }
  }

  function updateGatewayRegistration(registration: AdminGatewayRegistration) {
    setGatewayRegistration(registration);
    setGatewayRegistrations((current) => ({ ...current, [registration.routerId]: registration }));
  }

  async function handleRegisterGateway() {
    if (!enrollmentRouter || !gatewayPublicKey.trim()) return;
    setGatewaySaving(true);
    setEnrollmentError(null);
    try {
      const result = await registerAdminRouterGateway(enrollmentRouter.id, gatewayPublicKey.trim());
      updateGatewayRegistration(result.registration);
      setGatewayPublicKey("");
    } catch (cause) {
      setEnrollmentError(cause instanceof Error ? cause.message : "Unable to register this router with the gateway.");
    } finally {
      setGatewaySaving(false);
    }
  }

  async function handleProvisionGateway() {
    if (!enrollmentRouter) return;
    setGatewaySaving(true);
    setEnrollmentError(null);
    try {
      const result = await provisionAdminRouterGateway(enrollmentRouter.id);
      updateGatewayRegistration(result.registration);
    } catch (cause) {
      setEnrollmentError(cause instanceof Error ? cause.message : "Unable to queue gateway peer provisioning.");
    } finally {
      setGatewaySaving(false);
    }
  }

  async function handleRevokeGateway() {
    if (!enrollmentRouter || !window.confirm("Revoke this router's WireGuard peer? XLINK will queue removal from the gateway.")) return;
    setGatewaySaving(true);
    setEnrollmentError(null);
    try {
      const result = await revokeAdminRouterGateway(enrollmentRouter.id);
      updateGatewayRegistration(result.registration);
    } catch (cause) {
      setEnrollmentError(cause instanceof Error ? cause.message : "Unable to queue gateway peer revocation.");
    } finally {
      setGatewaySaving(false);
    }
  }

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const submitter = event.nativeEvent instanceof SubmitEvent
      ? event.nativeEvent.submitter
      : null;
    const generateCommandAfterSave = submitter instanceof HTMLButtonElement &&
      submitter.value === "generate-installation-command";
    const routerData: AdminRouterInput = {
      displayName: String(form.get("displayName") ?? "").trim(),
      location: String(form.get("location") ?? "").trim(),
      vendor: String(form.get("vendor")) === "ruijie" ? "ruijie" : "mikrotik",
      managementMode: String(form.get("managementMode")) === "cloud" ? "cloud" : "private-network",
      managementAddress: String(form.get("managementAddress") ?? "").trim(),
      deviceModel: String(form.get("deviceModel") ?? "").trim(),
      firmwareVersion: String(form.get("firmwareVersion") ?? "").trim(),
      hotspotSettings: {
        ssid: String(form.get("ssid") ?? "").trim(),
        portalProfile: String(form.get("portalProfile") ?? "").trim(),
        packageMappings,
      },
      setupProfile: {
        routerState: String(form.get("routerState")) === "working" ? "working" : "blank",
        wifiVouchers: form.get("wifiVouchers") === "on",
        pppoeLines: form.get("pppoeLines") === "on",
        brandedPortal: form.get("brandedPortal") === "on",
        blockHotspotSharing: form.get("blockHotspotSharing") === "on",
        capacity: ["S", "M", "L", "XL"].includes(String(form.get("capacity")))
          ? String(form.get("capacity")) as "S" | "M" | "L" | "XL"
          : "S",
        loginPageAddress: String(form.get("loginPageAddress") ?? "").trim(),
        officeNetwork: form.get("officeNetwork") === "on",
        internetPort: String(form.get("internetPort") ?? "ether1"),
      },
      enabled: form.get("enabled") === "on",
    };
    if (
      packageMappings.some((mapping) => !mapping.packageId || !mapping.profileName.trim()) ||
      new Set(packageMappings.map((mapping) => mapping.packageId)).size !== packageMappings.length
    ) {
      setError("Choose a package and enter a unique router profile for each mapping.");
      return;
    }

    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      let gatewayRevocation: AdminGatewayRevocation | undefined;
      let createdRouter: AdminRouter | null = null;
      if (editing) {
        gatewayRevocation = (await updateAdminRouter(editing.id, routerData)).gatewayRevocation;
      } else {
        createdRouter = await createAdminRouter(routerData);
      }
      setMessage(
        gatewayRevocation?.status === "pending"
          ? `${editing ? "Router profile updated." : "Router profile created."} Gateway peer revocation is pending; the peer may remain authorized until the gateway agent removes it.`
          : editing
            ? "Router profile updated."
            : "Router profile created.",
      );
      setEditing(null);
      setFormOpen(false);
      setSetupStep(1);
      await loadRouters();
      if (generateCommandAfterSave && createdRouter) {
        await openEnrollment(createdRouter);
        await handleGenerateInstallationScript(false, createdRouter);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to save router profile.");
    } finally {
      setSaving(false);
    }
  }

  async function handleDisable(router: AdminRouter) {
    if (!window.confirm(`Disable ${router.displayName}? This only disables the saved profile.`)) return;
    setError(null);
    setMessage(null);
    try {
      const result = await disableAdminRouter(router.id);
      setMessage(
        result.gatewayRevocation.status === "pending"
          ? `${router.displayName} profile disabled. Gateway peer revocation is pending; the peer may remain authorized until the gateway agent removes it.`
          : `${router.displayName} profile disabled.`,
      );
      await loadRouters();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to disable router profile.");
    }
  }

  return (
    <div className="admin-routers-page">
      <div className="admin-page-heading">
        <div><h2>Router profiles</h2><p>Save MikroTik and Ruijie connection and hotspot settings.</p></div>
        {canManage && <button type="button" className="admin-primary-button" onClick={openCreateForm}><Plus size={17} /> Add router</button>}
      </div>
      <section className="admin-integration-note" role="status">
        <Network size={20} />
        <p>Saved profiles are inventory only. The site-level RouterOS connector status below refreshes every 15 seconds; it does not verify a per-router WireGuard connection. Router credentials stay server-side. {connectionStatusMessage || "Router connection status has not been checked yet."}</p>
      </section>
      {error && <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>}
      {message && <p className="admin-feedback" role="status">{message}</p>}
      <section className="admin-integration-note router-gateway-status" role="status" aria-label="Router gateway readiness">
        <Network size={20} />
        <p><strong>Gateway {gatewayReadiness.status}.</strong> {gatewayReadiness.reason} Installation commands are available for enabled MikroTik profiles when the gateway is ready. The downloaded configuration checks RouterOS 7.x and WireGuard support before making router changes.</p>
      </section>
      {enrollmentRouter && (
        <section className="admin-panel router-enrollment-panel" aria-label={`Enrollment for ${enrollmentRouter.displayName}`}>
          <div className="admin-panel-heading">
            <h2>Router enrollment · {enrollmentRouter.displayName}</h2>
            <button type="button" className="admin-secondary-button" onClick={closeEnrollment}>Close</button>
          </div>
          {enrollmentError && <p className="admin-feedback admin-feedback--error" role="alert">{enrollmentError}</p>}
          {enrollmentLoading ? (
            <p className="admin-table-empty" role="status">Loading enrollment status…</p>
          ) : enrollment && (
            <>
              <p><strong>Registration:</strong> {
                enrollment.status === "registered" ? "Registered" :
                  enrollment.status === "pending" ? "Enrollment pending" :
                    enrollment.status === "expired" ? "Enrollment expired" : "Not enrolled"
              }</p>
              <p><strong>WireGuard status:</strong> {gatewayRegistration?.status === "connected" ? "Connected — verified by a recent WireGuard handshake." : gatewayRegistration?.status === "revoked" ? "Revoked." : "Not verified."}</p>
              {gatewayRegistration && (
                <section className="admin-integration-note" aria-label="WireGuard peer status">
                  <div>
                    <p><strong>Peer provisioning:</strong> {gatewayRegistration.provisioningStatus.replace(/_/g, " ")}</p>
                    <p><strong>Tunnel IP:</strong> <code>{gatewayRegistration.tunnelAddress}</code></p>
                    <p><strong>Public key fingerprint:</strong> <code>{gatewayRegistration.publicKeyFingerprint ?? "Unavailable"}</code></p>
                    <p><strong>Allowed IPs:</strong> {gatewayRegistration.allowedIps.length ? gatewayRegistration.allowedIps.join(", ") : "No verified peer route"}</p>
                    <p><strong>Last handshake:</strong> {gatewayRegistration.lastHandshakeAt ? new Date(gatewayRegistration.lastHandshakeAt).toLocaleString() : "None verified"}</p>
                    <p><strong>Last agent heartbeat:</strong> {gatewayRegistration.lastAgentHeartbeatAt ? new Date(gatewayRegistration.lastAgentHeartbeatAt).toLocaleString() : "None received"}</p>
                    {gatewayRegistration.statusReason && <p><strong>Status detail:</strong> {gatewayRegistration.statusReason.replace(/_/g, " ")}</p>}
                  </div>
                </section>
              )}
              {canManage && enrollment.status === "registered" && (
                <section className="admin-panel" aria-label="WireGuard peer controls">
                  {!gatewayRegistration || gatewayRegistration.provisioningStatus === "revoked" ? (
                    <>
                      <label>Router-generated WireGuard public key
                        <input
                          value={gatewayPublicKey}
                          onChange={(event) => setGatewayPublicKey(event.target.value)}
                          maxLength={44}
                          autoComplete="off"
                          spellCheck={false}
                          placeholder="Paste the router public key (never a private key)"
                        />
                      </label>
                      <p>Generate the key pair on the router. XLINK accepts only the public key; the private key must remain on the router.</p>
                      <button
                        type="button"
                        className="admin-primary-button"
                        disabled={gatewaySaving || !gatewayPublicKey.trim()}
                        onClick={() => void handleRegisterGateway()}
                      >{gatewaySaving ? "Registering…" : "Register WireGuard peer"}</button>
                    </>
                  ) : (
                    <div className="router-wizard-actions">
                      {gatewayRegistration.active &&
                        !["queued", "provisioning", "provisioned", "revocation_pending"].includes(gatewayRegistration.provisioningStatus) && (
                          <button
                            type="button"
                            className="admin-primary-button"
                            disabled={gatewaySaving}
                            onClick={() => void handleProvisionGateway()}
                          >{gatewaySaving ? "Queueing…" : gatewayRegistration.provisioningStatus === "failed" ? "Retry peer provisioning" : "Provision peer"}</button>
                        )}
                      {(gatewayRegistration.active || gatewayRegistration.provisioningStatus === "revocation_failed") &&
                        gatewayRegistration.provisioningStatus !== "revocation_pending" && (
                        <button
                          type="button"
                          className="admin-secondary-button"
                          disabled={gatewaySaving}
                          onClick={() => void handleRevokeGateway()}
                        >{gatewaySaving ? "Queueing…" : gatewayRegistration.provisioningStatus === "revocation_failed" ? "Retry peer revocation" : "Revoke Registration"}</button>
                      )}
                    </div>
                  )}
                  {gatewayReadiness.status !== "available" && (
                    <p role="status">Jobs may remain queued until the authenticated gateway agent is online.</p>
                  )}
                </section>
              )}
              {enrollment.status === "pending" && (
                <p><strong>Token expires:</strong> {enrollment.expiresAt ? new Date(enrollment.expiresAt).toLocaleString() : "Expiry unavailable"}</p>
              )}
              {enrollmentToken && (
                <div className="router-enrollment-token" role="status">
                  <strong>Enrollment token · shown only once</strong>
                  <code>{enrollmentToken}</code>
                  <small>It is held only in this page's memory and is not saved in browser storage.</small>
                </div>
              )}
              <div className="router-install-command">
                <strong>One-command MikroTik installation</strong>
                <p>Generate a one-time command for WinBox Terminal. It downloads this router's personalized configuration over verified HTTPS and registers the router's WireGuard public key.</p>
                <fieldset className="router-setup-fieldset">
                  <legend>Onboarding mode</legend>
                  <label className="router-choice">
                    <input
                      type="radio"
                      name="onboardingMode"
                      value="fresh-xlink"
                      checked={onboardingMode === "fresh-xlink"}
                      onChange={() => setOnboardingMode("fresh-xlink")}
                    />
                    <span>
                      <strong>Fresh XLINK-only (RB760iGS / RouterOS 7.25.2)</strong>
                      <small>No SityLink dependency. Configures xlink-wg, least-privilege xlink-api user, www-ssl:8443, scoped firewall input rule, and bootstrap self-verification callback.</small>
                    </span>
                  </label>
                  <label className="router-choice">
                    <input
                      type="radio"
                      name="onboardingMode"
                      value="preserve-existing"
                      checked={onboardingMode === "preserve-existing"}
                      onChange={() => setOnboardingMode("preserve-existing")}
                    />
                    <span>
                      <strong>Preserve existing config</strong>
                      <small>Adds only XLINK-owned WireGuard resources without changing firewall, API users, or existing hotspot rules.</small>
                    </span>
                  </label>
                </fieldset>
                <p><strong>Router:</strong> {enrollmentRouter.displayName} · <strong>Location:</strong> {enrollmentRouter.location || "Not specified"}</p>
                <p><strong>Router management connector:</strong> {connectionStatuses[enrollmentRouter.id] === "online" ? "Online." : connectionStatuses[enrollmentRouter.id] === "offline" ? "Offline." : "Not verified."} This is separate from WireGuard status.</p>
                {canManage && (
                  <div className="router-wizard-actions">
                    <button
                      type="button"
                      className="admin-primary-button"
                      disabled={
                        installationSaving ||
                        !enrollmentRouter.enabled ||
                        enrollmentRouter.vendor !== "mikrotik" ||
                        (enrollment.status === "registered" && gatewayRegistration?.active === false) ||
                        gatewayReadiness.status !== "available"
                      }
                      onClick={() => void handleGenerateInstallationScript(
                        enrollment.status === "pending" || enrollment.status === "registered",
                      )}
                    >
                      {installationSaving
                        ? "Generating…"
                        : installationScript || enrollment.status === "pending"
                          ? "Generate / Regenerate Installation Command"
                          : "Generate Installation Command"}
                    </button>
                    <button
                      type="button"
                      className="admin-secondary-button"
                      disabled={onboardingRefreshing}
                      onClick={() => void refreshOnboardingStatus(enrollmentRouter.id)}
                    >
                      {onboardingRefreshing ? "Checking…" : "Verify Connection Status"}
                    </button>
                  </div>
                )}
                {onboardingStatus && (
                  <>
                    <dl className="router-installation-details">
                      <div><dt>Overall state</dt><dd><strong>{onboardingStatus.overallState}</strong></dd></div>
                      <div><dt>1. Profile</dt><dd>{onboardingStatus.stages.profile.ready ? "Ready" : "Disabled / invalid"}</dd></div>
                      <div><dt>2. VPS gateway agent</dt><dd>{onboardingStatus.stages.gatewayAgent.status}</dd></div>
                      <div><dt>3. Enrollment</dt><dd>{onboardingStatus.stages.enrollment.status}</dd></div>
                      <div><dt>4. WireGuard tunnel</dt><dd>{onboardingStatus.stages.wireguardTunnel.status}{onboardingStatus.stages.wireguardTunnel.tunnelAddress ? ` (${onboardingStatus.stages.wireguardTunnel.tunnelAddress})` : ""}</dd></div>
                      <div><dt>5. RouterOS bootstrap</dt><dd>{onboardingStatus.stages.routerBootstrap.reported ? `Reported (${onboardingStatus.stages.routerBootstrap.report?.routerOsVersion || "RouterOS 7.x"})` : "Not reported"}</dd></div>
                      <div><dt>6. Management proxy</dt><dd>{onboardingStatus.stages.managementProxy.proxyOnline ? onboardingStatus.stages.managementProxy.routerOsStatus : "Offline / not installed"}</dd></div>
                      <div><dt>Hardware verified</dt><dd>{onboardingStatus.hardwareVerified ? "Yes" : "No"}</dd></div>
                    </dl>
                    {canManage && onboardingStatus.apiCredentialHandoff?.available && !claimedCredentials && (
                      <div className="router-wizard-actions">
                        <button
                          type="button"
                          className="admin-secondary-button"
                          disabled={claimingCredentials}
                          onClick={async () => {
                            setClaimingCredentials(true);
                            setEnrollmentError(null);
                            try {
                              const claimed = await claimAdminRouterApiCredentialHandoff(enrollmentRouter.id);
                              setClaimedCredentials(claimed);
                              await refreshOnboardingStatus(enrollmentRouter.id);
                            } catch (claimErr) {
                              setEnrollmentError(claimErr instanceof Error ? claimErr.message : "Could not claim API credentials.");
                            } finally {
                              setClaimingCredentials(false);
                            }
                          }}
                        >
                          {claimingCredentials ? "Claiming…" : "Claim One-Time API Credentials"}
                        </button>
                      </div>
                    )}
                    {claimedCredentials && claimedCredentials.routerId === enrollmentRouter.id && (
                      <div className="router-installation-details">
                        <p className="router-installation-warning">Save this entry into {claimedCredentials.credentialsFilePath} (mode {claimedCredentials.requiredMode}) on the London VPS now. It is held only in memory and cannot be retrieved again.</p>
                        <textarea
                          className="router-installation-script"
                          readOnly
                          spellCheck={false}
                          value={JSON.stringify({
                            routers: {
                              [claimedCredentials.routerId]: {
                                username: claimedCredentials.username,
                                password: claimedCredentials.password,
                                port: claimedCredentials.port,
                              },
                            },
                          }, null, 2)}
                        />
                        <div className="router-wizard-actions">
                          <button type="button" className="admin-secondary-button" onClick={() => setClaimedCredentials(null)}>
                            Clear Credentials from Screen
                          </button>
                        </div>
                      </div>
                    )}
                    {onboardingStatus.stages.routerBootstrap.tlsActivation && (
                      <div className="router-installation-details">
                        <p><strong>TLS Activation Required ({onboardingStatus.stages.routerBootstrap.tlsActivation.sanExtension})</strong></p>
                        <textarea
                          className="router-installation-script"
                          readOnly
                          spellCheck={false}
                          value={onboardingStatus.stages.routerBootstrap.tlsActivation.routerOsCommands.join("\n")}
                        />
                      </div>
                    )}
                  </>
                )}
                {gatewayReadiness.status !== "available" && <small>{gatewayReadiness.reason}</small>}
                {enrollment.status === "registered" && gatewayRegistration?.active === false && <small>This WireGuard registration is revoked. Re-enrollment requires a new router key; the previous installation authorization cannot restore it.</small>}
              </div>
              {canManage && enrollment.status !== "registered" && (
                <div className="router-wizard-actions">
                  {enrollment.status === "pending" && (
                    <button type="button" className="admin-secondary-button" disabled={enrollmentSaving} onClick={() => void handleRevokeEnrollment()}>
                      {enrollmentSaving ? "Revoking…" : "Revoke request"}
                    </button>
                  )}
                  {enrollment.status !== "pending" && (
                    <button type="button" className="admin-primary-button" disabled={enrollmentSaving} onClick={() => void handleCreateEnrollment()}>
                      {enrollmentSaving ? "Creating…" : "Create enrollment request"}
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      )}
      {installationDialogOpen && installationScript && enrollmentRouter && (
        <div
          className="admin-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="router-installation-title"
          onClick={() => setInstallationDialogOpen(false)}
        >
          <section className="admin-modal router-installation-dialog" onClick={(event) => event.stopPropagation()}>
            <div className="admin-modal-heading">
              <h3 id="router-installation-title">Install {enrollmentRouter.displayName}</h3>
              <button
                type="button"
                className="admin-modal-close"
                aria-label="Close installation dialog"
                onClick={() => setInstallationDialogOpen(false)}
              ><X size={18} /></button>
            </div>
            <dl className="router-installation-details">
              <div><dt>Router</dt><dd>{enrollmentRouter.displayName}</dd></div>
              <div><dt>Location</dt><dd>{enrollmentRouter.location || "Not specified"}</dd></div>
              <div><dt>RouterOS</dt><dd>{enrollmentRouter.firmwareVersion}</dd></div>
              <div><dt>Profile</dt><dd>{enrollmentRouter.enabled ? "Enabled" : "Disabled"}</dd></div>
              <div><dt>Installation authorization expires</dt><dd>{new Date(installationScript.expiresAt).toLocaleString()}</dd></div>
              <div><dt>Installation status</dt><dd>{enrollment?.status === "registered" ? "Enrollment completed" : "Waiting for router enrollment"}</dd></div>
              <div><dt>WireGuard connection</dt><dd>{gatewayRegistration?.status === "connected" ? "Handshake verified" : gatewayRegistration?.provisioningStatus === "queued" || gatewayRegistration?.provisioningStatus === "provisioning" ? "Peer provisioning" : "Not verified"}</dd></div>
              <div><dt>Last handshake</dt><dd>{gatewayRegistration?.lastHandshakeAt ? new Date(gatewayRegistration.lastHandshakeAt).toLocaleString() : "None verified"}</dd></div>
              <div><dt>Router management connector</dt><dd>{connectionStatuses[enrollmentRouter.id] === "online" ? "Online" : connectionStatuses[enrollmentRouter.id] === "offline" ? "Offline" : "Not verified"}</dd></div>
            </dl>
            <ol className="router-installation-instructions">
              <li>Connect to this router through a trusted local management connection and confirm its clock is correct.</li>
              <li>Open WinBox Terminal, paste the single command below, and press Enter before the authorization expires.</li>
              <li>The command waits up to 30 seconds for an active default route, downloads and imports the personalized XLINK configuration, and reports any failure.</li>
              <li>Return here to see enrollment, a gateway-verified WireGuard handshake, and router management connectivity separately.</li>
            </ol>
            <label className="router-installation-script-label" htmlFor="router-installation-script">Complete installation command</label>
            <textarea id="router-installation-script" className="router-installation-script" value={installationScript.script} readOnly spellCheck={false} aria-label="Complete RouterOS installation command" />
            <div className="router-wizard-actions">
              <button type="button" className="admin-primary-button" onClick={() => void handleCopyInstallationScript()}>
                {installationCopied ? <Check size={16} /> : <Copy size={16} />}
                {installationCopied ? "Copied" : "Copy Command"}
              </button>
              <button type="button" className="admin-secondary-button" disabled={installationSaving} onClick={() => void handleGenerateInstallationScript(true)}>
                {installationSaving ? "Regenerating…" : "Regenerate Command"}
              </button>
            </div>
            <p className="router-installation-warning">This command contains short-lived authorization for this router only. Share it only with the intended router operator. Regenerating invalidates the previous command.</p>
          </section>
        </div>
      )}
      {formOpen && (
        <form className="admin-panel admin-package-form" onSubmit={handleSave}>
          <div className="admin-panel-heading"><h2>{editing ? "Router setup" : "Add a router"} · Step {setupStep} of 2</h2></div>
          <div className="router-setup-step" hidden={setupStep !== 1}>
              <fieldset className="router-setup-fieldset">
                <legend>1. Which router is this?</legend>
                <label className="router-choice">
                  <input type="radio" name="routerState" value="blank" checked={setupRouterState === "blank"} onChange={() => setSetupRouterState("blank")} />
                  <span><strong>Blank router</strong><small>Straight from the box or reset. Setup options can include ports, addresses, hotspot, and PPPoE.</small></span>
                </label>
                <label className="router-choice">
                  <input type="radio" name="routerState" value="working" checked={setupRouterState === "working"} onChange={() => setSetupRouterState("working")} />
                  <span><strong>Router already working</strong><small>Preserve its existing setup. Live login integration requires a compatible router connector.</small></span>
                </label>
              </fieldset>
              <fieldset className="router-setup-fieldset">
                <legend>2. What should it offer?</legend>
                <label className="router-choice"><input type="checkbox" name="wifiVouchers" defaultChecked={editing?.setupProfile.wifiVouchers ?? true} /><span><strong>Wi-Fi with vouchers</strong><small>Intended hotspot network: 192.168.90.0/24.</small></span></label>
                <label className="router-choice"><input type="checkbox" name="pppoeLines" defaultChecked={editing?.setupProfile.pppoeLines ?? false} /><span><strong>PPPoE lines</strong><small>Intended customer network: 192.168.91.0/24.</small></span></label>
                <label className="router-choice"><input type="checkbox" name="brandedPortal" defaultChecked={editing?.setupProfile.brandedPortal ?? true} /><span><strong>Your Xlink login page</strong><small>Branding, packages, vouchers, and payment options belong in the future portal settings.</small></span></label>
                <label className={`router-choice${setupRouterState === "working" ? " router-choice--disabled" : ""}`}>
                  <input type="checkbox" name="blockHotspotSharing" defaultChecked={editing?.setupProfile.blockHotspotSharing ?? false} disabled={setupRouterState === "working"} />
                  <span><strong>Stop hotspot sharing</strong><small>Blank routers only. Prevent one paid device from sharing the connection.</small></span>
                </label>
              </fieldset>
              <fieldset className="router-setup-fieldset">
                <legend>3. How busy will it get?</legend>
                <label>Peak connected devices<select name="capacity" defaultValue={editing?.setupProfile.capacity ?? "S"}>
                  <option value="S">S · Small · Up to 200</option>
                  <option value="M">M · Medium · 200–500</option>
                  <option value="L">L · Large · 500–1,000</option>
                  <option value="XL">XL · Campus · More than 1,000</option>
                </select></label>
              </fieldset>
              <button className="admin-primary-button" type="button" onClick={() => setSetupStep(2)}>Continue to addresses <ArrowRight size={16} /></button>
          </div>
          <div className="router-setup-step" hidden={setupStep !== 2}>
              <p className="router-setup-step-label">Step 2 of 2 · Set up router details</p>
              <div className="admin-package-form-grid">
                <label>Router name<input name="displayName" defaultValue={editing?.displayName ?? ""} required maxLength={100} /></label>
                <label>Location / site<input name="location" defaultValue={editing?.location ?? ""} maxLength={120} placeholder="e.g. North Campus" /></label>
                <label>Vendor<select name="vendor" value={routerVendor} onChange={(event) => setRouterVendor(event.target.value === "ruijie" ? "ruijie" : "mikrotik")}><option value="mikrotik">MikroTik</option><option value="ruijie">Ruijie</option></select></label>
                <label>Management mode<select name="managementMode" defaultValue={editing?.managementMode ?? "private-network"}><option value="private-network">Private network</option><option value="cloud">Cloud-managed</option></select></label>
                <label>Management host or URL<input name="managementAddress" type="text" defaultValue={editing?.managementAddress ?? ""} placeholder="192.168.88.1 or https://cloud.example" required maxLength={255} autoComplete="off" /></label>
                <label>Device model<input name="deviceModel" defaultValue={editing?.deviceModel ?? ""} maxLength={100} /></label>
                {routerVendor === "mikrotik" ? (
                  <label>Saved RouterOS version (reference only)<input name="firmwareVersion" defaultValue={editing?.firmwareVersion ?? ""} maxLength={80} placeholder="Optional; detected by installer" /><small>Installer compatibility is determined on-device at runtime, not from this saved value.</small></label>
                ) : (
                  <label>Firmware version<input name="firmwareVersion" defaultValue={editing?.firmwareVersion ?? ""} maxLength={80} /></label>
                )}
                <label>Login page address (optional)<input name="loginPageAddress" defaultValue={editing?.setupProfile.loginPageAddress ?? ""} placeholder="login.example.com" maxLength={253} /></label>
                <label>Internet port<select name="internetPort" defaultValue={editing?.setupProfile.internetPort ?? "ether1"}>{Array.from({ length: 16 }, (_value, index) => <option key={index + 1} value={`ether${index + 1}`}>ether{index + 1}</option>)}</select></label>
                <label className={`admin-toggle-field${setupRouterState === "working" ? " router-choice--disabled" : ""}`}><input name="officeNetwork" type="checkbox" defaultChecked={editing?.setupProfile.officeNetwork ?? false} disabled={setupRouterState === "working"} /> Private office network on the last port (blank routers, 2+ ports only)</label>
                <label>Hotspot SSID<input name="ssid" defaultValue={editing?.hotspotSettings.ssid ?? ""} maxLength={32} /></label>
                <label>Hotspot / portal profile<input name="portalProfile" defaultValue={editing?.hotspotSettings.portalProfile ?? ""} maxLength={80} /></label>
                <label className="admin-toggle-field"><input name="enabled" type="checkbox" defaultChecked={editing?.enabled ?? true} /> Profile enabled</label>
              </div>
              <section className="admin-integration-note router-command-notice" role="status">
                <Network size={20} />
                <p>Save an enabled MikroTik profile first, or choose Save and Generate Installation Command. Runtime checks on the router decide whether its RouterOS version and WireGuard features are compatible.</p>
              </section>
              <div className="router-setup-summary">
                <p><strong>Intended Wi-Fi subnet:</strong> 192.168.90.0/24</p>
                <p><strong>Intended PPPoE subnet:</strong> 192.168.91.0/24</p>
                <p><strong>Internet port:</strong> selected above</p>
              </div>
              <div className="router-wizard-actions">
                <button className="admin-secondary-button" type="button" onClick={() => setSetupStep(1)}>Back</button>
                <button className="admin-primary-button" type="submit" disabled={saving}>{saving ? "Saving…" : "Save setup profile"}</button>
                {!editing && routerVendor === "mikrotik" && (
                  <button
                    className="admin-primary-button"
                    type="submit"
                    name="submitAction"
                    value="generate-installation-command"
                    disabled={saving || gatewayReadiness.status !== "available"}
                    title={gatewayReadiness.status !== "available" ? gatewayReadiness.reason : undefined}
                  >{saving ? "Saving…" : "Save and Generate Installation Command"}</button>
                )}
              </div>
          </div>
          <div className="router-package-mappings" hidden={setupStep !== 2}>
            <div className="admin-panel-heading">
              <h3>Package profile mappings</h3>
              <button
                type="button"
                className="admin-secondary-button"
                onClick={() => setPackageMappings((current) => [...current, { packageId: "", profileName: "" }])}
              ><Plus size={16} /> Add mapping</button>
            </div>
            {packageMappings.map((mapping, index) => (
              <div className="router-mapping-row" key={`${mapping.packageId}-${index}`}>
                <label>Hotspot package<select
                  value={mapping.packageId}
                  onChange={(event) => setPackageMappings((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, packageId: event.target.value } : item))}
                  required
                >
                  <option value="">Select a package</option>
                  {packages.map((plan) => <option key={plan.id} value={plan.id}>{plan.name}{plan.enabled ? "" : " (disabled)"}</option>)}
                </select></label>
                <label>Router profile name<input
                  value={mapping.profileName}
                  onChange={(event) => setPackageMappings((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, profileName: event.target.value } : item))}
                  required
                  maxLength={80}
                /></label>
                <button className="admin-secondary-button router-mapping-remove" type="button" aria-label="Remove package mapping" onClick={() => setPackageMappings((current) => current.filter((_item, itemIndex) => itemIndex !== index))}><X size={16} /></button>
              </div>
            ))}
            {packageMappings.length === 0 && <p className="admin-table-empty">No package mappings added.</p>}
          </div>
        </form>
      )}
      <section className="admin-panel">
        <div className="admin-panel-heading"><h2>Saved profiles</h2><span>{routers.length} routers</span></div>
        {loading ? <p className="admin-table-empty" role="status">Loading router profiles…</p> : routers.length === 0 ? (
          <p className="admin-table-empty">No router profiles saved yet.</p>
        ) : (
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead><tr><th>Router</th><th>Vendor / model</th><th>Management</th><th>SSID / profile</th><th>Registration / site connector</th><th>Actions</th></tr></thead>
              <tbody>{routers.map((router) => {
                const connectorStatus = connectionStatuses[router.id] ?? "unknown";
                const registrationStatus = router.registrationStatus ?? "unregistered";
                const gatewayRegistration = gatewayRegistrations[router.id];
                const isGatewayConnected = gatewayRegistration?.active === true &&
                  gatewayRegistration.status === "connected";
                const registrationLabel = isGatewayConnected
                  ? "WireGuard connected"
                  : gatewayRegistration?.provisioningStatus === "revocation_pending"
                    ? "Peer revocation queued"
                    : gatewayRegistration?.provisioningStatus === "revocation_failed"
                      ? "Peer revocation failed"
                      : gatewayRegistration?.provisioningStatus === "queued" ||
                          gatewayRegistration?.provisioningStatus === "provisioning"
                        ? "Peer provisioning"
                        : gatewayRegistration?.provisioningStatus === "failed"
                          ? "Peer provisioning failed"
                        : gatewayRegistration?.status === "revoked"
                          ? "Peer revoked"
                          : gatewayRegistration
                            ? "Peer registered · offline"
                            : registrationStatus === "pending"
                              ? "Enrollment pending"
                              : registrationStatus === "registered"
                                ? "Router enrolled"
                                : "Not enrolled";
                const networkRouter = networkRouters[router.id];
                const isManageable = networkRouter?.manageable === true && connectorStatus === "online";
                const connectorLabel = isManageable
                  ? (networkRouter?.simulated ? "RouterOS manageable (simulated)" : "RouterOS manageable")
                  : networkRouter?.managementConnectionStatus === "connected" &&
                      networkRouter?.routerOsStatus === "authentication_failed"
                    ? "Connector up · RouterOS auth failed"
                    : networkRouter?.managementConnectionStatus === "connected" &&
                        networkRouter?.routerOsStatus === "certificate_error"
                      ? "Connector up · TLS error"
                      : networkRouter?.managementConnectionStatus === "connected" &&
                          networkRouter?.routerOsStatus === "timeout"
                        ? "Connector up · RouterOS timed out"
                        : networkRouter?.managementConnectionStatus === "connected" &&
                            networkRouter?.routerOsStatus !== "authenticated"
                          ? "Connector up · RouterOS unverified"
                          : connectorStatus === "offline"
                            ? "Management offline"
                            : "Management not verified";
                const registrationPill = isGatewayConnected
                  ? "active"
                  : gatewayRegistration?.status === "revoked"
                    ? "inactive"
                    : gatewayRegistration || registrationStatus === "pending"
                    ? "warning"
                    : "inactive";
                const connectorPill = isManageable
                  ? "active"
                  : connectorStatus === "offline" || networkRouter?.managementConnectionStatus === "connected"
                    ? "inactive"
                    : "neutral";
                return (
                <tr key={router.id}>
                  <td><strong>{router.displayName}</strong><small>{router.location || router.managementAddress}</small></td>
                  <td>{router.vendor === "ruijie" ? "Ruijie" : router.vendor === "mikrotik" ? "MikroTik" : "Unspecified"}<small>{router.deviceModel || "Model not specified"}</small></td>
                  <td>{router.managementMode === "cloud" ? "Cloud" : "Private network"}<small>{router.firmwareVersion || "Version not specified"}</small></td>
                  <td>{router.hotspotSettings.ssid || "SSID not configured"}<small>{router.hotspotSettings.packageMappings.length} package mappings</small></td>
                  <td>
                    <div className="admin-router-status-stack">
                      <span className={`admin-status-pill admin-status-pill--${registrationPill}`}>{registrationLabel}</span>
                      {gatewayRegistration && <small>{gatewayRegistration.tunnelAddress} · {gatewayRegistration.lastHandshakeAt ? `handshake ${new Date(gatewayRegistration.lastHandshakeAt).toLocaleString()}` : "no handshake"}</small>}
                      <span className={`admin-status-pill admin-status-pill--${connectorPill}`}>{connectorLabel}</span>
                      {!isManageable && networkRouter?.managementReason && <small>{networkRouter.managementReason}</small>}
                    </div>
                  </td>
                  <td><div className="admin-table-actions">
                    <Link className="admin-table-link" to={`/admin/routers/${router.id}/${routerSections[0].slug}`}>Features</Link>
                    {canManage && <button type="button" onClick={() => void openEnrollment(router)}>Enrollment</button>}
                    {canManage && router.vendor === "mikrotik" && (
                      <button
                        type="button"
                        disabled={!router.enabled || gatewayReadiness.status !== "available"}
                        title="Generate Installation Command"
                        onClick={() => void handleGenerateInstallationScript(
                          router.registrationStatus !== "unregistered",
                          router,
                        )}
                      >Generate command</button>
                    )}
                    {canManage && <button type="button" onClick={() => openEditForm(router)}>Edit</button>}
                    {canManage && router.enabled && <button type="button" className="admin-table-action-button--danger" onClick={() => void handleDisable(router)}>Disable</button>}
                  </div></td>
                </tr>
              );
              })}</tbody>
            </table>
          </div>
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
        <tbody>{data.vouchers.map((voucher) => <tr key={voucher.code}><td><div className="voucher-code-cell"><code>{voucher.code}</code><button className="admin-table-action-button voucher-copy-button" type="button" aria-label={`Copy voucher code ${voucher.code}`} onClick={() => void handleCopyVoucher(voucher.code)}>{copiedVoucherCode === voucher.code ? <Check size={14} /> : <Copy size={14} />}{copiedVoucherCode === voucher.code ? "Copied" : "Copy"}</button></div></td><td>{voucher.packageName}</td><td>{voucher.disabled ? "Disabled" : voucher.usedAt ? "Redeemed" : "Available"}</td><td>{formatDate(voucher.createdAt)}</td>{canManage && <td>{!voucher.disabled && !voucher.usedAt && <button className="admin-table-action-button" type="button" onClick={() => void handleDisable(() => disableLocalVoucher(voucher.code), "Voucher")}>Disable</button>}</td>}</tr>)}</tbody>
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
      <SiteHeader />
      <main className="info-content">
        <p className="eyebrow"><span /> XLINK HOTSPOT</p>
        <h1>{page === "how-it-works" ? "How it works" : "Support and payments"}</h1>
        {page === "how-it-works" ? (
          <HowItWorks />
        ) : (
          <>
            <PaymentPanel settings={settings} settingsError={settingsError} />
            <p className="support-intro">Need a hand? Reach the Xlink Hotspot support team using the configured contact details below.</p>
            <CustomerMessageForm />
          </>
        )}
        <SiteFooter settings={settings} settingsError={settingsError} />
      </main>
    </div>
  );
}

function CustomerMessageForm() {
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
      const result = await sendCustomerMessage({ name, phone, message });
      setSuccess(result.message);
      setName("");
      setPhone("");
      setMessage("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to send your message.");
    } finally {
      setSending(false);
    }
  }

  return (
    <section className="customer-message-panel" aria-labelledby="customer-message-title">
      <div className="customer-message-heading">
        <MessageSquare size={22} aria-hidden="true" />
        <div>
          <h2 id="customer-message-title">Send us a message</h2>
          <p>Leave your contact number and our team can follow up with you.</p>
        </div>
      </div>
      {success && <p className="customer-message-success" role="status">{success}</p>}
      {error && <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>}
      <form className="customer-message-form" onSubmit={submitMessage}>
        <label>
          Your name
          <input value={name} onChange={(event) => setName(event.target.value)} maxLength={80} autoComplete="name" required />
        </label>
        <label>
          Phone number
          <input value={phone} onChange={(event) => setPhone(event.target.value)} type="tel" maxLength={32} autoComplete="tel" required />
        </label>
        <label>
          Message
          <textarea value={message} onChange={(event) => setMessage(event.target.value)} minLength={5} maxLength={1500} rows={5} required />
        </label>
        <button className="purchase-button" type="submit" disabled={sending}>
          {sending ? "Sending…" : "Send message"}
        </button>
      </form>
    </section>
  );
}

function PaymentReturnPage() {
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
        setError("The payment reference is missing.");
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
        setError(cause instanceof Error ? cause.message : "Unable to check payment status.");
      }
    }

    void poll();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [reference]);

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
      setAutoConnectMessage(
        "Use the Wi-Fi login details in your purchase SMS once it arrives. If it does not arrive, contact support with your reference.",
      );
      return;
    }

    const loginContext: MikroTikLoginContext = context;
    const autoConnectToken = token;
    let active = true;
    setAutoConnectMessage("Payment confirmed. Connecting this device to Wi-Fi…");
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
        setAutoConnectMessage(
          "Automatic sign-in did not complete. Use the Wi-Fi login details in your purchase SMS once it arrives, or contact support with your reference.",
        );
      }
    }

    void connect();
    return () => {
      active = false;
    };
  }, [reference, status?.status, status?.activationStatus]);

  let message = "Checking your payment with the provider…";
  if (error) message = error;
  else if (status?.status === "success" && status.activationStatus === "active") {
    message = `Payment confirmed and ${status.packageName} access is active.`;
  } else if (status?.status === "success" && status.activationStatus === "failed") {
    message = "Payment was confirmed, but hotspot access could not be activated. Please contact support with your reference.";
  } else if (status?.status === "success") {
    message = "Payment confirmed. Hotspot access is still being activated.";
  } else if (status?.status === "failed" || status?.status === "cancelled") {
    message = "Payment was not completed. No hotspot access was activated.";
  } else if (status?.status === "pending") {
    message = "Payment is awaiting confirmation. This page will check again shortly.";
  }
  const smsMessage = status?.smsStatus === "sent"
    ? "SMS request accepted by the provider; handset delivery is not yet confirmed."
    : status?.smsStatus === "failed"
      ? "SMS delivery failed. Please contact support with your payment reference."
      : status?.smsStatus === "not_configured"
        ? "SMS delivery is not configured yet."
        : status?.smsStatus === "pending" && status?.status === "success"
          ? "SMS confirmation is being prepared."
          : null;

  return (
    <div className="info-page">
      <SiteHeader />
      <main className="info-content">
        <p className="eyebrow"><span /> XLINK HOTSPOT</p>
        <h1>Payment status</h1>
        <p role={error ? "alert" : "status"}>{message}</p>
        {autoConnectMessage && <p role="status">{autoConnectMessage}</p>}
        {smsMessage && <p role={status?.smsStatus === "failed" ? "alert" : "status"}>{smsMessage}</p>}
        {status?.reference && <p>Reference: <code>{status.reference}</code></p>}
        <Link className="purchase-button" to="/">Return to home</Link>
      </main>
    </div>
  );
}

function HomePage() {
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
      <section className="portal-packages-hidden" aria-label="Packages">
        Package offers are currently unavailable. Please check back soon.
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
          Previewing unsaved portal changes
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
  return (
    <>
      <ScrollToTop />
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/how-it-works" element={<InfoPage page="how-it-works" />} />
        <Route path="/support" element={<InfoPage page="support" />} />
        <Route path="/payment/return" element={<PaymentReturnPage />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/admin/login" element={<AdminLoginPage />} />
        <Route path="/admin/*" element={<AdminRoot />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </>
  );
}
