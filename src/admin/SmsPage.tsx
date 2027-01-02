import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import {
  AlertTriangle,
  CheckCircle2,
  FileText,
  Info,
  RefreshCw,
  Save,
  Search,
  Send,
  Users,
  X,
} from "lucide-react";
import {
  AdminApiError,
  getAdminPackages,
  getAdminSmsBalance,
  getAdminSmsCustomers,
  getAdminSmsHistory,
  getAdminSmsStatus,
  getAdminSmsTemplates,
  getAdminSmsUsage,
  previewAdminBulkSms,
  sendAdminBulkSms,
  sendAdminSms,
  updateAdminSmsTemplates,
  type AdminIdentity,
  type AdminPackage,
  type AdminSmsBalance,
  type AdminSmsBulkFilters,
  type AdminSmsBulkPreview,
  type AdminSmsCustomer,
  type AdminSmsRecord,
  type AdminSmsStatus,
  type AdminSmsTemplate,
  type AdminSmsUsage,
} from "../adminApi";
import { formatDateTime, statusTone } from "./utils";

type SmsTab = "send" | "bulk" | "templates" | "history";

function createClientKey(prefix: string): string {
  const random = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${random}`;
}

function estimateSegments(text: string): { chars: number; segments: number; encoding: string } {
  const isUnicode = /[^\x00-\x7F]/.test(text);
  const chars = text.length;
  if (chars === 0) return { chars: 0, segments: 0, encoding: isUnicode ? "UCS-2" : "GSM-7" };
  const single = isUnicode ? 70 : 160;
  const multi = isUnicode ? 67 : 153;
  return {
    chars,
    segments: chars <= single ? 1 : Math.ceil(chars / multi),
    encoding: isUnicode ? "UCS-2" : "GSM-7",
  };
}

function renderPreview(text: string, vars: Record<string, string>): string {
  return text
    .replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, key: string) => vars[key] ?? `{{${key}}}`)
    .replace(/\s{2,}/g, " ")
    .trim();
}

function smsStatusLabel(status: string): string {
  switch (status) {
    case "sent":
      return "Accepted by provider";
    case "delivered":
      return "Delivered";
    case "failed":
      return "Failed";
    case "queued":
      return "Queued";
    case "not_configured":
      return "Not configured";
    default:
      return status || "Unknown";
  }
}

export function SmsPage({ admin }: { admin: AdminIdentity }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const initialTabParam = searchParams.get("tab");
  const initialTab: SmsTab =
    initialTabParam === "bulk" || initialTabParam === "templates" || initialTabParam === "history"
      ? initialTabParam
      : "send";

  const [tab, setTab] = useState<SmsTab>(initialTab);
  const [status, setStatus] = useState<AdminSmsStatus | null>(null);
  const [usage, setUsage] = useState<AdminSmsUsage | null>(null);
  const [bundleBalance, setBundleBalance] = useState<AdminSmsBalance | null>(null);
  const [templates, setTemplates] = useState<AdminSmsTemplate[]>([]);
  const [packages, setPackages] = useState<AdminPackage[]>([]);
  const [loadingMeta, setLoadingMeta] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Individual SMS state
  const [customerSearch, setCustomerSearch] = useState("");
  const [customerOptions, setCustomerOptions] = useState<AdminSmsCustomer[]>([]);
  const [selectedCustomer, setSelectedCustomer] = useState<AdminSmsCustomer | null>(null);
  const [manualPhone, setManualPhone] = useState(searchParams.get("phone") ?? "");
  const [manualName, setManualName] = useState("");
  const [individualLangMode, setIndividualLangMode] = useState<"customer" | "en" | "fr">("customer");
  const [individualTemplateKey, setIndividualTemplateKey] = useState("");
  const [individualMessage, setIndividualMessage] = useState("");
  const [sendingSingle, setSendingSingle] = useState(false);
  const singleKeyRef = useRef<string>(createClientKey("ind"));

  // Bulk SMS state
  const [bulkFilters, setBulkFilters] = useState<AdminSmsBulkFilters>({
    search: "",
    subscription: "all",
    packageId: "all",
    paymentStatus: "all",
    language: "all",
  });
  const [bulkCustomers, setBulkCustomers] = useState<AdminSmsCustomer[]>([]);
  const [bulkLoadingCustomers, setBulkLoadingCustomers] = useState(false);
  const [selectedBulkIds, setSelectedBulkIds] = useState<string[]>([]);
  const [selectAllMatching, setSelectAllMatching] = useState(false);
  const [bulkLangMode, setBulkLangMode] = useState<"customer" | "en" | "fr">("customer");
  const [bulkTemplateKey, setBulkTemplateKey] = useState("");
  const [bulkMessageEn, setBulkMessageEn] = useState("");
  const [bulkMessageFr, setBulkMessageFr] = useState("");
  const [bulkPreview, setBulkPreview] = useState<AdminSmsBulkPreview | null>(null);
  const [bulkConfirmOpen, setBulkConfirmOpen] = useState(false);
  const [sendingBulk, setSendingBulk] = useState(false);
  const bulkLockRef = useRef(false);
  const bulkKeyRef = useRef<string>(createClientKey("bulk"));

  // Template editor state
  const [draftTemplates, setDraftTemplates] = useState<AdminSmsTemplate[]>([]);
  const [savingTemplates, setSavingTemplates] = useState(false);

  // History state
  const [historyItems, setHistoryItems] = useState<AdminSmsRecord[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyPage, setHistoryPage] = useState(1);
  const [historyPages, setHistoryPages] = useState(1);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historySearch, setHistorySearch] = useState("");
  const [historyStatus, setHistoryStatus] = useState("all");
  const [historyLang, setHistoryLang] = useState("all");
  const [historySource, setHistorySource] = useState("all");

  const loadMeta = useCallback(async (forceBalanceRefresh = false) => {
    setLoadingMeta(true);
    try {
      const [statusRes, usageRes, balanceRes, templatesRes, pkgsRes] = await Promise.all([
        getAdminSmsStatus(),
        getAdminSmsUsage(),
        getAdminSmsBalance({ refresh: forceBalanceRefresh }).catch(() => null),
        getAdminSmsTemplates(),
        getAdminPackages().catch(() => []),
      ]);
      setStatus(statusRes);
      setUsage(usageRes);
      setBundleBalance(balanceRes);
      setTemplates(templatesRes.templates);
      setDraftTemplates(templatesRes.templates.map((t) => ({ ...t })));
      setPackages(pkgsRes);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load SMS configuration.");
    } finally {
      setLoadingMeta(false);
    }
  }, []);

  useEffect(() => {
    void loadMeta();
  }, [loadMeta]);

  // Preselect customer from query string (?customerId=...)
  const queryCustomerId = searchParams.get("customerId");
  useEffect(() => {
    if (!queryCustomerId) return;
    let active = true;
    getAdminSmsCustomers({})
      .then((res) => {
        if (!active) return;
        const found = res.customers.find((c) => c.id === queryCustomerId);
        if (found) {
          setSelectedCustomer(found);
          setManualPhone(found.phoneNumber);
          setManualName(found.name);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [queryCustomerId]);

  const switchTab = (next: SmsTab) => {
    setTab(next);
    setError(null);
    setNotice(null);
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set("tab", next);
    setSearchParams(nextParams, { replace: true });
  };

  // Search customers for individual SMS
  useEffect(() => {
    if (tab !== "send") return;
    let active = true;
    const handle = window.setTimeout(() => {
      getAdminSmsCustomers({ search: customerSearch.trim() })
        .then((res) => {
          if (active) setCustomerOptions(res.customers.slice(0, 25));
        })
        .catch(() => {
          if (active) setCustomerOptions([]);
        });
    }, 200);
    return () => {
      active = false;
      window.clearTimeout(handle);
    };
  }, [tab, customerSearch]);

  // Load bulk customers whenever bulk filters change
  const loadBulkCustomers = useCallback(async () => {
    setBulkLoadingCustomers(true);
    try {
      const res = await getAdminSmsCustomers(bulkFilters);
      setBulkCustomers(res.customers);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load matching customers.");
    } finally {
      setBulkLoadingCustomers(false);
    }
  }, [bulkFilters]);

  useEffect(() => {
    if (tab === "bulk") void loadBulkCustomers();
  }, [tab, loadBulkCustomers]);

  // Load history
  const loadHistory = useCallback(async (page = historyPage) => {
    setHistoryLoading(true);
    try {
      const res = await getAdminSmsHistory({
        search: historySearch.trim(),
        status: historyStatus,
        language: historyLang,
        source: historySource,
        page,
        limit: 25,
      });
      setHistoryItems(res.items);
      setHistoryTotal(res.total);
      setHistoryPage(res.page);
      setHistoryPages(res.pages);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load SMS history.");
    } finally {
      setHistoryLoading(false);
    }
  }, [historySearch, historyStatus, historyLang, historySource, historyPage]);

  useEffect(() => {
    if (tab === "history") void loadHistory(historyPage);
  }, [tab, historyPage, loadHistory]);

  const effectiveIndividualLang: "en" | "fr" =
    individualLangMode === "customer"
      ? selectedCustomer?.preferredLanguage ?? "en"
      : individualLangMode;

  const individualPreviewText = useMemo(() => {
    return renderPreview(individualMessage, {
      brand: "XLINK HOTSPOT",
      name: selectedCustomer?.name || manualName || "Customer",
      packageName: selectedCustomer?.latestPackageName || "Daily Pass",
      reference: selectedCustomer?.latestReference || "XLK-REF",
      expiresAt: selectedCustomer?.latestExpiresAt
        ? formatDateTime(selectedCustomer.latestExpiresAt)
        : "24h",
      date: formatDateTime(new Date().toISOString()),
      details: "",
    });
  }, [individualMessage, selectedCustomer, manualName]);

  const individualStats = useMemo(
    () => estimateSegments(individualPreviewText),
    [individualPreviewText],
  );

  const canSendIndividual = status?.permissions.canSendIndividual ?? admin.role === "owner";
  const canSendBulk = status?.permissions.canSendBulk ?? admin.role === "owner";
  const canManageTemplates =
    status?.permissions.canManageTemplates ?? ["owner", "administrator"].includes(admin.role);

  function applyIndividualTemplate(key: string) {
    setIndividualTemplateKey(key);
    const tpl = templates.find((t) => t.key === key);
    if (!tpl) return;
    setIndividualMessage(tpl[effectiveIndividualLang]);
    singleKeyRef.current = createClientKey("ind");
  }

  function applyBulkTemplate(key: string) {
    setBulkTemplateKey(key);
    const tpl = templates.find((t) => t.key === key);
    if (!tpl) return;
    setBulkMessageEn(tpl.en);
    setBulkMessageFr(tpl.fr);
    bulkKeyRef.current = createClientKey("bulk");
  }

  async function handleSendIndividual(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSendIndividual || sendingSingle) return;
    const phone = (selectedCustomer?.phoneNumber || manualPhone).trim();
    if (!phone) {
      setError("Select a customer or enter a Ghanaian phone number.");
      return;
    }
    if (!individualMessage.trim()) {
      setError("Enter a message before sending.");
      return;
    }
    setSendingSingle(true);
    setError(null);
    setNotice(null);
    try {
      const result = await sendAdminSms({
        customerId: selectedCustomer?.id || null,
        phone,
        customerName: selectedCustomer?.name || manualName.trim(),
        message: individualPreviewText,
        language: individualLangMode,
        templateKey: individualTemplateKey,
        idempotencyKey: singleKeyRef.current,
      });
      singleKeyRef.current = createClientKey("ind");
      if (result.record.status === "not_configured") {
        setNotice(
          "Message recorded as not configured. Set MOOLRE_SMS_VAS_KEY and MOOLRE_SMS_SENDER_ID on the server to enable live sending.",
        );
      } else if (result.record.status === "sent") {
        setNotice(
          `SMS accepted by Moolre for ${result.record.recipientPhone}${result.record.providerReference ? ` (Ref: ${result.record.providerReference})` : ""}.`,
        );
      } else {
        setNotice(`SMS status: ${smsStatusLabel(result.record.status)}.`);
      }
      setIndividualMessage("");
      void loadMeta();
    } catch (cause) {
      if (cause instanceof AdminApiError && cause.status === 502) {
        singleKeyRef.current = createClientKey("ind");
        const detail = cause.message || "Moolre did not accept the SMS request.";
        setError(`${detail} Check your SMS bundle balance, approved Sender ID, and Moolre API key.`);
        void loadMeta(true);
      } else {
        setError(cause instanceof Error ? cause.message : "Failed to send SMS.");
      }
    } finally {
      setSendingSingle(false);
    }
  }

  async function handleOpenBulkConfirm() {
    if (!canSendBulk) return;
    setError(null);
    setNotice(null);
    if (!selectAllMatching && selectedBulkIds.length === 0) {
      setError("Select at least one customer or check 'Select all matching customers'.");
      return;
    }
    if (bulkLangMode === "en" && !bulkMessageEn.trim()) {
      setError("Enter an English message.");
      return;
    }
    if (bulkLangMode === "fr" && !bulkMessageFr.trim()) {
      setError("Enter a French message.");
      return;
    }
    if (bulkLangMode === "customer" && (!bulkMessageEn.trim() || !bulkMessageFr.trim())) {
      setError("Enter both English and French versions when sending in each customer's preferred language.");
      return;
    }

    try {
      const preview = await previewAdminBulkSms({
        filters: bulkFilters,
        selectedCustomerIds: selectAllMatching ? [] : selectedBulkIds,
      });
      if (preview.count === 0) {
        setError("No matching customers have a valid Ghanaian phone number.");
        return;
      }
      bulkKeyRef.current = createClientKey("bulk");
      setBulkPreview(preview);
      setBulkConfirmOpen(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to calculate recipient count.");
    }
  }

  async function handleConfirmBulkSend() {
    if (bulkLockRef.current || sendingBulk) return;
    bulkLockRef.current = true;
    setSendingBulk(true);
    setError(null);
    try {
      const res = await sendAdminBulkSms({
        filters: bulkFilters,
        selectedCustomerIds: selectAllMatching ? [] : selectedBulkIds,
        selectAllMatching,
        languageMode: bulkLangMode,
        templateKey: bulkTemplateKey,
        messageEn: bulkMessageEn.trim(),
        messageFr: bulkMessageFr.trim(),
        confirmed: true,
        idempotencyKey: bulkKeyRef.current,
      });
      setBulkConfirmOpen(false);
      setBulkPreview(null);
      setSelectedBulkIds([]);
      setSelectAllMatching(false);
      const b = res.batch;
      setNotice(
        `Bulk batch complete: ${b.recipientCount} recipients · ${b.sentCount} accepted · ${b.failedCount} failed${b.notConfiguredCount ? ` · ${b.notConfiguredCount} not configured` : ""}.`,
      );
      bulkKeyRef.current = createClientKey("bulk");
      void loadMeta();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Bulk SMS failed.");
    } finally {
      setSendingBulk(false);
      bulkLockRef.current = false;
    }
  }

  async function handleSaveTemplates(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManageTemplates) return;
    setSavingTemplates(true);
    setError(null);
    setNotice(null);
    try {
      const res = await updateAdminSmsTemplates(
        draftTemplates.map((t) => ({ key: t.key, label: t.label, en: t.en, fr: t.fr })),
      );
      setTemplates(res.templates);
      setDraftTemplates(res.templates.map((t) => ({ ...t })));
      setNotice("SMS templates saved.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to save SMS templates.");
    } finally {
      setSavingTemplates(false);
    }
  }

  function toggleBulkCustomer(id: string) {
    setSelectAllMatching(false);
    setSelectedBulkIds((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  }

  const adminTemplates = templates.filter((t) => t.category === "admin");
  const draftAdminTemplates = draftTemplates.filter((t) => t.category === "admin");
  const draftAutomatedTemplates = draftTemplates.filter((t) => t.category === "automated");

  return (
    <div className="xl-page">
      <div className="xl-page-head">
        <div>
          <h1>SMS management</h1>
          <p>Send individual or bulk English and French messages via the Moolre SMS adapter.</p>
        </div>
        <div className="xl-page-actions">
          <button type="button" className="xl-btn" onClick={() => void loadMeta(true)} disabled={loadingMeta}>
            <RefreshCw size={15} aria-hidden="true" />
            Refresh
          </button>
        </div>
      </div>

      <section className="xl-kpi-strip xl-kpi-strip--4" aria-label="SMS overview">
        <div
          className={`xl-kpi ${
            bundleBalance?.available
              ? bundleBalance.balance === 0
                ? "xl-kpi--rose"
                : bundleBalance.isLow
                  ? "xl-kpi--amber"
                  : "xl-kpi--emerald"
              : bundleBalance?.status === "error"
                ? "xl-kpi--rose"
                : "xl-kpi--blue"
          }`}
        >
          <span className="xl-kpi-label">SMS bundle</span>
          <strong className="xl-kpi-value xl-tabular">
            {bundleBalance?.available && bundleBalance.balance !== null
              ? `${bundleBalance.balance.toLocaleString()} ${bundleBalance.unit}`
              : loadingMeta
                ? "Loading…"
                : bundleBalance?.status === "not_configured"
                  ? "Not configured"
                  : "Unavailable"}
          </strong>
          <span
            className={`xl-kpi-sub${
              bundleBalance?.available && bundleBalance.balance === 0
                ? " xl-kpi-sub--bad"
                : bundleBalance?.isLow
                  ? " xl-kpi-sub--warn"
                  : ""
            }`}
          >
            {bundleBalance?.available
              ? bundleBalance.balance === 0
                ? "Bundle empty · top up on Moolre"
                : bundleBalance.isLow
                  ? `Low balance (alert at ${bundleBalance.lowBalanceThreshold.toLocaleString()})`
                  : `Live from Moolre · ${formatDateTime(bundleBalance.checkedAt)}`
              : bundleBalance?.error || "Connect Moolre to check live bundle"}
          </span>
        </div>
        <div className="xl-kpi xl-kpi--blue">
          <span className="xl-kpi-label">Moolre provider</span>
          <strong className="xl-kpi-value xl-kpi-value--compact">
            {status?.configured ? "Configured" : "Not configured"}
          </strong>
          <span className="xl-kpi-sub">
            {status?.configured
              ? "Server credentials active"
              : "Set MOOLRE_SMS_VAS_KEY & SENDER_ID"}
          </span>
        </div>
        <div className="xl-kpi xl-kpi--emerald">
          <span className="xl-kpi-label">Sent today / month</span>
          <strong className="xl-kpi-value xl-kpi-value--compact">
            {usage ? `${usage.todayCount} / ${usage.monthCount}` : "—"}
          </strong>
          <span className="xl-kpi-sub">
            {usage ? `${usage.sent} accepted · ${usage.failed} failed` : "Loading usage"}
          </span>
        </div>
        <div className="xl-kpi xl-kpi--indigo">
          <span className="xl-kpi-label">By language</span>
          <strong className="xl-kpi-value xl-kpi-value--compact">
            {usage ? `EN ${usage.byLanguage.en} · FR ${usage.byLanguage.fr}` : "—"}
          </strong>
          <span className="xl-kpi-sub">
            {usage ? `${usage.estimatedSegments} estimated segments` : ""}
          </span>
        </div>
      </section>

      {bundleBalance?.available && bundleBalance.isLow && (
        <div
          className={`xl-notice ${bundleBalance.balance === 0 ? "xl-notice--error" : "xl-notice--warn"}`}
          role="alert"
        >
          <AlertTriangle size={16} aria-hidden="true" />
          <div className="xl-notice-body">
            <strong>
              {bundleBalance.balance === 0 ? "SMS bundle is empty:" : "SMS bundle running low:"}
            </strong>{" "}
            {bundleBalance.balance?.toLocaleString()} {bundleBalance.unit} remaining
            {bundleBalance.lowBalanceThreshold > 0
              ? ` (alert threshold: ${bundleBalance.lowBalanceThreshold.toLocaleString()})`
              : ""}
            . Top up your SMS bundle in Moolre so login credentials and notifications keep sending.
          </div>
        </div>
      )}

      {status && status.limitations.length > 0 && (
        <div className="xl-notice" role="note">
          <Info size={16} aria-hidden="true" />
          <div className="xl-notice-body">
            <strong>Provider reporting limitations:</strong>{" "}
            {status.limitations.join(" ")}
          </div>
        </div>
      )}

      {error && (
        <div className="xl-notice xl-notice--error" role="alert">
          <AlertTriangle size={16} aria-hidden="true" />
          <div className="xl-notice-body">{error}</div>
        </div>
      )}
      {notice && (
        <div className="xl-notice xl-notice--ok" role="status">
          <CheckCircle2 size={16} aria-hidden="true" />
          <div className="xl-notice-body">{notice}</div>
        </div>
      )}

      <div className="xl-tabs" role="tablist" aria-label="SMS sections">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "send"}
          className={`xl-tab${tab === "send" ? " xl-tab--active" : ""}`}
          onClick={() => switchTab("send")}
        >
          <Send size={14} aria-hidden="true" /> Individual SMS
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "bulk"}
          className={`xl-tab${tab === "bulk" ? " xl-tab--active" : ""}`}
          onClick={() => switchTab("bulk")}
        >
          <Users size={14} aria-hidden="true" /> Bulk SMS
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "templates"}
          className={`xl-tab${tab === "templates" ? " xl-tab--active" : ""}`}
          onClick={() => switchTab("templates")}
        >
          <FileText size={14} aria-hidden="true" /> Templates
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "history"}
          className={`xl-tab${tab === "history" ? " xl-tab--active" : ""}`}
          onClick={() => switchTab("history")}
        >
          History
        </button>
      </div>

      {/* TAB 1: INDIVIDUAL SMS */}
      {tab === "send" && (
        <div className="xl-grid-2">
          <form className="xl-panel" onSubmit={handleSendIndividual}>
            <div className="xl-panel-head">
              <h2>Send individual SMS</h2>
              {!canSendIndividual && <span className="xl-status xl-status--bad">Restricted</span>}
            </div>

            {!canSendIndividual && (
              <div className="xl-notice xl-notice--warn" style={{ marginBottom: 12 }}>
                <AlertTriangle size={16} />
                <div className="xl-notice-body">
                  Your role does not currently have permission to send SMS. Update permissions in Settings.
                </div>
              </div>
            )}

            <div className="xl-field" style={{ marginBottom: 14 }}>
              <label htmlFor="sms-cust-search">Search customer by phone or name</label>
              <div className="xl-search-wrap">
                <Search size={15} className="xl-search-icon" aria-hidden="true" />
                <input
                  id="sms-cust-search"
                  className="xl-input xl-input--search"
                  placeholder="Type phone number or name…"
                  value={customerSearch}
                  onChange={(e) => setCustomerSearch(e.target.value)}
                />
              </div>
              {customerOptions.length > 0 && (
                <div className="xl-sms-picker" role="listbox" aria-label="Matching customers">
                  {customerOptions.map((c) => {
                    const isSelected = selectedCustomer?.id === c.id;
                    return (
                      <button
                        key={c.id}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        className={`xl-sms-picker-item${isSelected ? " xl-sms-picker-item--selected" : ""}`}
                        onClick={() => {
                          setSelectedCustomer(c);
                          setManualPhone(c.phoneNumber);
                          setManualName(c.name);
                          singleKeyRef.current = createClientKey("ind");
                        }}
                      >
                        <div>
                          <strong>{c.name || c.phoneNumber}</strong>
                          <span>{c.phoneNumber}{c.latestPackageName ? ` · ${c.latestPackageName}` : ""}</span>
                        </div>
                        <span className="xl-status xl-status--neutral">
                          {c.preferredLanguage.toUpperCase()}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="xl-form-grid">
              <div className="xl-field">
                <label htmlFor="sms-phone">Recipient phone (Ghana)</label>
                <input
                  id="sms-phone"
                  className="xl-input xl-mono"
                  type="tel"
                  placeholder="+233240000000"
                  value={manualPhone}
                  onChange={(e) => {
                    setManualPhone(e.target.value);
                    if (selectedCustomer && e.target.value !== selectedCustomer.phoneNumber) {
                      setSelectedCustomer(null);
                    }
                  }}
                  required
                />
              </div>
              <div className="xl-field">
                <label htmlFor="sms-lang-mode">Message language</label>
                <select
                  id="sms-lang-mode"
                  className="xl-select"
                  value={individualLangMode}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val === "customer" || val === "en" || val === "fr") {
                      setIndividualLangMode(val);
                    }
                  }}
                >
                  <option value="customer">
                    Customer saved language{selectedCustomer ? ` (${selectedCustomer.preferredLanguage.toUpperCase()})` : " (EN default)"}
                  </option>
                  <option value="en">English (EN)</option>
                  <option value="fr">French (FR)</option>
                </select>
              </div>
              <div className="xl-field xl-field--full">
                <label htmlFor="sms-tpl-select">Use template (optional)</label>
                <select
                  id="sms-tpl-select"
                  className="xl-select"
                  value={individualTemplateKey}
                  onChange={(e) => applyIndividualTemplate(e.target.value)}
                >
                  <option value="">Custom message</option>
                  {adminTemplates.map((tpl) => (
                    <option key={tpl.key} value={tpl.key}>
                      {tpl.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="xl-field xl-field--full">
                <label htmlFor="sms-message">Message</label>
                <textarea
                  id="sms-message"
                  className="xl-textarea"
                  rows={5}
                  maxLength={1000}
                  placeholder={
                    effectiveIndividualLang === "fr"
                      ? "Saisissez votre message en francais…"
                      : "Type your message…"
                  }
                  value={individualMessage}
                  onChange={(e) => setIndividualMessage(e.target.value)}
                  required
                />
                <span className="xl-help">
                  {individualStats.chars} chars · {individualStats.segments} segment
                  {individualStats.segments === 1 ? "" : "s"} ({individualStats.encoding})
                </span>
              </div>
            </div>

            <div className="xl-form-actions">
              <button
                type="submit"
                className="xl-btn xl-btn--primary"
                disabled={!canSendIndividual || sendingSingle}
              >
                <Send size={15} aria-hidden="true" />
                {sendingSingle ? "Sending…" : "Send SMS"}
              </button>
              {selectedCustomer && (
                <button
                  type="button"
                  className="xl-btn"
                  onClick={() => {
                    setSelectedCustomer(null);
                    setManualPhone("");
                    setManualName("");
                  }}
                >
                  Clear customer
                </button>
              )}
            </div>
          </form>

          <aside className="xl-panel">
            <div className="xl-panel-head">
              <h2>Message preview</h2>
              <span className="xl-status xl-status--neutral">
                {effectiveIndividualLang.toUpperCase()}
              </span>
            </div>
            <dl className="xl-kv-grid" style={{ marginBottom: 16 }}>
              <div>
                <dt>Recipient</dt>
                <dd>{selectedCustomer?.name || manualName || "—"}</dd>
              </div>
              <div>
                <dt>Phone</dt>
                <dd className="xl-mono">{manualPhone || "—"}</dd>
              </div>
            </dl>
            <div className="xl-sms-preview-box">
              {individualPreviewText || "Your rendered SMS preview will appear here."}
            </div>
          </aside>
        </div>
      )}

      {/* TAB 2: BULK SMS */}
      {tab === "bulk" && (
        <div style={{ display: "grid", gap: 16 }}>
          <section className="xl-panel">
            <div className="xl-panel-head">
              <h2>Filter recipients</h2>
              <span className="xl-panel-meta">{bulkCustomers.length} matching with valid GH phone</span>
            </div>
            <div className="xl-form-grid xl-form-grid--3">
              <div className="xl-field">
                <label htmlFor="bulk-search">Search</label>
                <input
                  id="bulk-search"
                  className="xl-input"
                  placeholder="Phone or name"
                  value={bulkFilters.search ?? ""}
                  onChange={(e) => setBulkFilters((f) => ({ ...f, search: e.target.value }))}
                />
              </div>
              <div className="xl-field">
                <label htmlFor="bulk-sub">Subscription</label>
                <select
                  id="bulk-sub"
                  className="xl-select"
                  value={bulkFilters.subscription ?? "all"}
                  onChange={(e) =>
                    setBulkFilters((f) => ({
                      ...f,
                      subscription: e.target.value as AdminSmsBulkFilters["subscription"],
                    }))
                  }
                >
                  <option value="all">All</option>
                  <option value="active">Active subscription</option>
                  <option value="expired">Expired / inactive</option>
                </select>
              </div>
              <div className="xl-field">
                <label htmlFor="bulk-pkg">Package</label>
                <select
                  id="bulk-pkg"
                  className="xl-select"
                  value={bulkFilters.packageId ?? "all"}
                  onChange={(e) => setBulkFilters((f) => ({ ...f, packageId: e.target.value }))}
                >
                  <option value="all">All packages</option>
                  {packages.map((pkg) => (
                    <option key={pkg.id} value={pkg.id}>
                      {pkg.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="xl-field">
                <label htmlFor="bulk-pay">Payment status</label>
                <select
                  id="bulk-pay"
                  className="xl-select"
                  value={bulkFilters.paymentStatus ?? "all"}
                  onChange={(e) =>
                    setBulkFilters((f) => ({
                      ...f,
                      paymentStatus: e.target.value as AdminSmsBulkFilters["paymentStatus"],
                    }))
                  }
                >
                  <option value="all">All</option>
                  <option value="paid">Paid</option>
                  <option value="unpaid">Unpaid</option>
                  <option value="failed">Has failed payment</option>
                </select>
              </div>
              <div className="xl-field">
                <label htmlFor="bulk-lang">Customer language</label>
                <select
                  id="bulk-lang"
                  className="xl-select"
                  value={bulkFilters.language ?? "all"}
                  onChange={(e) =>
                    setBulkFilters((f) => ({
                      ...f,
                      language: e.target.value as AdminSmsBulkFilters["language"],
                    }))
                  }
                >
                  <option value="all">All languages</option>
                  <option value="en">English (EN)</option>
                  <option value="fr">French (FR)</option>
                </select>
              </div>
            </div>

            <div style={{ marginTop: 14, display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
              <label className="xl-check">
                <input
                  type="checkbox"
                  checked={selectAllMatching}
                  onChange={(e) => {
                    setSelectAllMatching(e.target.checked);
                    if (e.target.checked) setSelectedBulkIds([]);
                  }}
                />
                <span className="xl-check-text">
                  <strong>Select all matching customers ({bulkCustomers.length})</strong>
                </span>
              </label>
              <span className="xl-help">
                {selectAllMatching
                  ? `${bulkCustomers.length} recipients selected`
                  : `${selectedBulkIds.length} explicitly selected`}
              </span>
            </div>

            <div className="xl-table-wrap" style={{ marginTop: 12, maxHeight: 280, overflowY: "auto", border: "1px solid var(--xl-line)", borderRadius: 8 }}>
              <table className="xl-table">
                <thead>
                  <tr>
                    <th style={{ width: 38 }}>Sel</th>
                    <th>Customer</th>
                    <th>Language</th>
                    <th>Package</th>
                    <th>Subscription</th>
                  </tr>
                </thead>
                <tbody>
                  {bulkLoadingCustomers ? (
                    <tr><td colSpan={5}>Loading customers…</td></tr>
                  ) : bulkCustomers.length === 0 ? (
                    <tr><td colSpan={5}>No customers match the current filters.</td></tr>
                  ) : (
                    bulkCustomers.slice(0, 100).map((c) => {
                      const checked = selectAllMatching || selectedBulkIds.includes(c.id);
                      return (
                        <tr key={c.id}>
                          <td>
                            <input
                              type="checkbox"
                              aria-label={`Select ${c.phoneNumber}`}
                              checked={checked}
                              onChange={() => toggleBulkCustomer(c.id)}
                            />
                          </td>
                          <td>
                            <strong>{c.name || c.phoneNumber}</strong>
                            <span className="xl-cell-sub xl-mono">{c.phoneNumber}</span>
                          </td>
                          <td>{c.preferredLanguage.toUpperCase()}</td>
                          <td>{c.latestPackageName || "—"}</td>
                          <td>
                            <span className={`xl-status xl-status--${c.activeSessions > 0 ? "ok" : "neutral"}`}>
                              {c.activeSessions > 0 ? "Active" : "Expired"}
                            </span>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </section>

          <section className="xl-panel">
            <div className="xl-panel-head">
              <h2>Compose bulk message</h2>
              {!canSendBulk && <span className="xl-status xl-status--bad">Restricted</span>}
            </div>
            <div className="xl-form-grid">
              <div className="xl-field">
                <label htmlFor="bulk-lang-mode">Language mode</label>
                <select
                  id="bulk-lang-mode"
                  className="xl-select"
                  value={bulkLangMode}
                  onChange={(e) => setBulkLangMode(e.target.value as "customer" | "en" | "fr")}
                >
                  <option value="customer">Use each customer&apos;s preferred language</option>
                  <option value="en">Send English to everyone</option>
                  <option value="fr">Send French to everyone</option>
                </select>
              </div>
              <div className="xl-field">
                <label htmlFor="bulk-tpl-select">Use template (optional)</label>
                <select
                  id="bulk-tpl-select"
                  className="xl-select"
                  value={bulkTemplateKey}
                  onChange={(e) => applyBulkTemplate(e.target.value)}
                >
                  <option value="">Custom message</option>
                  {adminTemplates.map((tpl) => (
                    <option key={tpl.key} value={tpl.key}>
                      {tpl.label}
                    </option>
                  ))}
                </select>
              </div>
              {(bulkLangMode === "customer" || bulkLangMode === "en") && (
                <div className="xl-field">
                  <label htmlFor="bulk-msg-en">English message</label>
                  <textarea
                    id="bulk-msg-en"
                    className="xl-textarea"
                    rows={4}
                    maxLength={1000}
                    value={bulkMessageEn}
                    onChange={(e) => setBulkMessageEn(e.target.value)}
                    placeholder="English text…"
                  />
                  <span className="xl-help">
                    {estimateSegments(bulkMessageEn).chars} chars · {estimateSegments(bulkMessageEn).segments} seg
                  </span>
                </div>
              )}
              {(bulkLangMode === "customer" || bulkLangMode === "fr") && (
                <div className="xl-field">
                  <label htmlFor="bulk-msg-fr">French message</label>
                  <textarea
                    id="bulk-msg-fr"
                    className="xl-textarea"
                    rows={4}
                    maxLength={1000}
                    value={bulkMessageFr}
                    onChange={(e) => setBulkMessageFr(e.target.value)}
                    placeholder="Texte en francais…"
                  />
                  <span className="xl-help">
                    {estimateSegments(bulkMessageFr).chars} chars · {estimateSegments(bulkMessageFr).segments} seg
                  </span>
                </div>
              )}
            </div>
            <div className="xl-form-actions">
              <button
                type="button"
                className="xl-btn xl-btn--primary"
                disabled={!canSendBulk || sendingBulk}
                onClick={() => void handleOpenBulkConfirm()}
              >
                <Send size={15} aria-hidden="true" />
                Review &amp; send bulk SMS
              </button>
              <span className="xl-help">Maximum 500 recipients per batch. Confirmation required.</span>
            </div>
          </section>
        </div>
      )}

      {/* TAB 3: TEMPLATES */}
      {tab === "templates" && (
        <form className="xl-panel" onSubmit={handleSaveTemplates}>
          <div className="xl-panel-head">
            <div>
              <h2>English &amp; French SMS templates</h2>
              <p>Keep variable tokens like {"{{name}}"}, {"{{packageName}}"}, and {"{{reference}}"} intact.</p>
            </div>
            {canManageTemplates ? (
              <button type="submit" className="xl-btn xl-btn--primary" disabled={savingTemplates}>
                <Save size={15} aria-hidden="true" />
                {savingTemplates ? "Saving…" : "Save templates"}
              </button>
            ) : (
              <span className="xl-status xl-status--neutral">Read-only</span>
            )}
          </div>

          <h3 style={{ margin: "4px 0 12px", fontSize: 15 }}>Admin broadcast &amp; manual templates</h3>
          <div className="xl-sms-template-list">
            {draftAdminTemplates.map((tpl) => (
              <div key={tpl.key} className="xl-sms-template-card">
                <div className="xl-sms-template-head">
                  <strong>{tpl.label}</strong>
                  <span className="xl-mono xl-cell-sub">
                    Variables: {tpl.variables.map((v) => `{{${v}}}`).join(", ")}
                  </span>
                </div>
                <div className="xl-form-grid">
                  <div className="xl-field">
                    <label htmlFor={`tpl-${tpl.key}-en`}>English</label>
                    <textarea
                      id={`tpl-${tpl.key}-en`}
                      className="xl-textarea"
                      rows={3}
                      maxLength={1000}
                      disabled={!canManageTemplates}
                      value={tpl.en}
                      onChange={(e) =>
                        setDraftTemplates((prev) =>
                          prev.map((item) => (item.key === tpl.key ? { ...item, en: e.target.value } : item)),
                        )
                      }
                    />
                  </div>
                  <div className="xl-field">
                    <label htmlFor={`tpl-${tpl.key}-fr`}>French</label>
                    <textarea
                      id={`tpl-${tpl.key}-fr`}
                      className="xl-textarea"
                      rows={3}
                      maxLength={1000}
                      disabled={!canManageTemplates}
                      value={tpl.fr}
                      onChange={(e) =>
                        setDraftTemplates((prev) =>
                          prev.map((item) => (item.key === tpl.key ? { ...item, fr: e.target.value } : item)),
                        )
                      }
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>

          <h3 style={{ margin: "24px 0 12px", fontSize: 15 }}>Automated customer event templates</h3>
          <div className="xl-sms-template-list">
            {draftAutomatedTemplates.map((tpl) => (
              <div key={tpl.key} className="xl-sms-template-card">
                <div className="xl-sms-template-head">
                  <strong>{tpl.label}</strong>
                  <span className="xl-mono xl-cell-sub">
                    Variables: {tpl.variables.map((v) => `{{${v}}}`).join(", ")}
                  </span>
                </div>
                <div className="xl-form-grid">
                  <div className="xl-field">
                    <label htmlFor={`tpl-${tpl.key}-en`}>English</label>
                    <textarea
                      id={`tpl-${tpl.key}-en`}
                      className="xl-textarea"
                      rows={3}
                      maxLength={1000}
                      disabled={!canManageTemplates}
                      value={tpl.en}
                      onChange={(e) =>
                        setDraftTemplates((prev) =>
                          prev.map((item) => (item.key === tpl.key ? { ...item, en: e.target.value } : item)),
                        )
                      }
                    />
                  </div>
                  <div className="xl-field">
                    <label htmlFor={`tpl-${tpl.key}-fr`}>French</label>
                    <textarea
                      id={`tpl-${tpl.key}-fr`}
                      className="xl-textarea"
                      rows={3}
                      maxLength={1000}
                      disabled={!canManageTemplates}
                      value={tpl.fr}
                      onChange={(e) =>
                        setDraftTemplates((prev) =>
                          prev.map((item) => (item.key === tpl.key ? { ...item, fr: e.target.value } : item)),
                        )
                      }
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>
        </form>
      )}

      {/* TAB 4: HISTORY */}
      {tab === "history" && (
        <section className="xl-panel xl-panel--flush">
          <div className="xl-toolbar">
            <div className="xl-search-wrap">
              <Search size={15} className="xl-search-icon" aria-hidden="true" />
              <input
                type="search"
                className="xl-input xl-input--search"
                placeholder="Search phone, message, or ref…"
                value={historySearch}
                onChange={(e) => {
                  setHistorySearch(e.target.value);
                  setHistoryPage(1);
                }}
              />
            </div>
            <select
              className="xl-select"
              style={{ width: "auto" }}
              aria-label="Filter by status"
              value={historyStatus}
              onChange={(e) => {
                setHistoryStatus(e.target.value);
                setHistoryPage(1);
              }}
            >
              <option value="all">All statuses</option>
              <option value="sent">Accepted</option>
              <option value="delivered">Delivered</option>
              <option value="failed">Failed</option>
              <option value="queued">Queued</option>
              <option value="not_configured">Not configured</option>
            </select>
            <select
              className="xl-select"
              style={{ width: "auto" }}
              aria-label="Filter by language"
              value={historyLang}
              onChange={(e) => {
                setHistoryLang(e.target.value);
                setHistoryPage(1);
              }}
            >
              <option value="all">All languages</option>
              <option value="en">EN</option>
              <option value="fr">FR</option>
            </select>
            <select
              className="xl-select"
              style={{ width: "auto" }}
              aria-label="Filter by source"
              value={historySource}
              onChange={(e) => {
                setHistorySource(e.target.value);
                setHistoryPage(1);
              }}
            >
              <option value="all">All sources</option>
              <option value="automated">Automated</option>
              <option value="individual">Individual</option>
              <option value="bulk">Bulk</option>
            </select>
            <button type="button" className="xl-btn xl-btn--sm" onClick={() => void loadHistory(historyPage)}>
              <RefreshCw size={14} aria-hidden="true" />
              Refresh
            </button>
          </div>

          {historyLoading ? (
            <div style={{ padding: 24 }}>
              <div className="xl-skeleton" />
            </div>
          ) : historyItems.length === 0 ? (
            <div className="xl-empty">
              <h3>No SMS records yet</h3>
              <p>Outbound automated, individual, and bulk messages will appear here.</p>
            </div>
          ) : (
            <>
              <div className="xl-table-wrap">
                <table className="xl-table">
                  <thead>
                    <tr>
                      <th>Recipient</th>
                      <th>Message</th>
                      <th>Lang</th>
                      <th>Source</th>
                      <th>Status</th>
                      <th>Provider ref / Error</th>
                      <th>Cost</th>
                      <th>Date</th>
                    </tr>
                  </thead>
                  <tbody>
                    {historyItems.map((item) => (
                      <tr key={item.id}>
                        <td>
                          <strong className="xl-mono">{item.recipientPhone}</strong>
                          {item.customerName && <span className="xl-cell-sub">{item.customerName}</span>}
                        </td>
                        <td style={{ maxWidth: 280 }}>
                          <span style={{ display: "block", fontSize: 13 }}>{item.message}</span>
                        </td>
                        <td>{item.language.toUpperCase()}</td>
                        <td style={{ textTransform: "capitalize" }}>{item.source}</td>
                        <td>
                          <span className={`xl-status xl-status--${statusTone(item.status === "sent" ? "ok" : item.status)}`}>
                            {smsStatusLabel(item.status)}
                          </span>
                          <span className="xl-cell-sub">{item.attemptCount} attempt{item.attemptCount === 1 ? "" : "s"}</span>
                        </td>
                        <td>
                          {item.providerReference ? (
                            <span className="xl-mono">{item.providerReference}</span>
                          ) : item.failureReason ? (
                            <span style={{ color: "var(--xl-bad)", fontSize: 12 }}>{item.failureReason}</span>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td>
                          {item.costAmount !== null
                            ? `${item.costCurrency || "GHS"} ${item.costAmount.toFixed(2)}`
                            : "Not reported"}
                        </td>
                        <td style={{ whiteSpace: "nowrap" }}>{formatDateTime(item.sentAt || item.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="xl-panel-head" style={{ borderTop: "1px solid var(--xl-line)", borderBottom: 0 }}>
                <span className="xl-panel-meta">
                  Page {historyPage} of {historyPages} ({historyTotal} total)
                </span>
                <div className="xl-row-actions">
                  <button
                    type="button"
                    className="xl-btn xl-btn--sm"
                    disabled={historyPage <= 1}
                    onClick={() => setHistoryPage((p) => Math.max(1, p - 1))}
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    className="xl-btn xl-btn--sm"
                    disabled={historyPage >= historyPages}
                    onClick={() => setHistoryPage((p) => Math.min(historyPages, p + 1))}
                  >
                    Next
                  </button>
                </div>
              </div>
            </>
          )}
        </section>
      )}

      {/* BULK CONFIRMATION MODAL */}
      {bulkConfirmOpen && bulkPreview && (
        <div
          className="xl-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="bulk-confirm-title"
          onClick={() => !sendingBulk && setBulkConfirmOpen(false)}
        >
          <div className="xl-modal" onClick={(e) => e.stopPropagation()}>
            <div className="xl-panel-head">
              <h2 id="bulk-confirm-title">Confirm bulk SMS send</h2>
              <button
                type="button"
                className="xl-btn xl-btn--sm xl-btn--ghost"
                aria-label="Close"
                disabled={sendingBulk}
                onClick={() => setBulkConfirmOpen(false)}
              >
                <X size={16} />
              </button>
            </div>
            <dl className="xl-kv-grid">
              <div>
                <dt>Total recipients</dt>
                <dd>{bulkPreview.count}</dd>
              </div>
              <div>
                <dt>Language split</dt>
                <dd>
                  {bulkLangMode === "en"
                    ? `${bulkPreview.count} EN`
                    : bulkLangMode === "fr"
                      ? `${bulkPreview.count} FR`
                      : `${bulkPreview.enCount} EN · ${bulkPreview.frCount} FR`}
                </dd>
              </div>
            </dl>
            {(bulkLangMode === "customer" || bulkLangMode === "en") && bulkMessageEn.trim() && (
              <div>
                <strong style={{ fontSize: 12, color: "var(--xl-muted)" }}>English preview</strong>
                <div className="xl-sms-preview-box" style={{ marginTop: 6 }}>{bulkMessageEn}</div>
              </div>
            )}
            {(bulkLangMode === "customer" || bulkLangMode === "fr") && bulkMessageFr.trim() && (
              <div>
                <strong style={{ fontSize: 12, color: "var(--xl-muted)" }}>French preview</strong>
                <div className="xl-sms-preview-box" style={{ marginTop: 6 }}>{bulkMessageFr}</div>
              </div>
            )}
            {!status?.configured && (
              <div className="xl-notice xl-notice--warn">
                <AlertTriangle size={16} />
                <div className="xl-notice-body">
                  Moolre credentials are not configured. Records will be logged as &ldquo;Not configured&rdquo; without sending live SMS.
                </div>
              </div>
            )}
            <div className="xl-form-actions">
              <button
                type="button"
                className="xl-btn xl-btn--primary"
                disabled={sendingBulk}
                onClick={() => void handleConfirmBulkSend()}
              >
                <Send size={15} aria-hidden="true" />
                {sendingBulk ? "Sending batch…" : `Send to ${bulkPreview.count} recipient${bulkPreview.count === 1 ? "" : "s"}`}
              </button>
              <button
                type="button"
                className="xl-btn"
                disabled={sendingBulk}
                onClick={() => setBulkConfirmOpen(false)}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
