import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  Plus,
  RefreshCw,
  Router as RouterIcon,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import {
  claimAdminRouterApiCredentialHandoff,
  createAdminRouter,
  createAdminRouterInstallationScript,
  disableAdminRouter,
  getAdminGatewayReadiness,
  getAdminGatewayRegistrations,
  getAdminNetwork,
  getAdminPackages,
  getAdminRouterEnrollment,
  getAdminRouterGatewayRegistration,
  getAdminRouterOnboardingStatus,
  getAdminRouters,
  provisionAdminRouterGateway,
  revokeAdminRouterEnrollment,
  revokeAdminRouterGateway,
  updateAdminRouter,
  type AdminGatewayReadiness,
  type AdminGatewayRegistration,
  type AdminIdentity,
  type AdminNetworkRouterStatus,
  type AdminPackage,
  type AdminRouter,
  type AdminRouterEnrollment,
  type AdminRouterInput,
  type AdminRouterMapping,
  type AdminRouterOnboardingStatus,
  type ClaimedRouterApiCredentials,
  type RouterOnboardingMode,
} from "../adminApi";
import {
  copyToClipboard,
  detectRouterNetworkConflicts,
  formatDateTime,
  formatRelativeTime,
  plainStatusLabel,
  statusTone,
} from "./utils";

const capacityOptions: Array<{ value: "S" | "M" | "L" | "XL"; title: string; desc: string }> = [
  { value: "S", title: "Small", desc: "Up to 200 devices" },
  { value: "M", title: "Medium", desc: "200–500 devices" },
  { value: "L", title: "Large", desc: "500–1,000 devices" },
  { value: "XL", title: "XL Campus", desc: "More than 1,000 devices" },
];

export function RoutersPage({ admin }: { admin: AdminIdentity }) {
  const canManage = admin.role !== "support";

  const [routers, setRouters] = useState<AdminRouter[]>([]);
  const [packages, setPackages] = useState<AdminPackage[]>([]);
  const [networkMap, setNetworkMap] = useState<Record<string, AdminNetworkRouterStatus>>({});
  const [gatewayRegistrations, setGatewayRegistrations] = useState<Record<string, AdminGatewayRegistration>>({});
  const [gatewayReadiness, setGatewayReadiness] = useState<AdminGatewayReadiness>({
    status: "unavailable",
    reason: "Checking gateway connection…",
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Two-step wizard state
  const wizardRef = useRef<HTMLElement | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardStep, setWizardStep] = useState<1 | 2>(1);
  const [editingRouter, setEditingRouter] = useState<AdminRouter | null>(null);
  const [savingPlan, setSavingPlan] = useState(false);
  const [step1Error, setStep1Error] = useState<string | null>(null);

  // Step 1 fields
  const [locationName, setLocationName] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [routerState, setRouterState] = useState<"blank" | "working">("blank");
  const [wifiVouchers, setWifiVouchers] = useState(true);
  const [pppoeLines, setPppoeLines] = useState(false);
  const [brandedPortal, setBrandedPortal] = useState(true);
  const [blockHotspotSharing, setBlockHotspotSharing] = useState(true);
  const [supportAccess, setSupportAccess] = useState(false);
  const [capacity, setCapacity] = useState<"S" | "M" | "L" | "XL">("S");
  const [loginPageAddress, setLoginPageAddress] = useState("192.168.90.1");
  const [officeNetwork, setOfficeNetwork] = useState(false);
  const [internetPort, setInternetPort] = useState("ether1");
  const [hotspotCidr, setHotspotCidr] = useState("192.168.90.0/24");
  const [pppoeCidr, setPppoeCidr] = useState("192.168.91.0/24");

  // Advanced Step 1 fields (collapsed by default)
  const [vendor, setVendor] = useState<"mikrotik" | "ruijie">("mikrotik");
  const [deviceModel, setDeviceModel] = useState("RB760iGS");
  const [firmwareVersion, setFirmwareVersion] = useState("7.25.2");
  const [ssid, setSsid] = useState("XLINK HOTSPOT");
  const [portalProfile, setPortalProfile] = useState("default");
  const [packageMappings, setPackageMappings] = useState<AdminRouterMapping[]>([]);

  // Step 2 state (connect & verify)
  const [activeRouter, setActiveRouter] = useState<AdminRouter | null>(null);
  const [enrollment, setEnrollment] = useState<AdminRouterEnrollment | null>(null);
  const [gatewayReg, setGatewayReg] = useState<AdminGatewayRegistration | null>(null);
  const [onboardingStatus, setOnboardingStatus] = useState<AdminRouterOnboardingStatus | null>(null);
  const [onboardingMode, setOnboardingMode] = useState<RouterOnboardingMode>("fresh-xlink");
  const [installScript, setInstallScript] = useState<{ script: string; expiresAt: string; gatewayId: string } | null>(null);
  const [scriptError, setScriptError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [checking, setChecking] = useState(false);
  const [lastCheckedAt, setLastCheckedAt] = useState<string | null>(null);
  const [claimedCreds, setClaimedCreds] = useState<ClaimedRouterApiCredentials | null>(null);
  const [claimingCreds, setClaimingCreds] = useState(false);
  const [gatewayBusy, setGatewayBusy] = useState(false);

  const loadAll = useCallback(async () => {
    try {
      const [routerList, pkgList, readinessRes, regsRes, netRes] = await Promise.allSettled([
        getAdminRouters(),
        getAdminPackages(),
        getAdminGatewayReadiness(),
        getAdminGatewayRegistrations(),
        getAdminNetwork(),
      ]);
      if (routerList.status === "fulfilled") setRouters(routerList.value);
      else throw routerList.reason;
      if (pkgList.status === "fulfilled") setPackages(pkgList.value);
      if (readinessRes.status === "fulfilled") setGatewayReadiness(readinessRes.value);
      if (regsRes.status === "fulfilled") {
        setGatewayRegistrations(Object.fromEntries(regsRes.value.map((r) => [r.routerId, r])));
      }
      if (netRes.status === "fulfilled") {
        setNetworkMap(Object.fromEntries((netRes.value.routers ?? []).map((r) => [r.id, r])));
      }
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load routers.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
    const id = window.setInterval(() => void loadAll(), 15000);
    return () => window.clearInterval(id);
  }, [loadAll]);

  const checkRouterNow = useCallback(async (routerId: string, silent = false) => {
    if (!silent) setChecking(true);
    try {
      const [enrRes, regRes, obRes, netRes, readyRes] = await Promise.allSettled([
        getAdminRouterEnrollment(routerId),
        getAdminRouterGatewayRegistration(routerId),
        getAdminRouterOnboardingStatus(routerId),
        getAdminNetwork(),
        getAdminGatewayReadiness(),
      ]);
      if (enrRes.status === "fulfilled") setEnrollment(enrRes.value);
      if (regRes.status === "fulfilled") {
        setGatewayReg(regRes.value);
        if (regRes.value) {
          setGatewayRegistrations((prev) => ({ ...prev, [routerId]: regRes.value! }));
        }
      }
      if (obRes.status === "fulfilled") setOnboardingStatus(obRes.value);
      if (netRes.status === "fulfilled") {
        setNetworkMap(Object.fromEntries((netRes.value.routers ?? []).map((r) => [r.id, r])));
      }
      if (readyRes.status === "fulfilled") setGatewayReadiness(readyRes.value);
      setLastCheckedAt(new Date().toISOString());
    } finally {
      if (!silent) setChecking(false);
    }
  }, []);

  // Auto-check every 5 seconds while Step 2 is open
  useEffect(() => {
    if (!wizardOpen || wizardStep !== 2 || !activeRouter) return;
    void checkRouterNow(activeRouter.id, true);
    const id = window.setInterval(() => {
      void checkRouterNow(activeRouter.id, true);
    }, 5000);
    return () => window.clearInterval(id);
  }, [wizardOpen, wizardStep, activeRouter?.id, checkRouterNow]);

  const networkConflicts = useMemo(
    () =>
      detectRouterNetworkConflicts({
        loginPageAddress,
        hotspotCidr,
        pppoeCidr,
        existingRouters: routers,
        editingRouterId: editingRouter?.id ?? null,
      }),
    [loginPageAddress, hotspotCidr, pppoeCidr, routers, editingRouter?.id],
  );

  function openNewWizard() {
    setEditingRouter(null);
    setActiveRouter(null);
    setLocationName("");
    setDisplayName("");
    setRouterState("blank");
    setWifiVouchers(true);
    setPppoeLines(false);
    setBrandedPortal(true);
    setBlockHotspotSharing(true);
    setSupportAccess(false);
    setCapacity("S");
    setLoginPageAddress("192.168.90.1");
    setHotspotCidr("192.168.90.0/24");
    setPppoeCidr("192.168.91.0/24");
    setOfficeNetwork(false);
    setInternetPort("ether1");
    setVendor("mikrotik");
    setDeviceModel("RB760iGS");
    setFirmwareVersion("7.25.2");
    setSsid("XLINK HOTSPOT");
    setPortalProfile("default");
    setPackageMappings([]);
    setOnboardingMode("fresh-xlink");
    setInstallScript(null);
    setScriptError(null);
    setClaimedCreds(null);
    setEnrollment(null);
    setGatewayReg(null);
    setOnboardingStatus(null);
    setLastCheckedAt(null);
    setError(null);
    setStep1Error(null);
    setNotice(null);
    setWizardStep(1);
    setWizardOpen(true);
  }

  function openEditWizard(router: AdminRouter, goToConnect = false) {
    setEditingRouter(router);
    setActiveRouter(router);
    setLocationName(router.location || router.displayName);
    setDisplayName(router.displayName);
    setRouterState(router.setupProfile?.routerState ?? "blank");
    setWifiVouchers(router.setupProfile?.wifiVouchers ?? true);
    setPppoeLines(router.setupProfile?.pppoeLines ?? false);
    setBrandedPortal(router.setupProfile?.brandedPortal ?? true);
    setBlockHotspotSharing(router.setupProfile?.blockHotspotSharing ?? true);
    setCapacity(router.setupProfile?.capacity ?? "S");
    const nextLoginIp = router.setupProfile?.loginPageAddress || "192.168.90.1";
    setLoginPageAddress(nextLoginIp);
    const ipParts = nextLoginIp.trim().split(".");
    if (
      ipParts.length === 4 &&
      ipParts.every((p) => /^\d{1,3}$/.test(p) && Number(p) >= 0 && Number(p) <= 255)
    ) {
      setHotspotCidr(`${ipParts[0]}.${ipParts[1]}.${ipParts[2]}.0/24`);
    } else {
      setHotspotCidr("192.168.90.0/24");
    }
    setPppoeCidr("192.168.91.0/24");
    setOfficeNetwork(router.setupProfile?.officeNetwork ?? false);
    setInternetPort(router.setupProfile?.internetPort || "ether1");
    setVendor(router.vendor === "ruijie" ? "ruijie" : "mikrotik");
    setDeviceModel(router.deviceModel || "RB760iGS");
    setFirmwareVersion(router.firmwareVersion || "7.25.2");
    setSsid(router.hotspotSettings?.ssid || router.displayName);
    setPortalProfile(router.hotspotSettings?.portalProfile || "default");
    setPackageMappings(router.hotspotSettings?.packageMappings?.map((m) => ({ ...m })) ?? []);
    const nextMode: RouterOnboardingMode = router.setupProfile?.routerState === "working" ? "preserve-existing" : "fresh-xlink";
    setOnboardingMode(nextMode);
    setInstallScript(null);
    setScriptError(null);
    setCopied(false);
    setClaimedCreds(null);
    setError(null);
    setStep1Error(null);
    setNotice(null);
    setWizardStep(goToConnect ? 2 : 1);
    setWizardOpen(true);
    window.requestAnimationFrame(() => {
      wizardRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    if (goToConnect) {
      void checkRouterNow(router.id);
      if (
        canManage &&
        router.enabled &&
        router.vendor === "mikrotik" &&
        router.registrationStatus === "unregistered"
      ) {
        setGenerating(true);
        void createAdminRouterInstallationScript(router.id, { mode: nextMode })
          .then((result) => {
            setInstallScript(result);
            setScriptError(null);
            setNotice("Setup command ready. Copy it and paste into MikroTik WinBox Terminal.");
            return checkRouterNow(router.id, true);
          })
          .catch((scriptCause: unknown) => {
            const message =
              scriptCause instanceof Error
                ? scriptCause.message
                : "Could not prepare the setup command yet. Click Retry.";
            setScriptError(message);
          })
          .finally(() => {
            setGenerating(false);
          });
      }
    }
  }

  async function handleSaveStep1(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cleanLocation = locationName.trim();
    if (!cleanLocation) {
      const msg = "Enter a location name for this router.";
      setStep1Error(msg);
      setError(msg);
      return;
    }
    if (networkConflicts.length > 0) {
      setStep1Error(networkConflicts[0]);
      setError(networkConflicts[0]);
      return;
    }
    const cleanName = (displayName.trim() || cleanLocation).slice(0, 100);
    const seenPackageIds = new Set<string>();
    const cleanPackageMappings = packageMappings
      .map((m) => ({ packageId: m.packageId.trim(), profileName: m.profileName.trim() }))
      .filter((m) => {
        if (!m.packageId || !m.profileName || seenPackageIds.has(m.packageId)) return false;
        seenPackageIds.add(m.packageId);
        return true;
      });
    const isWorkingRouter = routerState === "working";
    const payload: AdminRouterInput = {
      displayName: cleanName,
      location: cleanLocation,
      vendor,
      managementMode: "private-network",
      managementAddress: editingRouter?.managementAddress || loginPageAddress.trim(),
      deviceModel: deviceModel.trim() || "RB760iGS",
      firmwareVersion: firmwareVersion.trim() || "7.25.2",
      hotspotSettings: {
        ssid: (ssid.trim() || cleanName).slice(0, 32),
        portalProfile: (portalProfile.trim() || "default").slice(0, 80),
        packageMappings: cleanPackageMappings,
      },
      setupProfile: {
        routerState,
        wifiVouchers,
        pppoeLines,
        brandedPortal,
        blockHotspotSharing: isWorkingRouter ? false : blockHotspotSharing,
        capacity,
        loginPageAddress: loginPageAddress.trim(),
        officeNetwork: isWorkingRouter ? false : officeNetwork,
        internetPort: internetPort.trim() || "ether1",
      },
      enabled: editingRouter?.enabled ?? true,
    };

    setSavingPlan(true);
    setError(null);
    setStep1Error(null);
    setNotice(null);
    try {
      const saved = editingRouter
        ? (await updateAdminRouter(editingRouter.id, payload)).router
        : await createAdminRouter(payload);
      setActiveRouter(saved);
      setEditingRouter(saved);
      const nextMode: RouterOnboardingMode = routerState === "working" ? "preserve-existing" : "fresh-xlink";
      setOnboardingMode(nextMode);
      setInstallScript(null);
      setScriptError(null);
      setCopied(false);

      // Generate the WinBox command BEFORE switching to Step 2 so the command box
      // (or exact backend error) appears immediately on the first frame after Step 1.
      if (saved.vendor === "mikrotik") {
        setGenerating(true);
        try {
          const result = await createAdminRouterInstallationScript(saved.id, { mode: nextMode });
          setInstallScript(result);
          setScriptError(null);
          setNotice("Setup command ready. Copy it and paste into MikroTik WinBox Terminal.");
        } catch (scriptCause) {
          const message =
            scriptCause instanceof Error
              ? scriptCause.message
              : "Router profile saved, but we could not prepare the setup command yet. Click Retry.";
          setScriptError(message);
        } finally {
          setGenerating(false);
        }
      } else {
        setNotice(editingRouter ? "Router settings saved." : "Router profile saved.");
      }
      setWizardStep(2);
      window.requestAnimationFrame(() => {
        wizardRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
      void loadAll();
      void checkRouterNow(saved.id, true);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Unable to save router profile.";
      setStep1Error(message);
      setError(message);
    } finally {
      setSavingPlan(false);
    }
  }

  async function handleGenerateCommand(isRegenerate: boolean) {
    if (!activeRouter) return;
    if (
      isRegenerate &&
      !window.confirm("Create a new command? Any previously generated command will stop working.")
    ) {
      return;
    }
    setGenerating(true);
    setError(null);
    setScriptError(null);
    setCopied(false);
    try {
      const result = await createAdminRouterInstallationScript(activeRouter.id, { mode: onboardingMode });
      setInstallScript(result);
      setNotice("Installation command ready. Paste it in WinBox Terminal before it expires.");
      await checkRouterNow(activeRouter.id, true);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Unable to generate the installation command.";
      setScriptError(message);
      setError(message);
    } finally {
      setGenerating(false);
    }
  }

  async function handleCopy() {
    if (!installScript) return;
    try {
      await copyToClipboard(installScript.script);
      setCopied(true);
      setNotice("Command copied. Open WinBox Terminal, paste it, and press Enter.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not copy command.");
    }
  }

  async function handleClaimCredentials() {
    if (!activeRouter) return;
    setClaimingCreds(true);
    setError(null);
    try {
      const creds = await claimAdminRouterApiCredentialHandoff(activeRouter.id);
      setClaimedCreds(creds);
      await checkRouterNow(activeRouter.id, true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to retrieve one-time API credentials.");
    } finally {
      setClaimingCreds(false);
    }
  }

  async function handleProvisionPeer() {
    if (!activeRouter) return;
    setGatewayBusy(true);
    setError(null);
    try {
      const { registration } = await provisionAdminRouterGateway(activeRouter.id);
      setGatewayReg(registration);
      setNotice("WireGuard peer setup requested.");
      await checkRouterNow(activeRouter.id, true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to request peer setup.");
    } finally {
      setGatewayBusy(false);
    }
  }

  async function handleRevokePeer() {
    if (!activeRouter || !window.confirm(`Disconnect and revoke ${activeRouter.displayName}'s WireGuard registration? Reconnecting requires a fresh enrollment.`)) return;
    setGatewayBusy(true);
    setError(null);
    try {
      const { registration } = await revokeAdminRouterGateway(activeRouter.id);
      setGatewayReg(registration);
      setNotice("WireGuard revocation requested.");
      await checkRouterNow(activeRouter.id, true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to revoke registration.");
    } finally {
      setGatewayBusy(false);
    }
  }

  async function handleRevokeEnrollment() {
    if (!activeRouter || !window.confirm("Cancel this pending setup command?")) return;
    setGatewayBusy(true);
    setError(null);
    try {
      const res = await revokeAdminRouterEnrollment(activeRouter.id);
      setEnrollment(res);
      setInstallScript(null);
      setNotice("Pending installation command cancelled.");
      await loadAll();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to cancel pending command.");
    } finally {
      setGatewayBusy(false);
    }
  }

  async function handleDisableRouter(router: AdminRouter) {
    if (!window.confirm(`Disable ${router.displayName}? Historical payment records are kept.`)) return;
    setError(null);
    try {
      await disableAdminRouter(router.id);
      setNotice(`${router.displayName} disabled.`);
      await loadAll();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to disable router.");
    }
  }

  // Derive plain-English connection summary strictly from real per-router verification state
  const activeNet = activeRouter ? networkMap[activeRouter.id] : undefined;
  const backendSummary = onboardingStatus?.connectionSummary;
  const isVerifiedConnected = Boolean(
    backendSummary?.connected ?? (activeNet?.manageable === true && activeNet?.status === "online"),
  );
  const connectionStage:
    | "ready"
    | "setting_up"
    | "connecting_securely"
    | "finishing_setup"
    | "connected"
    | "needs_attention" = (() => {
    if (backendSummary) return backendSummary.stage;
    if (isVerifiedConnected) return "connected";
    if (gatewayReg?.status === "revoked" || gatewayReg?.provisioningStatus === "failed") return "needs_attention";
    if (gatewayReg?.status === "connected") return "finishing_setup";
    if (enrollment?.status === "registered") return "connecting_securely";
    if (gatewayReadiness.status !== "available") return "needs_attention";
    if (installScript || enrollment?.status === "pending") return "setting_up";
    return "ready";
  })();

  const stepIndex =
    connectionStage === "connected"
      ? 4
      : connectionStage === "finishing_setup"
        ? 3
        : connectionStage === "connecting_securely"
          ? 2
          : connectionStage === "setting_up"
            ? 1
            : 0;

  const connectedSinceLabel =
    backendSummary?.connectedSince ??
    gatewayReg?.connectedAt ??
    activeRouter?.routerAuthenticatedAt ??
    null;

  function routerRowStatus(router: AdminRouter): { label: string; tone: "ok" | "warn" | "bad" | "info" | "neutral" } {
    if (!router.enabled) return { label: "Turned off", tone: "neutral" };
    const reg = gatewayRegistrations[router.id];
    const net = networkMap[router.id];
    if (net?.manageable === true && net?.status === "online") {
      return { label: "Connected", tone: "ok" };
    }
    if (reg?.status === "revoked") return { label: "Disconnected", tone: "bad" };
    if (
      reg?.provisioningStatus === "failed" ||
      net?.routerOsStatus === "certificate_error" ||
      net?.routerOsStatus === "authentication_failed"
    ) {
      return { label: "Connection needs attention", tone: "bad" };
    }
    if (reg?.status === "connected") return { label: "Finishing setup", tone: "info" };
    if (router.registrationStatus === "registered") return { label: "Connecting securely", tone: "info" };
    if (router.registrationStatus === "pending") return { label: "Setting up", tone: "warn" };
    if (net?.status === "offline") return { label: "Offline", tone: "bad" };
    return { label: "Not connected", tone: "neutral" };
  }

  return (
    <>
      <div className="xl-page-head">
        <div>
          <h1>Routers</h1>
          <p>Add a router, paste one command into MikroTik WinBox, and XLINK connects everything automatically.</p>
        </div>
        <div className="xl-page-actions">
          <button type="button" className="xl-btn" onClick={() => void loadAll()}>
            <RefreshCw size={15} aria-hidden="true" />
            Refresh
          </button>
          {canManage && (
            <button type="button" className="xl-btn xl-btn--primary" onClick={openNewWizard}>
              <Plus size={15} aria-hidden="true" />
              Add router
            </button>
          )}
        </div>
      </div>

      {gatewayReadiness.status !== "available" && (
        <div className="xl-notice xl-notice--warn" role="status">
          <div className="xl-notice-body">
            <AlertTriangle size={17} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
            <div>
              <strong>Connection service is currently unavailable</strong>
              <span style={{ display: "block", fontSize: 12 }}>
                You can still save router profiles now and finish connecting once the service is back online.
              </span>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="xl-notice xl-notice--error" role="alert">
          <div className="xl-notice-body">
            <AlertTriangle size={16} aria-hidden="true" />
            <span>{error}</span>
          </div>
          <button type="button" className="xl-btn xl-btn--sm xl-btn--ghost" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      )}
      {notice && (
        <div className="xl-notice xl-notice--ok" role="status">
          <div className="xl-notice-body">
            <CheckCircle2 size={16} aria-hidden="true" />
            <span>{notice}</span>
          </div>
          <button type="button" className="xl-btn xl-btn--sm xl-btn--ghost" onClick={() => setNotice(null)}>
            Dismiss
          </button>
        </div>
      )}

      {/* Two-Step Wizard */}
      {wizardOpen && (
        <section ref={wizardRef} className="xl-panel xl-panel--flush" aria-label="Router setup wizard">
          <div className="xl-stepper">
            <button
              type="button"
              className={`xl-step${wizardStep === 1 ? " xl-step--active" : ""}${activeRouter ? " xl-step--done" : ""}`}
              onClick={() => setWizardStep(1)}
            >
              <span className="xl-step-num">{activeRouter && wizardStep === 2 ? <Check size={14} /> : "1"}</span>
              <span>
                <strong style={{ display: "block", fontSize: 13 }}>1. Router details</strong>
                <span style={{ fontSize: 12, color: "var(--xl-muted)" }}>Location, router type, and services</span>
              </span>
            </button>
            <button
              type="button"
              className={`xl-step${wizardStep === 2 ? " xl-step--active" : ""}`}
              onClick={() => activeRouter && setWizardStep(2)}
              disabled={!activeRouter}
            >
              <span className="xl-step-num">{isVerifiedConnected ? <Check size={14} /> : "2"}</span>
              <span>
                <strong style={{ display: "block", fontSize: 13 }}>2. Paste & connect</strong>
                <span style={{ fontSize: 12, color: "var(--xl-muted)" }}>One command connects automatically</span>
              </span>
            </button>
          </div>

          <div style={{ padding: 20, display: "flex", flexDirection: "column", gap: 20 }}>
            {wizardStep === 1 ? (
              <form onSubmit={handleSaveStep1} style={{ display: "flex", flexDirection: "column", gap: 20 }}>
                <div className="xl-form-grid">
                  <div className="xl-field">
                    <label htmlFor="xl-router-location">Location name *</label>
                    <input
                      id="xl-router-location"
                      className="xl-input"
                      value={locationName}
                      onChange={(e) => setLocationName(e.target.value)}
                      placeholder="e.g. Main Shop, Accra"
                      required
                      maxLength={120}
                    />
                    <span className="xl-help">Where this router is installed.</span>
                  </div>
                  <div className="xl-field">
                    <label htmlFor="xl-router-name">Display name (optional)</label>
                    <input
                      id="xl-router-name"
                      className="xl-input"
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                      placeholder="Defaults to location name"
                      maxLength={100}
                    />
                  </div>
                </div>

                {/* Blank vs Working */}
                <div className="xl-field">
                  <span className="xl-field-label">Which router is this?</span>
                  <div className="xl-choice-grid">
                    <label className={`xl-choice${routerState === "blank" ? " xl-choice--selected" : ""}`}>
                      <input
                        type="radio"
                        name="routerState"
                        checked={routerState === "blank"}
                        onChange={() => setRouterState("blank")}
                      />
                      <div>
                        <strong>Blank router</strong>
                        <span>XLINK configures the selected network services and secure remote management settings.</span>
                      </div>
                    </label>
                    <label className={`xl-choice${routerState === "working" ? " xl-choice--selected" : ""}`}>
                      <input
                        type="radio"
                        name="routerState"
                        checked={routerState === "working"}
                        onChange={() => {
                          setRouterState("working");
                          setBlockHotspotSharing(false);
                          setOfficeNetwork(false);
                        }}
                      />
                      <div>
                        <strong>Router already working</strong>
                        <span>Preserve your current network and connect it to XLINK without resetting existing rules.</span>
                      </div>
                    </label>
                  </div>
                </div>

                {/* Services */}
                <div className="xl-field">
                  <span className="xl-field-label">What should it offer?</span>
                  <div className="xl-form-grid">
                    <label className="xl-check">
                      <input type="checkbox" checked={wifiVouchers} onChange={(e) => setWifiVouchers(e.target.checked)} />
                      <span className="xl-check-text">
                        <strong>Wi-Fi with vouchers</strong>
                        <span>Sell access codes and paid hotspot plans.</span>
                      </span>
                    </label>
                    <label className="xl-check">
                      <input type="checkbox" checked={pppoeLines} onChange={(e) => setPppoeLines(e.target.checked)} />
                      <span className="xl-check-text">
                        <strong>PPPoE lines</strong>
                        <span>Provide dedicated broadband accounts.</span>
                      </span>
                    </label>
                    <label className="xl-check">
                      <input type="checkbox" checked={brandedPortal} onChange={(e) => setBrandedPortal(e.target.checked)} />
                      <span className="xl-check-text">
                        <strong>XLINK customer login page</strong>
                        <span>Show your branded Wi-Fi login screen.</span>
                      </span>
                    </label>
                    <label className="xl-check">
                      <input
                        type="checkbox"
                        checked={routerState === "working" ? false : blockHotspotSharing}
                        disabled={routerState === "working"}
                        onChange={(e) => setBlockHotspotSharing(e.target.checked)}
                      />
                      <span className="xl-check-text">
                        <strong>Stop hotspot sharing</strong>
                        <span>
                          {routerState === "working"
                            ? "Available for blank routers only so existing rules are never changed."
                            : "Limit tethering and password sharing."}
                        </span>
                      </span>
                    </label>
                    <label className="xl-check xl-field--full">
                      <input type="checkbox" checked={supportAccess} onChange={(e) => setSupportAccess(e.target.checked)} />
                      <span className="xl-check-text">
                        <strong>Optional restricted XLINK support access</strong>
                        <span>Note: applies only if supported by your onboarding script; never opens the router API to the public internet.</span>
                      </span>
                    </label>
                  </div>
                </div>

                {/* Capacity */}
                <div className="xl-field">
                  <span className="xl-field-label">How busy will it get?</span>
                  <div className="xl-choice-grid--4">
                    {capacityOptions.map((opt) => (
                      <label
                        key={opt.value}
                        className={`xl-choice${capacity === opt.value ? " xl-choice--selected" : ""}`}
                      >
                        <input
                          type="radio"
                          name="capacity"
                          checked={capacity === opt.value}
                          onChange={() => setCapacity(opt.value)}
                        />
                        <div>
                          <strong>{opt.title}</strong>
                          <span>{opt.desc}</span>
                        </div>
                      </label>
                    ))}
                  </div>
                </div>

                {/* Network addresses */}
                <div className="xl-field">
                  <span className="xl-field-label">Network addresses</span>
                  <div className="xl-form-grid--3">
                    <div className="xl-field">
                      <label htmlFor="xl-login-ip">Login page address</label>
                      <input
                        id="xl-login-ip"
                        className="xl-input xl-mono"
                        value={loginPageAddress}
                        onChange={(e) => setLoginPageAddress(e.target.value)}
                        placeholder="192.168.90.1"
                      />
                      <span className="xl-help">Default gateway: 192.168.90.1</span>
                    </div>
                    <div className="xl-field">
                      <label htmlFor="xl-wan-port">Internet port</label>
                      <input
                        id="xl-wan-port"
                        className="xl-input xl-mono"
                        value={internetPort}
                        onChange={(e) => setInternetPort(e.target.value)}
                        placeholder="ether1"
                      />
                      <span className="xl-help">Port connected to Starlink or ISP modem.</span>
                    </div>
                    <label className="xl-check" style={{ alignSelf: "end" }}>
                      <input
                        type="checkbox"
                        checked={routerState === "working" ? false : officeNetwork}
                        disabled={routerState === "working"}
                        onChange={(e) => setOfficeNetwork(e.target.checked)}
                      />
                      <span className="xl-check-text">
                        <strong>Office network</strong>
                        <span>
                          {routerState === "working"
                            ? "Blank routers only."
                            : "Keep staff LAN separate."}
                        </span>
                      </span>
                    </label>
                  </div>
                  <div className="xl-form-grid" style={{ marginTop: 8 }}>
                    <div className="xl-field">
                      <label htmlFor="xl-hotspot-cidr">Hotspot subnet (check only)</label>
                      <input
                        id="xl-hotspot-cidr"
                        className="xl-input xl-mono"
                        value={hotspotCidr}
                        onChange={(e) => setHotspotCidr(e.target.value)}
                      />
                    </div>
                    <div className="xl-field">
                      <label htmlFor="xl-pppoe-cidr">PPPoE subnet (check only)</label>
                      <input
                        id="xl-pppoe-cidr"
                        className="xl-input xl-mono"
                        value={pppoeCidr}
                        onChange={(e) => setPppoeCidr(e.target.value)}
                      />
                    </div>
                  </div>
                  {networkConflicts.length > 0 && (
                    <div className="xl-notice xl-notice--error" role="alert" style={{ marginTop: 8 }}>
                      <div className="xl-notice-body">
                        <AlertTriangle size={16} aria-hidden="true" />
                        <div>
                          <strong>Address conflict detected</strong>
                          {networkConflicts.map((msg) => (
                            <div key={msg}>{msg}</div>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {/* Advanced details (collapsed) */}
                <details className="xl-details">
                  <summary>Advanced router details (optional)</summary>
                  <div className="xl-details-body">
                    <div className="xl-form-grid--3">
                      <div className="xl-field">
                        <label htmlFor="xl-vendor">Router brand</label>
                        <select
                          id="xl-vendor"
                          className="xl-select"
                          value={vendor}
                          onChange={(e) => setVendor(e.target.value === "ruijie" ? "ruijie" : "mikrotik")}
                        >
                          <option value="mikrotik">MikroTik (RouterOS 7.x)</option>
                          <option value="ruijie">Ruijie (manual profile)</option>
                        </select>
                      </div>
                      <div className="xl-field">
                        <label htmlFor="xl-model">Model</label>
                        <input id="xl-model" className="xl-input" value={deviceModel} onChange={(e) => setDeviceModel(e.target.value)} />
                      </div>
                      <div className="xl-field">
                        <label htmlFor="xl-fw">RouterOS version</label>
                        <input id="xl-fw" className="xl-input" value={firmwareVersion} onChange={(e) => setFirmwareVersion(e.target.value)} />
                      </div>
                    </div>
                    <div className="xl-form-grid">
                      <div className="xl-field">
                        <label htmlFor="xl-ssid">Wi-Fi name (SSID)</label>
                        <input id="xl-ssid" className="xl-input" value={ssid} onChange={(e) => setSsid(e.target.value)} />
                      </div>
                      <div className="xl-field">
                        <label htmlFor="xl-portal-prof">Portal profile</label>
                        <input id="xl-portal-prof" className="xl-input" value={portalProfile} onChange={(e) => setPortalProfile(e.target.value)} />
                      </div>
                    </div>
                    {packages.length > 0 && (
                      <div className="xl-field">
                        <span className="xl-field-label">Package to router profile mappings</span>
                        {packageMappings.map((m, idx) => (
                          <div key={idx} className="xl-toolbar">
                            <select
                              className="xl-select"
                              style={{ flex: 1 }}
                              value={m.packageId}
                              onChange={(e) =>
                                setPackageMappings((prev) => prev.map((x, i) => (i === idx ? { ...x, packageId: e.target.value } : x)))
                              }
                            >
                              <option value="">Select package</option>
                              {packages.map((p) => (
                                <option key={p.id} value={p.id}>{p.name}</option>
                              ))}
                            </select>
                            <input
                              className="xl-input"
                              style={{ flex: 1 }}
                              placeholder="RouterOS profile name"
                              value={m.profileName}
                              onChange={(e) =>
                                setPackageMappings((prev) => prev.map((x, i) => (i === idx ? { ...x, profileName: e.target.value } : x)))
                              }
                            />
                            <button
                              type="button"
                              className="xl-btn xl-btn--sm xl-btn--danger"
                              onClick={() => setPackageMappings((prev) => prev.filter((_, i) => i !== idx))}
                            >
                              Remove
                            </button>
                          </div>
                        ))}
                        <button
                          type="button"
                          className="xl-btn xl-btn--sm"
                          style={{ alignSelf: "flex-start" }}
                          onClick={() => setPackageMappings((prev) => [...prev, { packageId: "", profileName: "" }])}
                        >
                          Add mapping
                        </button>
                      </div>
                    )}
                  </div>
                </details>

                {(step1Error || networkConflicts.length > 0) && (
                  <div className="xl-notice xl-notice--error" role="alert">
                    <div className="xl-notice-body">
                      <AlertTriangle size={16} aria-hidden="true" style={{ flexShrink: 0 }} />
                      <span>{step1Error || networkConflicts[0]}</span>
                    </div>
                  </div>
                )}

                <div className="xl-form-actions">
                  <button type="submit" className="xl-btn xl-btn--primary" disabled={savingPlan || generating || networkConflicts.length > 0}>
                    {generating
                      ? "Generating WinBox command…"
                      : savingPlan
                        ? "Saving router profile…"
                        : "Save & get command"}
                  </button>
                  <button type="button" className="xl-btn" onClick={() => setWizardOpen(false)}>
                    Cancel
                  </button>
                </div>
              </form>
            ) : activeRouter ? (
              /* ---------- STEP 2 OF 2: ONE-COMMAND CONNECTION ---------- */
              <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
                <div className="xl-page-head">
                  <div>
                    <h2 style={{ fontSize: 18 }}>{activeRouter.displayName}</h2>
                    <p>{activeRouter.location || "No location set"}</p>
                  </div>
                  <div className="xl-page-actions">
                    <span className="xl-help">
                      {lastCheckedAt ? `Updated ${formatRelativeTime(lastCheckedAt)}` : "Checking automatically"} · every 5s
                    </span>
                  </div>
                </div>

                {/* Connected success banner (ONLY when backend verifies this individual router) */}
                {connectionStage === "connected" ? (
                  <div className="xl-panel" style={{ borderColor: "#bbf7d0", background: "#f0fdf4" }}>
                    <div className="xl-panel-head" style={{ borderBottomColor: "#bbf7d0" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        <CheckCircle2 size={22} color="#15803d" aria-hidden="true" />
                        <div>
                          <h3 style={{ margin: 0, fontSize: 17, color: "#14532d" }}>Your router is connected and ready!</h3>
                          <p style={{ margin: "2px 0 0", color: "#166534", fontSize: 13 }}>
                            {backendSummary?.message ?? "Customers can now buy packages and get online through this router."}
                          </p>
                        </div>
                      </div>
                      <Link className="xl-btn xl-btn--primary" to={`/admin/routers/${activeRouter.id}/hotspot`}>
                        Manage router
                      </Link>
                    </div>
                    <dl className="xl-kv-grid" style={{ paddingTop: 14 }}>
                      <div>
                        <dt>Router name</dt>
                        <dd>{activeRouter.displayName}</dd>
                      </div>
                      <div>
                        <dt>Location</dt>
                        <dd>{activeRouter.location || "—"}</dd>
                      </div>
                      <div>
                        <dt>Connection status</dt>
                        <dd><span className="xl-status xl-status--ok">Connected</span></dd>
                      </div>
                      <div>
                        <dt>Connected since</dt>
                        <dd>{connectedSinceLabel ? formatDateTime(connectedSinceLabel) : "Just now"}</dd>
                      </div>
                    </dl>
                  </div>
                ) : (
                  <>
                    {/* One-command box first so it appears immediately after Step 1 */}
                    {installScript ? (
                      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                        <div className="xl-field">
                          <label htmlFor="xl-install-cmd">Setup command — paste this into MikroTik WinBox → New Terminal</label>
                          <textarea
                            id="xl-install-cmd"
                            className="xl-code-box"
                            readOnly
                            spellCheck={false}
                            value={installScript.script}
                            onFocus={(e) => e.currentTarget.select()}
                          />
                        </div>
                        <div className="xl-form-actions">
                          <button type="button" className="xl-btn xl-btn--primary" onClick={() => void handleCopy()}>
                            {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
                            {copied ? "Command copied" : "Copy command"}
                          </button>
                          <span className="xl-help">
                            Safe to retry until {formatDateTime(installScript.expiresAt)}. No passwords shown.
                          </span>
                        </div>
                        <ol className="xl-steps-ol">
                          <li>Open <strong>MikroTik WinBox</strong> and connect to your router.</li>
                          <li>Click <strong>New Terminal</strong>, paste the command above, and press <strong>Enter</strong>.</li>
                          <li>Leave this screen open — XLINK detects your router automatically and shows when it is ready.</li>
                        </ol>
                      </div>
                    ) : (
                      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                        {scriptError && (
                          <div className="xl-notice xl-notice--error" role="alert">
                            <div className="xl-notice-body">
                              <AlertTriangle size={16} aria-hidden="true" style={{ flexShrink: 0 }} />
                              <span>{scriptError}</span>
                            </div>
                          </div>
                        )}
                        {activeRouter.vendor !== "mikrotik" ? (
                          <div className="xl-notice xl-notice--warn" role="status">
                            <div className="xl-notice-body">
                              <AlertTriangle size={16} aria-hidden="true" style={{ flexShrink: 0 }} />
                              <span>
                                Automatic WinBox setup commands are only available for MikroTik routers (RouterOS 7.x). Edit router details to switch this profile to MikroTik.
                              </span>
                            </div>
                            <button type="button" className="xl-btn xl-btn--sm" onClick={() => setWizardStep(1)}>
                              Edit router details
                            </button>
                          </div>
                        ) : !canManage ? (
                          <p className="xl-help" style={{ margin: 0 }}>
                            Ask an owner or administrator to generate the setup command for this router.
                          </p>
                        ) : (
                          <>
                            {!scriptError && gatewayReadiness.status !== "available" && (
                              <p className="xl-help" style={{ margin: 0 }}>
                                {gatewayReadiness.reason || "The connection gateway is currently unavailable."}
                              </p>
                            )}
                            {!scriptError && (enrollment?.status === "pending" || enrollment?.status === "registered") && (
                              <p className="xl-help" style={{ margin: 0 }}>
                                A setup command was created earlier. For security, it is only displayed once — click below to generate a fresh command to paste into WinBox.
                              </p>
                            )}
                            <div className="xl-form-actions">
                              <button
                                type="button"
                                className="xl-btn xl-btn--primary"
                                disabled={generating}
                                onClick={() => void handleGenerateCommand(Boolean(enrollment?.status === "pending" || enrollment?.status === "registered"))}
                              >
                                {generating
                                  ? "Creating command…"
                                  : enrollment?.status === "pending" || enrollment?.status === "registered"
                                    ? "Generate new command"
                                    : "Get setup command"}
                              </button>
                              <button type="button" className="xl-btn xl-btn--ghost" onClick={() => setWizardStep(1)}>
                                Back to router details
                              </button>
                            </div>
                          </>
                        )}
                      </div>
                    )}

                    {/* Plain-English automatic status banner */}
                    <div
                      className={`xl-notice ${
                        connectionStage === "needs_attention" ? "xl-notice--warn" : "xl-notice--info"
                      }`}
                      role="status"
                    >
                      <div className="xl-notice-body">
                        {connectionStage === "needs_attention" ? (
                          <AlertTriangle size={18} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
                        ) : (
                          <ShieldCheck size={18} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
                        )}
                        <div>
                          <strong>
                            {connectionStage === "needs_attention"
                              ? backendSummary?.headline ?? "Connection needs attention"
                              : generating && !installScript
                                ? "Preparing your setup command…"
                                : installScript && connectionStage === "ready"
                                  ? "Setup command ready — waiting for router"
                                  : !installScript && connectionStage === "ready"
                                    ? "Ready to connect"
                                    : `Connecting your router… ${backendSummary?.headline ? `(${backendSummary.headline})` : ""}`}
                          </strong>
                          <span style={{ display: "block", fontSize: 13, marginTop: 2 }}>
                            {installScript && connectionStage === "ready"
                              ? "Copy the command above, paste it into MikroTik WinBox → New Terminal, and press Enter."
                              : !installScript && connectionStage === "ready"
                                ? generating
                                  ? "Generating your one-time MikroTik WinBox command…"
                                  : "Generate your setup command above, then paste it into MikroTik WinBox → New Terminal."
                                : backendSummary?.message ??
                                  "Paste the command into MikroTik WinBox → New Terminal and press Enter. XLINK finishes the rest automatically."}
                          </span>
                        </div>
                      </div>
                      {canManage && connectionStage === "needs_attention" && backendSummary?.canRetry !== false && (
                        <button
                          type="button"
                          className="xl-btn xl-btn--sm xl-btn--primary"
                          disabled={generating}
                          onClick={() => void handleGenerateCommand(Boolean(enrollment?.status === "pending" || enrollment?.status === "registered"))}
                        >
                          <RefreshCw size={14} aria-hidden="true" />
                          {generating ? "Retrying…" : "Retry"}
                        </button>
                      )}
                    </div>

                    {/* 4-step plain-English progress indicator */}
                    <div className="xl-stage-list" aria-label="Router connection progress" style={{ gridTemplateColumns: "repeat(4, minmax(0, 1fr))" }}>
                      {[
                        { num: 1, title: "Setting up router" },
                        { num: 2, title: "Connecting securely" },
                        { num: 3, title: "Finishing setup" },
                        { num: 4, title: "Router connected" },
                      ].map((item) => {
                        const done = stepIndex > item.num;
                        const active = stepIndex === item.num && connectionStage !== "needs_attention";
                        return (
                          <div
                            key={item.num}
                            className={`xl-stage${done ? " xl-stage--ok" : active ? " xl-stage--active" : ""}`}
                          >
                            <span className="xl-stage-title">
                              {done && <CheckCircle2 size={15} color="#15803d" aria-hidden="true" />}
                              {item.title}
                            </span>
                            <span className="xl-stage-sub">
                              {done ? "Complete" : active ? "In progress…" : "Waiting"}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}

                {/* Advanced diagnostics (authorized admins only, collapsed by default) */}
                {canManage && (
                  <details className="xl-details">
                    <summary>Advanced diagnostics (admins only)</summary>
                    <div className="xl-details-body" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                      <div className="xl-conn-strip" aria-label="Technical connection checks">
                        <div className="xl-conn-step">
                          <span>Gateway</span>
                          <strong className={`xl-status--${statusTone(gatewayReadiness.status)}`}>
                            {plainStatusLabel(gatewayReadiness.status)}
                          </strong>
                        </div>
                        <div className="xl-conn-step">
                          <span>Tunnel setup</span>
                          <strong className={`xl-status--${statusTone(gatewayReg?.provisioningStatus ?? "not_requested")}`}>
                            {plainStatusLabel(gatewayReg?.provisioningStatus ?? "not_requested")}
                          </strong>
                        </div>
                        <div className="xl-conn-step">
                          <span>Tunnel link</span>
                          <strong className={`xl-status--${statusTone(gatewayReg?.status ?? "unknown")}`}>
                            {gatewayReg?.status === "connected" ? "Connected" : plainStatusLabel(gatewayReg?.status ?? "unknown")}
                          </strong>
                        </div>
                        <div className="xl-conn-step">
                          <span>Router control</span>
                          <strong className={`xl-status--${isVerifiedConnected ? "ok" : activeNet?.status === "offline" ? "bad" : "warn"}`}>
                            {isVerifiedConnected ? "Connected" : activeNet?.status === "offline" ? "Offline" : "Not connected"}
                          </strong>
                        </div>
                      </div>

                      <div className="xl-choice-grid">
                        <label className={`xl-choice${onboardingMode === "fresh-xlink" ? " xl-choice--selected" : ""}`}>
                          <input
                            type="radio"
                            name="step2Mode"
                            checked={onboardingMode === "fresh-xlink"}
                            onChange={() => setOnboardingMode("fresh-xlink")}
                          />
                          <div>
                            <strong>Blank router setup (fresh-xlink)</strong>
                            <span>Configures hotspot, secure tunnel, and restricted API access.</span>
                          </div>
                        </label>
                        <label className={`xl-choice${onboardingMode === "preserve-existing" ? " xl-choice--selected" : ""}`}>
                          <input
                            type="radio"
                            name="step2Mode"
                            checked={onboardingMode === "preserve-existing"}
                            onChange={() => setOnboardingMode("preserve-existing")}
                          />
                          <div>
                            <strong>Already working router (preserve-existing)</strong>
                            <span>Keeps existing network rules and adds only the secure tunnel.</span>
                          </div>
                        </label>
                      </div>

                      <div className="xl-form-actions">
                        <button
                          type="button"
                          className="xl-btn xl-btn--sm"
                          disabled={generating || gatewayReadiness.status !== "available" || activeRouter.vendor !== "mikrotik"}
                          onClick={() => void handleGenerateCommand(true)}
                        >
                          {generating ? "Creating…" : "Regenerate command"}
                        </button>
                        <button
                          type="button"
                          className="xl-btn xl-btn--sm"
                          disabled={checking}
                          onClick={() => void checkRouterNow(activeRouter.id)}
                        >
                          <RefreshCw size={13} aria-hidden="true" />
                          {checking ? "Checking…" : "Check connection"}
                        </button>
                        {enrollment?.status === "pending" && (
                          <button type="button" className="xl-btn xl-btn--sm" disabled={gatewayBusy} onClick={() => void handleRevokeEnrollment()}>
                            Cancel pending command
                          </button>
                        )}
                      </div>

                      {onboardingStatus?.apiCredentialHandoff?.available && !claimedCreds && (
                        <div className="xl-notice xl-notice--info">
                          <div className="xl-notice-body">
                            <span>One-time router API credentials are available for server-side setup.</span>
                          </div>
                          <button type="button" className="xl-btn xl-btn--sm" disabled={claimingCreds} onClick={() => void handleClaimCredentials()}>
                            {claimingCreds ? "Retrieving…" : "Reveal once"}
                          </button>
                        </div>
                      )}

                      {claimedCreds && (
                        <div className="xl-panel" style={{ background: "var(--xl-rail)" }}>
                          <div className="xl-panel-head">
                            <div>
                              <h3>One-time API credentials</h3>
                              <p>Store in {claimedCreds.credentialsFilePath} (mode {claimedCreds.requiredMode}) on the gateway server. Shown once.</p>
                            </div>
                            <button type="button" className="xl-btn xl-btn--sm" onClick={() => setClaimedCreds(null)}>
                              Clear
                            </button>
                          </div>
                          <textarea
                            className="xl-code-box"
                            readOnly
                            spellCheck={false}
                            value={JSON.stringify({
                              routers: {
                                [claimedCreds.routerId]: {
                                  username: claimedCreds.username,
                                  password: claimedCreds.password,
                                  port: claimedCreds.port,
                                },
                              },
                            }, null, 2)}
                          />
                        </div>
                      )}

                      {onboardingStatus?.stages?.routerBootstrap?.tlsActivation && (
                        <div className="xl-field">
                          <span className="xl-field-label">TLS certificate activation ({onboardingStatus.stages.routerBootstrap.tlsActivation.sanExtension})</span>
                          <textarea
                            className="xl-code-box"
                            readOnly
                            spellCheck={false}
                            value={onboardingStatus.stages.routerBootstrap.tlsActivation.routerOsCommands.join("\n")}
                          />
                        </div>
                      )}

                      {gatewayReg && (
                        <>
                          <dl className="xl-kv-grid">
                            <div><dt>Tunnel address</dt><dd className="xl-mono">{gatewayReg.tunnelAddress}</dd></div>
                            <div><dt>Last handshake</dt><dd>{gatewayReg.lastHandshakeAt ? formatDateTime(gatewayReg.lastHandshakeAt) : "None yet"}</dd></div>
                            <div><dt>Gateway ID</dt><dd className="xl-mono">{gatewayReg.gatewayId}</dd></div>
                            <div><dt>Status</dt><dd>{plainStatusLabel(gatewayReg.provisioningStatus)}</dd></div>
                          </dl>
                          <div className="xl-form-actions">
                            {gatewayReg.active && !["queued", "provisioning", "provisioned", "revocation_pending"].includes(gatewayReg.provisioningStatus) && (
                              <button type="button" className="xl-btn xl-btn--sm" disabled={gatewayBusy} onClick={() => void handleProvisionPeer()}>
                                Retry secure setup
                              </button>
                            )}
                            {(gatewayReg.active || gatewayReg.provisioningStatus === "revocation_failed") && gatewayReg.provisioningStatus !== "revocation_pending" && (
                              <button type="button" className="xl-btn xl-btn--sm xl-btn--danger" disabled={gatewayBusy} onClick={() => void handleRevokePeer()}>
                                Disconnect router
                              </button>
                            )}
                          </div>
                        </>
                      )}

                      {onboardingStatus?.missingPrerequisites && onboardingStatus.missingPrerequisites.length > 0 && (
                        <div className="xl-field">
                          <span className="xl-field-label">Pending background checks</span>
                          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, color: "var(--xl-muted)" }}>
                            {onboardingStatus.missingPrerequisites.map((item) => (
                              <li key={item}>{item}</li>
                            ))}
                          </ul>
                        </div>
                      )}

                      <Link to="/admin/gateway-operations" className="xl-panel-link" style={{ alignSelf: "flex-start" }}>
                        Open advanced connection queue
                      </Link>
                    </div>
                  </details>
                )}

                <div className="xl-form-actions" style={{ borderTop: "1px solid var(--xl-line)", paddingTop: 14 }}>
                  <button type="button" className="xl-btn" onClick={() => setWizardOpen(false)}>
                    Done — view My routers
                  </button>
                  <button type="button" className="xl-btn xl-btn--ghost" onClick={() => setWizardStep(1)}>
                    Edit router details
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </section>
      )}

      {/* My routers inventory */}
      <section className="xl-panel xl-panel--flush">
        <div className="xl-panel-head">
          <div>
            <h2>My routers</h2>
            <p>{routers.length} saved {routers.length === 1 ? "router" : "routers"}</p>
          </div>
        </div>
        {loading ? (
          <div style={{ padding: 20 }} role="status">
            <div className="xl-skeleton" style={{ width: "100%", height: 40 }} />
          </div>
        ) : routers.length === 0 ? (
          <div className="xl-empty">
            <RouterIcon size={24} aria-hidden="true" />
            <strong>No routers added yet</strong>
            <p>Click Add router, pick your location and services, and paste one command in WinBox.</p>
            {canManage && (
              <button type="button" className="xl-btn xl-btn--primary xl-btn--sm" onClick={openNewWizard}>
                Add first router
              </button>
            )}
          </div>
        ) : (
          <div className="xl-table-wrap">
            <table className="xl-table">
              <thead>
                <tr>
                  <th>Router</th>
                  <th>Location</th>
                  <th>Status</th>
                  <th>Connected since</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {routers.map((router) => {
                  const reg = gatewayRegistrations[router.id];
                  const rowStatus = routerRowStatus(router);
                  const isConnected = rowStatus.label === "Connected";
                  return (
                    <tr key={router.id}>
                      <td>
                        <strong>{router.displayName}</strong>
                        <span className="xl-cell-sub">{router.deviceModel || "MikroTik router"}</span>
                      </td>
                      <td>{router.location || "—"}</td>
                      <td>
                        <span className={`xl-status xl-status--${rowStatus.tone}`}>
                          {rowStatus.label}
                        </span>
                      </td>
                      <td>
                        {isConnected && (reg?.connectedAt || router.routerAuthenticatedAt)
                          ? formatDateTime(reg?.connectedAt ?? router.routerAuthenticatedAt)
                          : "—"}
                      </td>
                      <td>
                        <div className="xl-row-actions">
                          {canManage && router.enabled && (
                            <button
                              type="button"
                              className={`xl-btn xl-btn--sm${isConnected ? "" : " xl-btn--primary"}`}
                              onClick={() => openEditWizard(router, true)}
                            >
                              {isConnected ? "Status" : "Connect"}
                            </button>
                          )}
                          <Link to={`/admin/routers/${router.id}/hotspot`} className="xl-btn xl-btn--sm">
                            Manage <ChevronRight size={13} />
                          </Link>
                          {canManage && (
                            <button type="button" className="xl-btn xl-btn--sm xl-btn--ghost" onClick={() => openEditWizard(router, false)}>
                              Edit
                            </button>
                          )}
                          {canManage && router.enabled && (
                            <button type="button" className="xl-btn xl-btn--sm xl-btn--danger" onClick={() => void handleDisableRouter(router)} aria-label={`Disable ${router.displayName}`}>
                              <Trash2 size={13} />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
