import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { FranceFlag, UkFlag } from "../components/LanguageFlags";
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Bell,
  Clock,
  CreditCard,
  LayoutDashboard,
  LogOut,
  Menu,
  Package,
  RefreshCw,
  ShoppingBag,
  User,
  Wifi,
  X,
} from "lucide-react";
import {
  changeCustomerPassword,
  getCustomerCatalog,
  getCustomerHistory,
  getCustomerNotifications,
  getCustomerOverview,
  getCustomerPackages,
  getCustomerSessions,
  getCustomerUsage,
  logoutCustomer,
  markAllCustomerNotificationsRead,
  markCustomerNotificationRead,
  purchaseCustomerPackage,
  revokeOtherCustomerSessions,
  revokeCustomerSession,
  updateCustomerProfile,
  type CatalogPackageItem,
  type CustomerHistoryResponse,
  type CustomerNotificationItem,
  type CustomerOverviewResponse,
  type CustomerPackageItem,
  type CustomerSessionInfo,
  type CustomerUsageSeriesResponse,
  type PortalLanguage,
} from "../customerApi";
import {
  AllowanceDonutChart,
  CombinedUsageChart,
  SingleDirectionBarChart,
} from "./CustomerCharts";
import { getCustomerTranslations } from "./translations";
import type { IssuedVoucher } from "../voucherApi";
import { VoucherCard } from "../voucher/VoucherCard";
import {
  formatBytes,
  formatDateTime,
  formatGhs,
  formatRemainingTime,
  formatShortDate,
  readStoredPortalLanguage,
  statusClassName,
  writeStoredPortalLanguage,
} from "./utils";

type PortalSection = "overview" | "packages" | "usage" | "buy" | "history" | "account";

function resolveSection(pathname: string): PortalSection {
  const clean = pathname.replace(/\/+$/, "");
  if (clean.endsWith("/packages")) return "packages";
  if (clean.endsWith("/usage")) return "usage";
  if (clean.endsWith("/buy")) return "buy";
  if (clean.endsWith("/history")) return "history";
  if (clean.endsWith("/account")) return "account";
  return "overview";
}

function sectionPath(section: PortalSection): string {
  return section === "overview" ? "/portal" : `/portal/${section}`;
}

export function CustomerPortalPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const section = resolveSection(location.pathname);

  const [lang, setLang] = useState<PortalLanguage>(() => readStoredPortalLanguage());
  const t = getCustomerTranslations(lang);

  const [menuOpen, setMenuOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [overview, setOverview] = useState<CustomerOverviewResponse | null>(null);
  const [packages, setPackages] = useState<CustomerPackageItem[]>([]);
  const [usage, setUsage] = useState<CustomerUsageSeriesResponse | null>(null);
  const [history, setHistory] = useState<CustomerHistoryResponse | null>(null);
  const [notifications, setNotifications] = useState<CustomerNotificationItem[]>([]);
  const [sessions, setSessions] = useState<CustomerSessionInfo[]>([]);
  const [catalog, setCatalog] = useState<{ localSimulation: boolean; packages: CatalogPackageItem[] }>({
    localSimulation: false,
    packages: [],
  });

  // Usage filters
  const [granularity, setGranularity] = useState<"hourly" | "daily" | "weekly" | "monthly" | "custom">("daily");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [selectedAccountId, setSelectedAccountId] = useState("");

  // History sub-tab
  const [historyTab, setHistoryTab] = useState<"daily" | "sessions" | "purchases">("daily");

  // Buy state
  const [purchasePhone, setPurchasePhone] = useState("");
  const [buyingId, setBuyingId] = useState<string | null>(null);
  const [purchaseReceipt, setPurchaseReceipt] = useState<{
    username: string;
    password: string;
    reference: string;
    packageName: string;
    voucher?: IssuedVoucher | null;
  } | null>(null);

  // Account forms
  const [profileName, setProfileName] = useState("");
  const [profileUsername, setProfileUsername] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [savingAccount, setSavingAccount] = useState(false);

  const loadCore = useCallback(async () => {
    setError(null);
    try {
      const [ov, pkgRes, notifRes] = await Promise.all([
        getCustomerOverview(),
        getCustomerPackages(),
        getCustomerNotifications(lang),
      ]);
      setOverview(ov);
      setPackages(pkgRes.packages);
      setNotifications(notifRes.notifications);
      setProfileName(ov.customer.name || "");
      setProfileUsername(ov.customer.username || "");
      if (!purchasePhone && ov.customer.phoneNumber) {
        setPurchasePhone(ov.customer.phoneNumber);
      }
      if (ov.customer.preferredLanguage && ov.customer.preferredLanguage !== lang) {
        setLang(ov.customer.preferredLanguage);
        writeStoredPortalLanguage(ov.customer.preferredLanguage);
      }
    } catch (cause: unknown) {
      const status = (cause as { status?: number })?.status;
      if (status === 401) {
        navigate("/login", { replace: true });
        return;
      }
      setError(cause instanceof Error ? cause.message : t.errorGeneric);
    } finally {
      setLoading(false);
    }
  }, [lang, navigate, purchasePhone, t.errorGeneric]);

  const loadUsage = useCallback(async () => {
    try {
      const res = await getCustomerUsage({
        granularity,
        from: granularity === "custom" && customFrom ? customFrom : undefined,
        to: granularity === "custom" && customTo ? customTo : undefined,
        accountId: selectedAccountId || undefined,
      });
      setUsage(res);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t.errorGeneric);
    }
  }, [customFrom, customTo, granularity, selectedAccountId, t.errorGeneric]);

  useEffect(() => {
    void loadCore();
  }, [loadCore]);

  useEffect(() => {
    if (section === "overview" || section === "usage") {
      void loadUsage();
    }
    if (section === "history") {
      getCustomerHistory().then(setHistory).catch(() => {});
    }
    if (section === "buy") {
      getCustomerCatalog().then(setCatalog).catch(() => {});
    }
    if (section === "account") {
      getCustomerSessions().then((r) => setSessions(r.sessions)).catch(() => {});
    }
  }, [section, loadUsage]);

  async function handleLanguageSwitch(next: PortalLanguage) {
    setLang(next);
    writeStoredPortalLanguage(next);
    try {
      await updateCustomerProfile({ preferredLanguage: next });
      const notifRes = await getCustomerNotifications(next);
      setNotifications(notifRes.notifications);
    } catch {
      // Non-fatal UI language switch
    }
  }

  async function handleSignOut() {
    try {
      await logoutCustomer();
    } finally {
      navigate("/login", { replace: true });
    }
  }

  async function handleMarkRead(id: string) {
    await markCustomerNotificationRead(id).catch(() => {});
    setNotifications((prev) => prev.map((n) => (n.id === id ? { ...n, read: true } : n)));
  }

  async function handleMarkAllRead() {
    await markAllCustomerNotificationsRead().catch(() => {});
    setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
  }

  async function handleSaveProfile(event: FormEvent) {
    event.preventDefault();
    setSavingAccount(true);
    setError(null);
    setNotice(null);
    try {
      const res = await updateCustomerProfile({
        name: profileName.trim(),
        ...(profileUsername.trim() ? { username: profileUsername.trim() } : {}),
        preferredLanguage: lang,
      });
      setOverview((prev) => (prev ? { ...prev, customer: res.customer } : prev));
      setNotice(t.profileSaved);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t.errorGeneric);
    } finally {
      setSavingAccount(false);
    }
  }

  async function handlePasswordUpdate(event: FormEvent) {
    event.preventDefault();
    setSavingAccount(true);
    setError(null);
    setNotice(null);
    try {
      const res = await changeCustomerPassword({
        ...(overview?.customer.hasPassword ? { currentPassword } : {}),
        newPassword,
      });
      setOverview((prev) => (prev ? { ...prev, customer: res.customer } : prev));
      setCurrentPassword("");
      setNewPassword("");
      const sessRes = await getCustomerSessions();
      setSessions(sessRes.sessions);
      setNotice(t.passwordChanged);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t.errorGeneric);
    } finally {
      setSavingAccount(false);
    }
  }

  async function handleRevokeSession(id: string) {
    await revokeCustomerSession(id).catch(() => {});
    const sessRes = await getCustomerSessions().catch(() => ({ sessions: [] }));
    setSessions(sessRes.sessions);
  }

  async function handleRevokeOthers() {
    await revokeOtherCustomerSessions().catch(() => {});
    const sessRes = await getCustomerSessions().catch(() => ({ sessions: [] }));
    setSessions(sessRes.sessions);
  }

  async function handlePurchase(pkg: CatalogPackageItem) {
    setBuyingId(pkg.id);
    setError(null);
    setNotice(null);
    setPurchaseReceipt(null);
    try {
      const res = await purchaseCustomerPackage({
        packageId: pkg.id,
        phone: purchasePhone.trim() || undefined,
        language: lang,
      });
      if (res.mode === "local-simulation") {
        const issuedVoucher = res.voucher || res.purchase.voucher || null;
        setPurchaseReceipt({
          username: res.purchase.username,
          password: res.purchase.password,
          reference: res.purchase.reference,
          packageName: res.purchase.packageName,
          voucher: issuedVoucher
            ? { ...issuedVoucher, password: res.purchase.password }
            : null,
        });
        setNotice(t.purchaseComplete);
        await loadCore();
      } else {
        // Redirect customer to existing homepage checkout prefilled with package
        navigate(`/?packageId=${encodeURIComponent(pkg.id)}`);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t.errorGeneric);
    } finally {
      setBuyingId(null);
    }
  }

  function statusLabel(status: string): string {
    switch (status) {
      case "active": return t.statusActive;
      case "expired": return t.statusExpired;
      case "exhausted": return t.statusExhausted;
      case "pending": return t.statusPending;
      case "revoked": return t.statusRevoked;
      case "failed": return t.statusFailed;
      case "disabled": return t.statusDisabled;
      default: return status;
    }
  }

  const unreadCount = notifications.filter((n) => !n.read).length;

  const navItems: Array<{ key: PortalSection; label: string; icon: typeof LayoutDashboard }> = [
    { key: "overview", label: t.navOverview, icon: LayoutDashboard },
    { key: "packages", label: t.navPackages, icon: Package },
    { key: "usage", label: t.navUsage, icon: BarChart3 },
    { key: "buy", label: t.navBuy, icon: ShoppingBag },
    { key: "history", label: t.navHistory, icon: Clock },
    { key: "account", label: t.navAccount, icon: User },
  ];

  if (loading) {
    return (
      <div className="cp-loading-screen">
        <Wifi size={20} />
        <span>{t.loading}</span>
      </div>
    );
  }

  const customer = overview?.customer;
  const activePkg = overview?.activePackage ?? null;
  const accounting = overview?.accounting;

  return (
    <div className="cp-shell">
      <aside className={menuOpen ? "cp-sidebar is-open" : "cp-sidebar"}>
        <div className="cp-sidebar-head">
          <Link to="/portal" className="cp-brand" onClick={() => setMenuOpen(false)}>
            <Wifi size={18} strokeWidth={2} aria-hidden="true" />
            <span>{t.brand}</span>
          </Link>
          <button
            type="button"
            className="cp-icon-btn cp-mobile-only"
            aria-label={t.close}
            onClick={() => setMenuOpen(false)}
          >
            <X size={18} />
          </button>
        </div>

        <nav className="cp-nav" aria-label={t.portalTitle}>
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = section === item.key;
            return (
              <Link
                key={item.key}
                to={sectionPath(item.key)}
                className={active ? "cp-nav-item is-active" : "cp-nav-item"}
                onClick={() => setMenuOpen(false)}
              >
                <Icon size={16} strokeWidth={1.8} aria-hidden="true" />
                <span>{item.label}</span>
              </Link>
            );
          })}
        </nav>

        <div className="cp-sidebar-foot">
          <div className="cp-sidebar-lang" role="group" aria-label={t.language}>
            <button
              type="button"
              className={lang === "en" ? "cp-lang-btn is-active" : "cp-lang-btn"}
              aria-pressed={lang === "en"}
              onClick={() => void handleLanguageSwitch("en")}
              lang="en"
            >
              <UkFlag />
              <span>EN</span>
            </button>
            <button
              type="button"
              className={lang === "fr" ? "cp-lang-btn is-active" : "cp-lang-btn"}
              aria-pressed={lang === "fr"}
              onClick={() => void handleLanguageSwitch("fr")}
              lang="fr"
            >
              <FranceFlag />
              <span>FR</span>
            </button>
          </div>
          <div className="cp-user-summary">
            <strong>{customer?.name || customer?.username || customer?.maskedPhone || "Customer"}</strong>
            <span>{customer?.maskedPhone || (customer?.username ? `@${customer.username}` : "")}</span>
          </div>
          <button type="button" className="cp-btn cp-btn--ghost cp-btn--block cp-btn--left" onClick={() => void handleSignOut()}>
            <LogOut size={15} aria-hidden="true" />
            <span>{t.signOut}</span>
          </button>
        </div>
      </aside>

      {menuOpen && <div className="cp-backdrop" onClick={() => setMenuOpen(false)} />}

      <div className="cp-main-wrap">
        <header className="cp-topbar">
          <div className="cp-topbar-left">
            <button
              type="button"
              className="cp-icon-btn cp-mobile-only"
              aria-label="Menu"
              onClick={() => setMenuOpen(true)}
            >
              <Menu size={18} />
            </button>
            <span className="cp-topbar-title">
              {navItems.find((i) => i.key === section)?.label || t.portalTitle}
            </span>
          </div>

          <div className="cp-topbar-right">
            <button
              type="button"
              className="cp-icon-btn cp-notif-trigger"
              aria-label={t.notificationsTitle}
              onClick={() => setNotifOpen((v) => !v)}
            >
              <Bell size={18} />
              {unreadCount > 0 && <span className="cp-notif-dot">{unreadCount > 9 ? "9+" : unreadCount}</span>}
            </button>

            <Link to="/portal/buy" className="cp-btn cp-btn--primary cp-btn--sm cp-desktop-only">
              {t.buyDataBtn}
            </Link>
          </div>
        </header>

        {notifOpen && (
          <div className="cp-notif-panel" role="dialog" aria-label={t.notificationsTitle}>
            <div className="cp-notif-head">
              <strong>{t.notificationsTitle}</strong>
              {unreadCount > 0 && (
                <button type="button" className="cp-text-link" onClick={() => void handleMarkAllRead()}>
                  {t.markAllRead}
                </button>
              )}
            </div>
            {notifications.length === 0 ? (
              <div className="cp-empty">{t.noNotifications}</div>
            ) : (
              <div className="cp-notif-list">
                {notifications.map((n) => (
                  <button
                    key={n.id}
                    type="button"
                    className={n.read ? "cp-notif-item" : "cp-notif-item is-unread"}
                    onClick={() => void handleMarkRead(n.id)}
                  >
                    <div className="cp-notif-title">{n.title}</div>
                    <div className="cp-notif-msg">{n.message}</div>
                    <div className="cp-notif-time">{formatDateTime(n.createdAt, lang)}</div>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        <main className="cp-content">
          {error && <div className="cp-alert cp-alert--err" role="alert">{error}</div>}
          {notice && <div className="cp-alert cp-alert--ok" role="status">{notice}</div>}

          {customer?.mustChangePassword ? (
            <section className="cp-panel" style={{ maxWidth: 460, margin: "24px auto" }}>
              <h1 style={{ fontSize: 20, marginBottom: 8 }}>{t.mustChangeHeading}</h1>
              <p className="cp-sub-note" style={{ marginBottom: 16 }}>{t.mustChangeBody}</p>
              <form className="cp-form" onSubmit={handlePasswordUpdate}>
                <div className="cp-field">
                  <label htmlFor="cp-temp-pw">{t.tempPasswordLabel}</label>
                  <input
                    id="cp-temp-pw"
                    className="cp-input"
                    type="password"
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    autoComplete="current-password"
                    required
                  />
                </div>
                <div className="cp-field">
                  <label htmlFor="cp-forced-new-pw">{t.newPasswordLabel}</label>
                  <input
                    id="cp-forced-new-pw"
                    className="cp-input"
                    type="password"
                    minLength={8}
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder={t.newPasswordPlaceholder}
                    autoComplete="new-password"
                    required
                  />
                </div>
                <button type="submit" className="cp-btn cp-btn--primary cp-btn--block" disabled={savingAccount}>
                  {t.saveNewPasswordBtn}
                </button>
                <button type="button" className="cp-btn cp-btn--ghost cp-btn--block" onClick={() => void handleSignOut()}>
                  {t.signOut}
                </button>
              </form>
            </section>
          ) : (
            <>
          {accounting?.status === "unavailable" && (
            <div className="cp-alert cp-alert--warn" role="status">
              <AlertTriangle size={16} aria-hidden="true" />
              <div>
                <strong>{t.accountingUnavailable}</strong>
                <p>
                  {t.accountingUnavailableBody}{" "}
                  {accounting.lastSyncAt
                    ? `${t.lastUpdated}: ${formatDateTime(accounting.lastSyncAt, lang)}.`
                    : t.notSyncedYet}
                </p>
              </div>
            </div>
          )}

          {/* OVERVIEW */}
          {section === "overview" && overview && (
            <>
              <div className="cp-page-head">
                <div>
                  <h1>{t.welcomeBack}</h1>
                  <p>
                    {customer?.name || customer?.username || customer?.maskedPhone}
                    {customer?.maskedPhone && (customer?.name || customer?.username) ? ` · ${customer.maskedPhone}` : ""}
                  </p>
                </div>
                <div className="cp-head-actions">
                  <span className={accounting?.status === "live" ? "cp-status cp-status--ok" : "cp-status"}>
                    <Activity size={12} aria-hidden="true" />
                    {accounting?.status === "live"
                      ? t.accountingLive
                      : accounting?.status === "unavailable"
                        ? t.accountingUnavailable
                        : t.accountingRecorded}
                  </span>
                  <button type="button" className="cp-btn cp-btn--secondary cp-btn--sm" onClick={() => { void loadCore(); void loadUsage(); }}>
                    <RefreshCw size={14} aria-hidden="true" />
                  </button>
                </div>
              </div>

              <div className="cp-kpi-grid">
                <div className="cp-panel">
                  <span className="cp-kpi-label">{t.activePackage}</span>
                  <strong className="cp-kpi-value">{activePkg?.packageName || t.noActivePackage}</strong>
                  <span className="cp-kpi-meta">
                    {activePkg ? (
                      <span className={statusClassName(activePkg.status)}>{statusLabel(activePkg.status)}</span>
                    ) : (
                      <Link to="/portal/buy" className="cp-text-link">{t.buyDataBtn}</Link>
                    )}
                  </span>
                </div>
                <div className="cp-panel">
                  <span className="cp-kpi-label">{t.totalConsumed}</span>
                  <strong className="cp-kpi-value cp-tabular">{formatBytes(overview.totals.totalBytes)}</strong>
                  <span className="cp-kpi-meta">
                    {overview.totals.dataLimitBytes
                      ? `${t.totalPurchased}: ${formatBytes(overview.totals.dataLimitBytes)}`
                      : t.unlimited}
                  </span>
                </div>
                <div className="cp-panel">
                  <span className="cp-kpi-label">{t.remainingData}</span>
                  <strong className="cp-kpi-value cp-tabular">
                    {overview.totals.remainingBytes !== null
                      ? formatBytes(overview.totals.remainingBytes)
                      : t.unlimited}
                  </strong>
                  <span className="cp-kpi-meta">
                    {t.downloadUsed}: {formatBytes(overview.totals.downloadBytes)} · {t.uploadUsed}: {formatBytes(overview.totals.uploadBytes)}
                  </span>
                </div>
                <div className="cp-panel">
                  <span className="cp-kpi-label">{t.remainingTime}</span>
                  <strong className="cp-kpi-value cp-tabular">
                    {formatRemainingTime(activePkg?.expiresAt, lang)}
                  </strong>
                  <span className="cp-kpi-meta">
                    {overview.session.active ? t.sessionOnline : t.sessionOffline}
                    {overview.session.routerName ? ` · ${overview.session.routerName}` : ""}
                  </span>
                </div>
              </div>

              <div className="cp-grid-2">
                <section className="cp-panel">
                  <div className="cp-panel-head">
                    <h2>{t.chartCombined}</h2>
                    <Link to="/portal/usage" className="cp-text-link">{t.viewUsage}</Link>
                  </div>
                  <CombinedUsageChart points={usage?.points ?? []} t={t} />
                </section>

                <section className="cp-panel">
                  <div className="cp-panel-head">
                    <h2>{t.chartAllowance}</h2>
                  </div>
                  <AllowanceDonutChart
                    dataLimitBytes={overview.totals.dataLimitBytes}
                    totalBytes={overview.totals.totalBytes}
                    t={t}
                  />
                </section>
              </div>

              <section className="cp-panel">
                <div className="cp-panel-head">
                  <h2>{t.activePackage}</h2>
                  <Link to="/portal/packages" className="cp-text-link">{t.viewPackages}</Link>
                </div>
                <dl className="cp-kv-grid">
                  <div><dt>{t.accountStatus}</dt><dd>{statusLabel(customer?.status || "active")}</dd></div>
                  <div><dt>{t.mobileNumber}</dt><dd>{customer?.maskedPhone || "—"}</dd></div>
                  <div><dt>{t.sessionStatus}</dt><dd>{overview.session.active ? t.sessionOnline : t.sessionOffline}</dd></div>
                  <div><dt>{t.connectedRouter}</dt><dd>{overview.session.routerName || overview.session.routerLocation || "—"}</dd></div>
                  <div><dt>{t.startDate}</dt><dd>{formatDateTime(activePkg?.activatedAt, lang)}</dd></div>
                  <div><dt>{t.expiryDate}</dt><dd>{formatDateTime(activePkg?.expiresAt, lang)}</dd></div>
                  <div><dt>{t.lastUpdated}</dt><dd>{accounting?.lastSyncAt ? formatDateTime(accounting.lastSyncAt, lang) : t.notSyncedYet}</dd></div>
                  <div><dt>{t.voucherRef}</dt><dd className="cp-mono">{activePkg?.maskedVoucherRef || "—"}</dd></div>
                </dl>
              </section>
            </>
          )}

          {/* MY PACKAGES */}
          {section === "packages" && (
            <>
              <div className="cp-page-head">
                <div>
                  <h1>{t.packagesHeading}</h1>
                  <p>{t.packagesSubheading}</p>
                </div>
                <Link to="/portal/buy" className="cp-btn cp-btn--primary cp-btn--sm">{t.buyDataBtn}</Link>
              </div>
              <section className="cp-panel cp-panel--flush">
                {packages.length === 0 ? (
                  <div className="cp-empty">{t.noPackages}</div>
                ) : (
                  <div className="cp-table-wrap">
                    <table className="cp-table">
                      <thead>
                        <tr>
                          <th>{t.colPackage}</th>
                          <th>{t.voucherRef}</th>
                          <th>{t.allowance}</th>
                          <th>{t.consumed}</th>
                          <th>{t.remainingLabel}</th>
                          <th>{t.amountPaid}</th>
                          <th>{t.activatedOn}</th>
                          <th>{t.expiresOn}</th>
                          <th>{t.colStatus}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {packages.map((pkg) => (
                          <tr key={pkg.id}>
                            <td><strong>{pkg.packageName}</strong></td>
                            <td className="cp-mono">{pkg.maskedVoucherRef || "—"}</td>
                            <td className="cp-tabular">{pkg.dataLimitBytes ? formatBytes(pkg.dataLimitBytes) : t.unlimited}</td>
                            <td className="cp-tabular">{formatBytes(pkg.totalBytes)}</td>
                            <td className="cp-tabular">{pkg.remainingBytes !== null ? formatBytes(pkg.remainingBytes) : t.unlimited}</td>
                            <td className="cp-tabular">{formatGhs(pkg.amountPesewas)}</td>
                            <td>{formatShortDate(pkg.activatedAt || pkg.purchasedAt, lang)}</td>
                            <td>{formatShortDate(pkg.expiresAt, lang)}</td>
                            <td><span className={statusClassName(pkg.status)}>{statusLabel(pkg.status)}</span></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </>
          )}

          {/* DATA USAGE */}
          {section === "usage" && (
            <>
              <div className="cp-page-head">
                <div>
                  <h1>{t.usageHeading}</h1>
                  <p>{t.usageSubheading}</p>
                </div>
              </div>

              <div className="cp-toolbar">
                <div className="cp-range-tabs" role="tablist">
                  {(["hourly", "daily", "weekly", "monthly", "custom"] as const).map((g) => (
                    <button
                      key={g}
                      type="button"
                      role="tab"
                      aria-selected={granularity === g}
                      className={granularity === g ? "cp-range-btn is-active" : "cp-range-btn"}
                      onClick={() => setGranularity(g)}
                    >
                      {g === "hourly" ? t.rangeHourly : g === "daily" ? t.rangeDaily : g === "weekly" ? t.rangeWeekly : g === "monthly" ? t.rangeMonthly : t.rangeCustom}
                    </button>
                  ))}
                </div>
                <select
                  className="cp-select"
                  value={selectedAccountId}
                  onChange={(e) => setSelectedAccountId(e.target.value)}
                  aria-label={t.colPackage}
                >
                  <option value="">{t.allPackages}</option>
                  {packages.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.packageName} ({p.maskedVoucherRef})
                    </option>
                  ))}
                </select>
              </div>

              {granularity === "custom" && (
                <div className="cp-custom-range">
                  <label>
                    <span>{t.fromDate}</span>
                    <input type="date" className="cp-input" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} />
                  </label>
                  <label>
                    <span>{t.toDate}</span>
                    <input type="date" className="cp-input" value={customTo} onChange={(e) => setCustomTo(e.target.value)} />
                  </label>
                  <button type="button" className="cp-btn cp-btn--secondary" onClick={() => void loadUsage()}>
                    {t.applyRange}
                  </button>
                </div>
              )}

              <div className="cp-grid-2">
                <section className="cp-panel">
                  <div className="cp-panel-head"><h2>{t.chartCombined}</h2></div>
                  <CombinedUsageChart points={usage?.points ?? []} t={t} />
                </section>
                <section className="cp-panel">
                  <div className="cp-panel-head"><h2>{t.chartAllowance}</h2></div>
                  <AllowanceDonutChart
                    dataLimitBytes={overview?.totals.dataLimitBytes ?? null}
                    totalBytes={overview?.totals.totalBytes ?? 0}
                    t={t}
                  />
                </section>
              </div>

              <div className="cp-grid-2">
                <section className="cp-panel">
                  <div className="cp-panel-head">
                    <h2>{t.chartDownload}</h2>
                    <span className="cp-tabular">{formatBytes(usage?.totals.downloadBytes)}</span>
                  </div>
                  <SingleDirectionBarChart points={usage?.points ?? []} direction="download" t={t} />
                </section>
                <section className="cp-panel">
                  <div className="cp-panel-head">
                    <h2>{t.chartUpload}</h2>
                    <span className="cp-tabular">{formatBytes(usage?.totals.uploadBytes)}</span>
                  </div>
                  <SingleDirectionBarChart points={usage?.points ?? []} direction="upload" t={t} />
                </section>
              </div>
            </>
          )}

          {/* BUY DATA */}
          {section === "buy" && (
            <>
              <div className="cp-page-head">
                <div>
                  <h1>{t.buyHeading}</h1>
                  <p>{t.buySubheading}</p>
                </div>
              </div>

              {catalog.localSimulation && (
                <div className="cp-alert cp-alert--info">{t.localSimNote}</div>
              )}

              {purchaseReceipt && (
                <div className="cp-panel cp-receipt">
                  <h2>{t.credentialsReady}</h2>
                  {purchaseReceipt.voucher ? (
                    <VoucherCard voucher={purchaseReceipt.voucher} />
                  ) : (
                    <dl className="cp-kv-grid">
                      <div><dt>{t.colPackage}</dt><dd>{purchaseReceipt.packageName}</dd></div>
                      <div><dt>{t.colReference}</dt><dd className="cp-mono">{purchaseReceipt.reference}</dd></div>
                      <div><dt>{t.usernameLabel}</dt><dd className="cp-mono"><strong>{purchaseReceipt.username}</strong></dd></div>
                      <div><dt>{t.passwordLabel}</dt><dd className="cp-mono"><strong>{purchaseReceipt.password}</strong></dd></div>
                    </dl>
                  )}
                </div>
              )}

              {catalog.localSimulation && (
                <div className="cp-field" style={{ maxWidth: 320, marginBottom: 16 }}>
                  <label htmlFor="cp-buy-phone">{t.purchasePhoneLabel}</label>
                  <input
                    id="cp-buy-phone"
                    className="cp-input"
                    type="tel"
                    value={purchasePhone}
                    onChange={(e) => setPurchasePhone(e.target.value)}
                    placeholder="024 123 4567"
                  />
                </div>
              )}

              <div className="cp-catalog-grid">
                {catalog.packages.map((pkg) => (
                  <div className="cp-panel cp-catalog-card" key={pkg.id}>
                    <div>
                      <div className="cp-catalog-top">
                        <h3>{pkg.name}</h3>
                        <strong className="cp-tabular">{formatGhs(pkg.pricePesewas)}</strong>
                      </div>
                      <p className="cp-catalog-desc">{pkg.description}</p>
                      <ul className="cp-catalog-meta">
                        <li>
                          {t.allowance}: <strong>{pkg.dataLimitBytes ? formatBytes(pkg.dataLimitBytes) : t.unlimited}</strong>
                        </li>
                        <li>
                          {t.durationLabel}:{" "}
                          <strong>
                            {pkg.validityHours >= 24 && pkg.validityHours % 24 === 0
                              ? `${pkg.validityHours / 24} ${t.daysUnit}`
                              : `${pkg.validityHours} ${t.hoursUnit}`}
                          </strong>
                        </li>
                      </ul>
                    </div>
                    <button
                      type="button"
                      className="cp-btn cp-btn--primary cp-btn--block"
                      disabled={buyingId === pkg.id}
                      onClick={() => void handlePurchase(pkg)}
                    >
                      <CreditCard size={14} aria-hidden="true" />
                      <span>{buyingId === pkg.id ? t.purchasing : t.purchaseBtn}</span>
                    </button>
                  </div>
                ))}
              </div>
            </>
          )}

          {/* HISTORY */}
          {section === "history" && (
            <>
              <div className="cp-page-head">
                <div>
                  <h1>{t.historyHeading}</h1>
                  <p>{t.historySubheading}</p>
                </div>
              </div>

              <div className="cp-range-tabs" role="tablist" style={{ marginBottom: 16 }}>
                {(["daily", "sessions", "purchases"] as const).map((key) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={historyTab === key}
                    className={historyTab === key ? "cp-range-btn is-active" : "cp-range-btn"}
                    onClick={() => setHistoryTab(key)}
                  >
                    {key === "daily" ? t.tabDailyUsage : key === "sessions" ? t.tabSessions : t.tabPurchases}
                  </button>
                ))}
              </div>

              <section className="cp-panel cp-panel--flush">
                {historyTab === "daily" && (
                  !history?.usageByDate.length ? (
                    <div className="cp-empty">{t.noHistoryRecords}</div>
                  ) : (
                    <div className="cp-table-wrap">
                      <table className="cp-table">
                        <thead>
                          <tr>
                            <th>{t.colDate}</th>
                            <th>{t.downloadUsed}</th>
                            <th>{t.uploadUsed}</th>
                            <th>{t.totalConsumed}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {history.usageByDate.map((row) => (
                            <tr key={row.date}>
                              <td className="cp-tabular">{row.date}</td>
                              <td className="cp-tabular">{formatBytes(row.downloadBytes)}</td>
                              <td className="cp-tabular">{formatBytes(row.uploadBytes)}</td>
                              <td className="cp-tabular"><strong>{formatBytes(row.totalBytes)}</strong></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )
                )}

                {historyTab === "sessions" && (
                  !history?.sessions.length ? (
                    <div className="cp-empty">{t.noHistoryRecords}</div>
                  ) : (
                    <div className="cp-table-wrap">
                      <table className="cp-table">
                        <thead>
                          <tr>
                            <th>{t.colProtocol}</th>
                            <th>{t.voucherRef}</th>
                            <th>{t.colStarted}</th>
                            <th>{t.colEnded}</th>
                            <th>{t.downloadUsed}</th>
                            <th>{t.uploadUsed}</th>
                            <th>{t.totalConsumed}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {history.sessions.map((s) => (
                            <tr key={s.id}>
                              <td>{s.protocol.toUpperCase()}</td>
                              <td className="cp-mono">{s.maskedVoucherRef}</td>
                              <td>{formatDateTime(s.startedAt, lang)}</td>
                              <td>{s.active ? t.stillActive : formatDateTime(s.endedAt, lang)}</td>
                              <td className="cp-tabular">{formatBytes(s.downloadBytes)}</td>
                              <td className="cp-tabular">{formatBytes(s.uploadBytes)}</td>
                              <td className="cp-tabular">
                                <strong>{formatBytes(s.totalBytes)}</strong>
                                {s.discrepancyDetected && <div className="cp-sub-note">{t.counterResetNote}</div>}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )
                )}

                {historyTab === "purchases" && (
                  !history?.purchases.length ? (
                    <div className="cp-empty">{t.noHistoryRecords}</div>
                  ) : (
                    <div className="cp-table-wrap">
                      <table className="cp-table">
                        <thead>
                          <tr>
                            <th>{t.colDate}</th>
                            <th>{t.colReference}</th>
                            <th>{t.colPackage}</th>
                            <th>{t.colAmount}</th>
                            <th>{t.colStatus}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {history.purchases.map((p) => (
                            <tr key={p.id}>
                              <td>{formatDateTime(p.createdAt, lang)}</td>
                              <td className="cp-mono">{p.reference}</td>
                              <td>{p.packageName}</td>
                              <td className="cp-tabular">{formatGhs(p.amountPesewas)}</td>
                              <td><span className={statusClassName(p.status === "success" ? "active" : p.status)}>{statusLabel(p.status)}</span></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )
                )}
              </section>
            </>
          )}

          {/* ACCOUNT & SECURITY */}
          {section === "account" && (
            <>
              <div className="cp-page-head">
                <div>
                  <h1>{t.accountHeading}</h1>
                  <p>{t.accountSubheading}</p>
                </div>
              </div>

              <div className="cp-grid-2">
                <form className="cp-panel cp-form" onSubmit={handleSaveProfile}>
                  <h2>{t.profileSection}</h2>
                  <div className="cp-field">
                    <label htmlFor="cp-prof-name">{t.nameLabel}</label>
                    <input
                      id="cp-prof-name"
                      className="cp-input"
                      value={profileName}
                      onChange={(e) => setProfileName(e.target.value)}
                      placeholder={t.namePlaceholder}
                      maxLength={120}
                    />
                  </div>
                  <div className="cp-field">
                    <label htmlFor="cp-prof-user">{t.portalUsernameLabel}</label>
                    <input
                      id="cp-prof-user"
                      className="cp-input"
                      value={profileUsername}
                      onChange={(e) => setProfileUsername(e.target.value)}
                      placeholder={t.portalUsernamePlaceholder}
                      maxLength={40}
                    />
                  </div>
                  <div className="cp-field">
                    <label>{t.mobileNumber}</label>
                    <input className="cp-input" value={customer?.maskedPhone || "—"} disabled />
                  </div>
                  <button type="submit" className="cp-btn cp-btn--primary" disabled={savingAccount}>
                    {t.saveProfileBtn}
                  </button>
                </form>

                <form className="cp-panel cp-form" onSubmit={handlePasswordUpdate}>
                  <h2>{t.passwordSection}</h2>
                  {!customer?.hasPassword && (
                    <p className="cp-sub-note">{t.noPasswordYet}</p>
                  )}
                  {customer?.hasPassword && (
                    <div className="cp-field">
                      <label htmlFor="cp-cur-pw">{t.currentPasswordLabel}</label>
                      <input
                        id="cp-cur-pw"
                        className="cp-input"
                        type="password"
                        value={currentPassword}
                        onChange={(e) => setCurrentPassword(e.target.value)}
                        required
                      />
                    </div>
                  )}
                  <div className="cp-field">
                    <label htmlFor="cp-new-pw">{t.newPasswordLabel}</label>
                    <input
                      id="cp-new-pw"
                      className="cp-input"
                      type="password"
                      minLength={8}
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      placeholder={t.newPasswordPlaceholder}
                      required
                    />
                  </div>
                  <button type="submit" className="cp-btn cp-btn--primary" disabled={savingAccount}>
                    {customer?.hasPassword ? t.changePasswordBtn : t.setPasswordBtn}
                  </button>
                </form>
              </div>

              <section className="cp-panel cp-panel--flush" style={{ marginTop: 16 }}>
                <div className="cp-panel-head" style={{ padding: "14px 16px" }}>
                  <h2>{t.sessionsSection}</h2>
                  {sessions.length > 1 && (
                    <button type="button" className="cp-btn cp-btn--secondary cp-btn--sm" onClick={() => void handleRevokeOthers()}>
                      {t.logoutOthersBtn}
                    </button>
                  )}
                </div>
                <div className="cp-list">
                  {sessions.map((s) => (
                    <div className="cp-list-row" key={s.id}>
                      <div>
                        <strong>
                          {s.authMethod === "password" ? t.authMethodPassword : s.authMethod === "voucher" ? t.authMethodVoucher : t.authMethodOtp}
                          {s.current ? ` · ${t.currentSessionBadge}` : ""}
                        </strong>
                        <div className="cp-sub-note">
                          {t.lastSeen}: {formatDateTime(s.lastSeenAt, lang)}
                          {s.ipAddress ? ` · ${s.ipAddress}` : ""}
                        </div>
                      </div>
                      {!s.current && (
                        <button type="button" className="cp-btn cp-btn--secondary cp-btn--sm" onClick={() => void handleRevokeSession(s.id)}>
                          {t.revokeBtn}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            </>
          )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
