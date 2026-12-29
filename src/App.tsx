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
  Menu,
  MessageSquare,
  Network,
  Package,
  Plus,
  Router as RouterIcon,
  Send,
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
            <p className="notice-copy">Choose your package and pay with Mobile Money. No email address required.</p>
            <label>Mobile Money number to pay with<input type="tel" autoComplete="tel" placeholder="024 123 4567" value={phone} onChange={(event) => setPhone(event.target.value)} required /></label>
            <label className="purchase-gift-toggle"><input type="checkbox" checked={buyingForSomeoneElse} onChange={(event) => setBuyingForSomeoneElse(event.target.checked)} /> I’m buying this package for someone else</label>
            {buyingForSomeoneElse && <label>Recipient’s mobile number<input type="tel" autoComplete="tel" placeholder="024 123 4567" value={recipientPhone} onChange={(event) => setRecipientPhone(event.target.value)} required /></label>}
            {error && <p className="admin-feedback admin-feedback--error" role="alert">{error}</p>}
            <button className="purchase-button" type="submit" disabled={saving}>{saving ? "Connecting to checkout…" : "Pay with Mobile Money"}</button>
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
        <Route path="network" element={<Navigate to="/admin/settings/network" replace />} />
        <Route path="customer-messages" element={<AdminCustomerMessages admin={admin} />} />
        <Route path="notifications" element={<NotificationsPage />} />
        <Route path="audit" element={<Navigate to="/admin/settings/support" replace />} />
        <Route path="staff" element={<Navigate to="/admin/settings/team" replace />} />
        <Route path="settings" element={<SettingsPage admin={admin} />} />
        <Route path="settings/:section" element={<SettingsPage admin={admin} />} />
        <Route path="sms" element={<AdminSmsHub />} />
        <Route path="sms/*" element={<AdminSmsHub />} />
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
    <AdminAuthProvider>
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
    </AdminAuthProvider>
  );
}
