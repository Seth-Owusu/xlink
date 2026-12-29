import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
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
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardStep, setWizardStep] = useState<1 | 2>(1);
  const [editingRouter, setEditingRouter] = useState<AdminRouter | null>(null);
  const [savingPlan, setSavingPlan] = useState(false);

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
    setClaimedCreds(null);
    setEnrollment(null);
    setGatewayReg(null);
    setOnboardingStatus(null);
    setLastCheckedAt(null);
    setError(null);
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
    setLoginPageAddress(router.setupProfile?.loginPageAddress || "192.168.90.1");
    setOfficeNetwork(router.setupProfile?.officeNetwork ?? false);
    setInternetPort(router.setupProfile?.internetPort || "ether1");
    setVendor(router.vendor === "ruijie" ? "ruijie" : "mikrotik");
    setDeviceModel(router.deviceModel || "RB760iGS");
    setFirmwareVersion(router.firmwareVersion || "7.25.2");
    setSsid(router.hotspotSettings?.ssid || router.displayName);
    setPortalProfile(router.hotspotSettings?.portalProfile || "default");
    setPackageMappings(router.hotspotSettings?.packageMappings?.map((m) => ({ ...m })) ?? []);
    setOnboardingMode(router.setupProfile?.routerState === "working" ? "preserve-existing" : "fresh-xlink");
    setInstallScript(null);
    setClaimedCreds(null);
    setError(null);
    setNotice(null);
    setWizardStep(goToConnect ? 2 : 1);
    setWizardOpen(true);
    if (goToConnect) {
      void checkRouterNow(router.id);
    }
  }

  async function handleSaveStep1(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cleanLocation = locationName.trim();
    if (!cleanLocation) {
      setError("Enter a location name for this router.");
      return;
    }
    if (networkConflicts.length > 0) {
      setError(networkConflicts[0]);
      return;
    }
    const cleanName = (displayName.trim() || cleanLocation).slice(0, 100);
    const payload: AdminRouterInput = {
      displayName: cleanName,
      location: cleanLocation,
      vendor,
      status: editingRouter?.status ?? "active",
      managementMode: "private-network",
      managementAddress: editingRouter?.managementAddress || loginPageAddress.trim(),
      deviceModel: deviceModel.trim() || "RB760iGS",
      firmwareVersion: firmwareVersion.trim() || "7.25.2",
      hotspotSettings: {
        ssid: ssid.trim() || cleanName,
        portalProfile: portalProfile.trim() || "default",
        packageMappings: packageMappings.filter((m) => m.packageId && m.profileName.trim()),
      },
      setupProfile: {
        routerState,
        wifiVouchers,
        pppoeLines,
        brandedPortal,
        blockHotspotSharing,
        capacity,
        loginPageAddress: loginPageAddress.trim(),
        officeNetwork,
        internetPort: internetPort.trim() || "ether1",
      },
      enabled: editingRouter?.enabled ?? true,
    };

    setSavingPlan(true);
    setError(null);
    setNotice(null);
    try {
      const saved = editingRouter
        ? (await updateAdminRouter(editingRouter.id, payload)).router
        : await createAdminRouter(payload);
      setActiveRouter(saved);
      setEditingRouter(saved);
      setOnboardingMode(routerState === "working" ? "preserve-existing" : "fresh-xlink");
      setNotice(editingRouter ? "Router plan saved." : "Router profile created. Ready to connect.");
      await loadAll();
      setWizardStep(2);
      await checkRouterNow(saved.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to save router profile.");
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
    setCopied(false);
    try {
      const result = await createAdminRouterInstallationScript(activeRouter.id, { mode: onboardingMode });
      setInstallScript(result);
      setNotice("Installation command ready. Paste it in WinBox Terminal before it expires.");
      await checkRouterNow(activeRouter.id, true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to generate the installation command.");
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

  // Derive honest 3-stage wizard indicators for activeRouter
  const stage1Ready = Boolean(installScript) || enrollment?.status === "pending" || enrollment?.status === "registered";
  const stage2Received =
    enrollment?.status === "registered" ||
    Boolean(onboardingStatus?.stages?.routerBootstrap?.reported);
  const activeNet = activeRouter ? networkMap[activeRouter.id] : undefined;
  const stage3Connected = activeNet?.manageable === true && activeNet?.status === "online";

  return (
    <>
      <div className="xl-page-head">
        <div>
          <h1>Routers</h1>
          <p>Add a MikroTik router in two steps and check each layer of its remote connection honestly.</p>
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

      {/* Gateway readiness summary */}
      <div className={`xl-notice ${gatewayReadiness.status === "available" ? "xl-notice--ok" : "xl-notice--warn"}`} role="status">
        <div className="xl-notice-body">
          <ShieldCheck size={17} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
          <div>
            <strong>
              Gateway {gatewayReadiness.status === "available" ? "online" : "not reachable"}
            </strong>
            <span style={{ display: "block", fontSize: 12 }}>
              {gatewayReadiness.status === "available"
                ? `Interface ${gatewayReadiness.interfaceName ?? "wg0"} · ${gatewayReadiness.peerCount ?? 0} peers · Last seen ${formatRelativeTime(gatewayReadiness.lastAgentHeartbeatAt)}`
                : gatewayReadiness.reason}
            </span>
          </div>
        </div>
        {canManage && (
          <Link to="/admin/gateway-operations" className="xl-btn xl-btn--sm">
            Connection queue
          </Link>
        )}
      </div>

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
        <section className="xl-panel xl-panel--flush" aria-label="Router setup wizard">
          <div className="xl-stepper">
            <button
              type="button"
              className={`xl-step${wizardStep === 1 ? " xl-step--active" : ""}${activeRouter ? " xl-step--done" : ""}`}
              onClick={() => setWizardStep(1)}
            >
              <span className="xl-step-num">{activeRouter && wizardStep === 2 ? <Check size={14} /> : "1"}</span>
              <span>
                <strong style={{ display: "block", fontSize: 13 }}>Step 1 of 2 · Plan your router</strong>
                <span style={{ fontSize: 12, color: "var(--xl-muted)" }}>Location, services, size, and addresses</span>
              </span>
            </button>
            <button
              type="button"
              className={`xl-step${wizardStep === 2 ? " xl-step--active" : ""}`}
              onClick={() => activeRouter && setWizardStep(2)}
              disabled={!activeRouter}
            >
              <span className="xl-step-num">2</span>
              <span>
                <strong style={{ display: "block", fontSize: 13 }}>Step 2 of 2 · Connect your router</strong>
                <span style={{ fontSize: 12, color: "var(--xl-muted)" }}>Copy command and verify connection</span>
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
                        onChange={() => setRouterState("working")}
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
                      <input type="checkbox" checked={blockHotspotSharing} onChange={(e) => setBlockHotspotSharing(e.target.checked)} />
                      <span className="xl-check-text">
                        <strong>Stop hotspot sharing</strong>
                        <span>Limit tethering and password sharing.</span>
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
                      <input type="checkbox" checked={officeNetwork} onChange={(e) => setOfficeNetwork(e.target.checked)} />
                      <span className="xl-check-text">
                        <strong>Office network</strong>
                        <span>Keep staff LAN separate.</span>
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

                <div className="xl-form-actions">
                  <button type="submit" className="xl-btn xl-btn--primary" disabled={savingPlan || networkConflicts.length > 0}>
                    {savingPlan ? "Saving…" : "Save and continue to Step 2"}
                  </button>
                  <button type="button" className="xl-btn" onClick={() => setWizardOpen(false)}>
                    Cancel
                  </button>
                </div>
              </form>
            ) : activeRouter ? (
              /* ---------- STEP 2 OF 2: CONNECT YOUR ROUTER ---------- */
              <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
                <div className="xl-page-head">
                  <div>
                    <h2 style={{ fontSize: 18 }}>{activeRouter.displayName}</h2>
                    <p>
                      {activeRouter.location || "No location"} · {activeRouter.deviceModel || "MikroTik"} · RouterOS {activeRouter.firmwareVersion || "7.x"}
                    </p>
                  </div>
                  <div className="xl-page-actions">
                    <span className="xl-help">
                      {lastCheckedAt ? `Last checked ${formatRelativeTime(lastCheckedAt)}` : "Not checked yet"} · auto-checks every 5s
                    </span>
                    <button
                      type="button"
                      className="xl-btn xl-btn--sm"
                      disabled={checking}
                      onClick={() => void checkRouterNow(activeRouter.id)}
                    >
                      <RefreshCw size={14} aria-hidden="true" />
                      {checking ? "Checking…" : "Check now"}
                    </button>
                  </div>
                </div>

                {/* Simple 3-stage progress */}
                <div className="xl-stage-list" aria-label="Connection progress">
                  <div className={`xl-stage${stage1Ready ? " xl-stage--ok" : " xl-stage--active"}`}>
                    <span className="xl-stage-title">
                      {stage1Ready && <CheckCircle2 size={15} color="#15803d" aria-hidden="true" />}
                      1. Command ready
                    </span>
                    <span className="xl-stage-sub">
                      {stage1Ready
                        ? enrollment?.expiresAt
                          ? `Valid until ${formatDateTime(enrollment.expiresAt)}`
                          : "Ready to paste in WinBox"
                        : "Generate your one-time command below"}
                    </span>
                  </div>
                  <div className={`xl-stage${stage2Received ? " xl-stage--ok" : stage1Ready ? " xl-stage--active" : ""}`}>
                    <span className="xl-stage-title">
                      {stage2Received && <CheckCircle2 size={15} color="#15803d" aria-hidden="true" />}
                      2. Router received it
                    </span>
                    <span className="xl-stage-sub">
                      {stage2Received
                        ? "Router enrolled with the gateway"
                        : "Waiting for WinBox Terminal paste"}
                    </span>
                  </div>
                  <div className={`xl-stage${stage3Connected ? " xl-stage--ok" : stage2Received ? " xl-stage--active" : ""}`}>
                    <span className="xl-stage-title">
                      {stage3Connected && <CheckCircle2 size={15} color="#15803d" aria-hidden="true" />}
                      3. Connected
                    </span>
                    <span className="xl-stage-sub">
                      {stage3Connected
                        ? "Management API verified"
                        : "Waiting for tunnel and API check"}
                    </span>
                  </div>
                </div>

                {/* Explicit 5-state remote connection strip */}
                <div className="xl-conn-strip" aria-label="Detailed remote connection states">
                  <div className="xl-conn-step">
                    <span>1. Gateway</span>
                    <strong className={`xl-status--${statusTone(gatewayReadiness.status)}`}>
                      {plainStatusLabel(gatewayReadiness.status)}
                    </strong>
                  </div>
                  <div className="xl-conn-step">
                    <span>2. Router enrolled</span>
                    <strong className={`xl-status--${statusTone(enrollment?.status ?? activeRouter.registrationStatus)}`}>
                      {plainStatusLabel(enrollment?.status ?? activeRouter.registrationStatus)}
                    </strong>
                  </div>
                  <div className="xl-conn-step">
                    <span>3. Peer provisioned</span>
                    <strong className={`xl-status--${statusTone(gatewayReg?.provisioningStatus ?? "not_requested")}`}>
                      {plainStatusLabel(gatewayReg?.provisioningStatus ?? "not_requested")}
                    </strong>
                  </div>
                  <div className="xl-conn-step">
                    <span>4. Tunnel connected</span>
                    <strong className={`xl-status--${statusTone(gatewayReg?.status ?? "unknown")}`}>
                      {gatewayReg?.status === "connected" ? "Connected" : plainStatusLabel(gatewayReg?.status ?? "unknown")}
                    </strong>
                  </div>
                  <div className="xl-conn-step">
                    <span>5. Management API</span>
                    <strong className={`xl-status--${stage3Connected ? "ok" : activeNet?.status === "offline" ? "bad" : "warn"}`}>
                      {stage3Connected ? "Verified" : activeNet?.status === "offline" ? "Offline" : "Not verified"}
                    </strong>
                  </div>
                </div>

                {/* Mode selector + Generate button */}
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
                      <span>Sets up secure tunnel, restricted API user, HTTPS port 8443, and firewall rule.</span>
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
                      <strong>Keep existing setup (preserve-existing)</strong>
                      <span>Adds only the XLINK WireGuard tunnel without changing firewall or user settings.</span>
                    </div>
                  </label>
                </div>

                {canManage && (
                  <div className="xl-form-actions">
                    <button
                      type="button"
                      className="xl-btn xl-btn--primary"
                      disabled={generating || gatewayReadiness.status !== "available" || activeRouter.vendor !== "mikrotik"}
                      onClick={() => void handleGenerateCommand(Boolean(installScript) || enrollment?.status === "pending" || enrollment?.status === "registered")}
                    >
                      {generating
                        ? "Creating command…"
                        : installScript || enrollment?.status === "pending" || enrollment?.status === "registered"
                          ? "Regenerate command"
                          : "Generate installation command"}
                    </button>
                    {enrollment?.status === "pending" && (
                      <button type="button" className="xl-btn" disabled={gatewayBusy} onClick={() => void handleRevokeEnrollment()}>
                        Cancel pending command
                      </button>
                    )}
                    <button type="button" className="xl-btn xl-btn--ghost" onClick={() => setWizardStep(1)}>
                      Back to Step 1
                    </button>
                  </div>
                )}

                {installScript && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                    <div className="xl-field">
                      <label htmlFor="xl-install-cmd">Installation command (paste into WinBox Terminal)</label>
                      <textarea
                        id="xl-install-cmd"
                        className="xl-code-box"
                        readOnly
                        spellCheck={false}
                        value={installScript.script}
                      />
                    </div>
                    <div className="xl-form-actions">
                      <button type="button" className="xl-btn xl-btn--primary" onClick={() => void handleCopy()}>
                        {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
                        {copied ? "Copied" : "Copy command"}
                      </button>
                      <span className="xl-help">Expires {formatDateTime(installScript.expiresAt)}</span>
                    </div>
                    <ol className="xl-steps-ol">
                      <li>Open <strong>WinBox</strong> and connect to your router over a local network cable.</li>
                      <li>Confirm the router has internet access and the system clock is correct.</li>
                      <li>Open <strong>New Terminal</strong>, paste the command above, and press <strong>Enter</strong>.</li>
                      <li>Wait here — XLINK checks connection progress automatically every 5 seconds.</li>
                    </ol>
                    <p className="xl-help">
                      What this does: creates a private tunnel key on the router, registers its public key with XLINK over verified HTTPS, and never exposes your router management port to the public internet.
                    </p>
                  </div>
                )}

                {/* One-time API credentials + TLS follow-up */}
                {onboardingStatus?.apiCredentialHandoff?.available && !claimedCreds && canManage && (
                  <div className="xl-notice xl-notice--info">
                    <div className="xl-notice-body">
                      <span>One-time router API credentials are ready to save to the VPS proxy credential store.</span>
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
                        <p>Save into {claimedCreds.credentialsFilePath} (mode {claimedCreds.requiredMode}) on the VPS. Shown only once.</p>
                      </div>
                      <button type="button" className="xl-btn xl-btn--sm" onClick={() => setClaimedCreds(null)}>
                        Clear from screen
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
                  <details className="xl-details">
                    <summary>TLS certificate activation steps ({onboardingStatus.stages.routerBootstrap.tlsActivation.sanExtension})</summary>
                    <div className="xl-details-body">
                      <p className="xl-help">Run these commands on RouterOS after importing your internal CA leaf certificate:</p>
                      <textarea
                        className="xl-code-box"
                        readOnly
                        spellCheck={false}
                        value={onboardingStatus.stages.routerBootstrap.tlsActivation.routerOsCommands.join("\n")}
                      />
                    </div>
                  </details>
                )}

                {/* Peer controls (only when registration exists) */}
                {gatewayReg && canManage && (
                  <details className="xl-details">
                    <summary>Advanced gateway controls</summary>
                    <div className="xl-details-body">
                      <dl className="xl-kv-grid">
                        <div><dt>Tunnel address</dt><dd className="xl-mono">{gatewayReg.tunnelAddress}</dd></div>
                        <div><dt>Last handshake</dt><dd>{gatewayReg.lastHandshakeAt ? formatDateTime(gatewayReg.lastHandshakeAt) : "None yet"}</dd></div>
                        <div><dt>Gateway ID</dt><dd className="xl-mono">{gatewayReg.gatewayId}</dd></div>
                        <div><dt>Provisioning</dt><dd>{plainStatusLabel(gatewayReg.provisioningStatus)}</dd></div>
                      </dl>
                      <div className="xl-form-actions">
                        {gatewayReg.active && !["queued", "provisioning", "provisioned", "revocation_pending"].includes(gatewayReg.provisioningStatus) && (
                          <button type="button" className="xl-btn xl-btn--sm" disabled={gatewayBusy} onClick={() => void handleProvisionPeer()}>
                            Retry peer setup
                          </button>
                        )}
                        {(gatewayReg.active || gatewayReg.provisioningStatus === "revocation_failed") && gatewayReg.provisioningStatus !== "revocation_pending" && (
                          <button type="button" className="xl-btn xl-btn--sm xl-btn--danger" disabled={gatewayBusy} onClick={() => void handleRevokePeer()}>
                            Revoke registration
                          </button>
                        )}
                      </div>
                    </div>
                  </details>
                )}

                <div className="xl-form-actions" style={{ borderTop: "1px solid var(--xl-line)", paddingTop: 14 }}>
                  <button type="button" className="xl-btn" onClick={() => setWizardOpen(false)}>
                    Done — view My routers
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
            <p>{routers.length} saved {routers.length === 1 ? "profile" : "profiles"}</p>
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
            <p>Start the two-step wizard to plan and connect your first MikroTik router.</p>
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
                  <th>Enrolled</th>
                  <th>Tunnel</th>
                  <th>Management API</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {routers.map((router) => {
                  const reg = gatewayRegistrations[router.id];
                  const net = networkMap[router.id];
                  const apiVerified = net?.manageable === true && net?.status === "online";
                  return (
                    <tr key={router.id}>
                      <td>
                        <strong>{router.displayName}</strong>
                        <span className="xl-cell-sub">
                          {router.location || "No location"} · {router.deviceModel || "Model not set"}
                          {!router.enabled ? " · Disabled" : ""}
                        </span>
                      </td>
                      <td>
                        <span className={`xl-status xl-status--${statusTone(router.registrationStatus)}`}>
                          {plainStatusLabel(router.registrationStatus)}
                        </span>
                      </td>
                      <td>
                        <span className={`xl-status xl-status--${statusTone(reg?.status ?? "unknown")}`}>
                          {reg?.status === "connected" ? "Connected" : reg?.tunnelAddress ? plainStatusLabel(reg.status) : "Not set up"}
                        </span>
                        {reg?.tunnelAddress && <span className="xl-cell-sub xl-mono">{reg.tunnelAddress}</span>}
                      </td>
                      <td>
                        <span className={`xl-status xl-status--${apiVerified ? "ok" : net?.status === "offline" ? "bad" : "warn"}`}>
                          {apiVerified ? "Verified" : net?.status === "offline" ? "Offline" : "Not verified"}
                        </span>
                      </td>
                      <td>
                        <div className="xl-row-actions">
                          {canManage && router.enabled && (
                            <button type="button" className="xl-btn xl-btn--sm xl-btn--primary" onClick={() => openEditWizard(router, true)}>
                              Connect
                            </button>
                          )}
                          {canManage && (
                            <button type="button" className="xl-btn xl-btn--sm" onClick={() => openEditWizard(router, false)}>
                              Edit
                            </button>
                          )}
                          <Link to={`/admin/routers/${router.id}/hotspot`} className="xl-btn xl-btn--sm xl-btn--ghost">
                            Details <ChevronRight size={13} />
                          </Link>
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
