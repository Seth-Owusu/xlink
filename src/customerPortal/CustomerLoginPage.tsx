import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { FranceFlag, UkFlag } from "../components/LanguageFlags";
import { ArrowLeft, Eye, EyeOff, KeyRound, QrCode, Smartphone, Wifi } from "lucide-react";
import {
  getCustomerMe,
  loginCustomerPassword,
  loginCustomerQr,
  requestCustomerOtp,
  requestCustomerRecovery,
  verifyCustomerOtp,
  verifyCustomerRecovery,
  type PortalLanguage,
} from "../customerApi";
import { extractQrTokenFromScan } from "../voucherApi";
import { QrScanner } from "../voucher/QrScanner";
import { getCustomerTranslations } from "./translations";
import { readStoredPortalLanguage, writeStoredPortalLanguage } from "./utils";

export function CustomerLoginPage() {
  const navigate = useNavigate();
  const [lang, setLang] = useState<PortalLanguage>(() => readStoredPortalLanguage());
  const t = getCustomerTranslations(lang);

  const [mode, setMode] = useState<"password" | "phone" | "qr" | "reset">("password");
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [rememberMe, setRememberMe] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  const [phone, setPhone] = useState("");
  const [otpCode, setOtpCode] = useState("");
  const [otpSent, setOtpSent] = useState(false);
  const [recoveryComplete, setRecoveryComplete] = useState(false);
  const [cooldown, setCooldown] = useState(0);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const handleQrTokenLogin = useCallback(async (rawScan: string) => {
    const token = extractQrTokenFromScan(rawScan);
    if (!token) {
      setError(t.errorGeneric);
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(t.qrValidating);
    try {
      await loginCustomerQr(token);
      navigate("/portal", { replace: true });
    } catch (cause) {
      setNotice(null);
      setError(cause instanceof Error ? cause.message : t.errorGeneric);
    } finally {
      setBusy(false);
    }
  }, [navigate, t.errorGeneric, t.qrValidating]);

  useEffect(() => {
    let active = true;
    const params = new URLSearchParams(window.location.search);
    const qrParam = params.get("qr");
    if (qrParam) {
      params.delete("qr");
      const cleanUrl = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ""}${window.location.hash}`;
      window.history.replaceState({}, document.title, cleanUrl);
      setMode("qr");
      void handleQrTokenLogin(qrParam);
      return () => {
        active = false;
      };
    }
    getCustomerMe()
      .then(() => {
        if (active) navigate("/portal", { replace: true });
      })
      .catch(() => {
        // Not signed in yet
      });
    return () => {
      active = false;
    };
  }, [handleQrTokenLogin, navigate]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setInterval(() => {
      setCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldown]);

  function handleLanguageChange(next: PortalLanguage) {
    setLang(next);
    writeStoredPortalLanguage(next);
  }

  function switchMode(next: "password" | "phone" | "qr" | "reset") {
    setMode(next);
    setError(null);
    setNotice(null);
    setOtpSent(false);
    setRecoveryComplete(false);
    setOtpCode("");
  }

  async function handlePasswordLogin(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await loginCustomerPassword(identifier.trim(), password, rememberMe);
      navigate("/portal", { replace: true });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t.errorGeneric);
    } finally {
      setBusy(false);
    }
  }

  async function handleRequestOtp(purpose: "login" | "password_reset") {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = purpose === "password_reset"
        ? await requestCustomerRecovery(phone.trim(), lang)
        : await requestCustomerOtp(phone.trim(), "login", lang);
      setOtpSent(true);
      setRecoveryComplete(false);
      setCooldown(result.cooldownSeconds || 60);
      setNotice(result.message);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t.errorGeneric);
    } finally {
      setBusy(false);
    }
  }

  async function handleVerifyOtpLogin(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await verifyCustomerOtp(phone.trim(), otpCode.trim());
      navigate("/portal", { replace: true });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t.errorGeneric);
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmReset(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await verifyCustomerRecovery(phone.trim(), otpCode.trim(), lang);
      setOtpSent(false);
      setOtpCode("");
      setRecoveryComplete(true);
      setNotice(result.message);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t.errorGeneric);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="cp-auth-shell">
      <header className="cp-auth-topbar">
        <Link to="/" className="cp-brand">
          <Wifi size={18} strokeWidth={2} aria-hidden="true" />
          <span>{t.brand}</span>
        </Link>
        <div className="cp-lang-switch" role="group" aria-label={t.language}>
          <button
            type="button"
            className={lang === "en" ? "cp-lang-btn is-active" : "cp-lang-btn"}
            aria-pressed={lang === "en"}
            onClick={() => handleLanguageChange("en")}
            lang="en"
          >
            <UkFlag />
            <span>EN</span>
          </button>
          <button
            type="button"
            className={lang === "fr" ? "cp-lang-btn is-active" : "cp-lang-btn"}
            aria-pressed={lang === "fr"}
            onClick={() => handleLanguageChange("fr")}
            lang="fr"
          >
            <FranceFlag />
            <span>FR</span>
          </button>
        </div>
      </header>

      <main className="cp-auth-main">
        <div className="cp-auth-card">
          <div className="cp-auth-head">
            <h1>{mode === "reset" ? t.resetHeading : t.loginHeading}</h1>
            <p>{mode === "reset" ? t.resetSubheading : t.loginSubheading}</p>
          </div>

          {mode !== "reset" && (
            <div className="cp-auth-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={mode === "password"}
                className={mode === "password" ? "cp-auth-tab is-active" : "cp-auth-tab"}
                onClick={() => switchMode("password")}
              >
                <KeyRound size={14} aria-hidden="true" />
                <span>{t.tabPassword}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === "phone"}
                className={mode === "phone" ? "cp-auth-tab is-active" : "cp-auth-tab"}
                onClick={() => switchMode("phone")}
              >
                <Smartphone size={14} aria-hidden="true" />
                <span>{t.tabPhone}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === "qr"}
                className={mode === "qr" ? "cp-auth-tab is-active" : "cp-auth-tab"}
                onClick={() => switchMode("qr")}
              >
                <QrCode size={14} aria-hidden="true" />
                <span>{t.tabQr}</span>
              </button>
            </div>
          )}

          {error && (
            <div className="cp-alert cp-alert--err" role="alert">
              {error}
            </div>
          )}
          {notice && (
            <div className="cp-alert cp-alert--ok" role="status">
              {notice}
            </div>
          )}

          {mode === "password" && (
            <form className="cp-form" onSubmit={handlePasswordLogin}>
              <div className="cp-field">
                <label htmlFor="cp-identifier">{t.identifierLabel}</label>
                <input
                  id="cp-identifier"
                  className="cp-input"
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  placeholder={t.identifierPlaceholder}
                  autoComplete="username"
                  required
                />
              </div>
              <div className="cp-field">
                <div className="cp-field-row">
                  <label htmlFor="cp-password">{t.passwordLabel}</label>
                  <button
                    type="button"
                    className="cp-text-link"
                    onClick={() => switchMode("reset")}
                  >
                    {t.forgotPassword}
                  </button>
                </div>
                <div className="cp-password-wrap">
                  <input
                    id="cp-password"
                    className="cp-input"
                    type={showPassword ? "text" : "password"}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={t.passwordPlaceholder}
                    autoComplete="current-password"
                    required
                  />
                  <button
                    type="button"
                    className="cp-eye-btn"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? t.hidePassword : t.showPassword}
                  >
                    {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "#374151", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={rememberMe}
                  onChange={(e) => setRememberMe(e.target.checked)}
                />
                <span>{t.rememberMe}</span>
              </label>
              <button type="submit" className="cp-btn cp-btn--primary cp-btn--block" disabled={busy}>
                {busy ? t.signingIn : t.signInBtn}
              </button>
            </form>
          )}

          {mode === "phone" && (
            <form
              className="cp-form"
              onSubmit={otpSent ? handleVerifyOtpLogin : (e) => { e.preventDefault(); void handleRequestOtp("login"); }}
            >
              <div className="cp-field">
                <label htmlFor="cp-phone">{t.phoneLabel}</label>
                <input
                  id="cp-phone"
                  className="cp-input"
                  type="tel"
                  inputMode="tel"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder={t.phonePlaceholder}
                  disabled={otpSent}
                  required
                />
              </div>

              {otpSent && (
                <div className="cp-field">
                  <div className="cp-field-row">
                    <label htmlFor="cp-otp">{t.otpLabel}</label>
                    <button
                      type="button"
                      className="cp-text-link"
                      onClick={() => { setOtpSent(false); setOtpCode(""); setNotice(null); }}
                    >
                      {t.changePhone}
                    </button>
                  </div>
                  <input
                    id="cp-otp"
                    className="cp-input cp-otp-input"
                    type="text"
                    inputMode="numeric"
                    pattern="\d{6}"
                    maxLength={6}
                    value={otpCode}
                    onChange={(e) => setOtpCode(e.target.value.replace(/[^\d]/g, "").slice(0, 6))}
                    placeholder={t.otpPlaceholder}
                    autoComplete="one-time-code"
                    required
                  />
                </div>
              )}

              <button type="submit" className="cp-btn cp-btn--primary cp-btn--block" disabled={busy}>
                {otpSent
                  ? (busy ? t.verifying : t.verifyBtn)
                  : (busy ? t.sendingCode : t.sendCodeBtn)}
              </button>

              {otpSent && (
                <button
                  type="button"
                  className="cp-btn cp-btn--secondary cp-btn--block"
                  disabled={busy || cooldown > 0}
                  onClick={() => void handleRequestOtp("login")}
                >
                  {cooldown > 0 ? `${t.resendIn} ${cooldown}s` : t.resendCode}
                </button>
              )}
            </form>
          )}

          {mode === "qr" && (
            <QrScanner
              busy={busy}
              onScan={(decoded) => void handleQrTokenLogin(decoded)}
              onManualFallback={() => switchMode("password")}
              labels={{
                start: t.qrStartScan,
                stop: t.qrStopScan,
                starting: t.qrStarting,
                retry: t.qrRetry,
                manualFallback: t.qrManualFallback,
                hint: t.qrHint,
                httpsWarning: t.qrHttpsWarning,
                unsupported: t.qrUnsupported,
                denied: t.qrDenied,
                unavailable: t.qrUnavailable,
              }}
            />
          )}

          {mode === "reset" && (
            <form
              className="cp-form"
              onSubmit={otpSent ? handleConfirmReset : (e) => { e.preventDefault(); void handleRequestOtp("password_reset"); }}
            >
              {!recoveryComplete && (
                <>
                  <div className="cp-field">
                    <label htmlFor="cp-reset-phone">{t.phoneLabel}</label>
                    <input
                      id="cp-reset-phone"
                      className="cp-input"
                      type="tel"
                      inputMode="tel"
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                      placeholder={t.phonePlaceholder}
                      disabled={otpSent}
                      required
                    />
                  </div>

                  {otpSent && (
                    <div className="cp-field">
                      <div className="cp-field-row">
                        <label htmlFor="cp-reset-otp">{t.otpLabel}</label>
                        <button
                          type="button"
                          className="cp-text-link"
                          onClick={() => { setOtpSent(false); setOtpCode(""); setNotice(null); }}
                        >
                          {t.changePhone}
                        </button>
                      </div>
                      <input
                        id="cp-reset-otp"
                        className="cp-input cp-otp-input"
                        type="text"
                        inputMode="numeric"
                        pattern="\d{6}"
                        maxLength={6}
                        value={otpCode}
                        onChange={(e) => setOtpCode(e.target.value.replace(/[^\d]/g, "").slice(0, 6))}
                        placeholder={t.otpPlaceholder}
                        autoComplete="one-time-code"
                        required
                      />
                    </div>
                  )}

                  <button type="submit" className="cp-btn cp-btn--primary cp-btn--block" disabled={busy}>
                    {otpSent
                      ? (busy ? t.verifying : t.verifyRecoveryBtn)
                      : (busy ? t.sendingCode : t.sendCodeBtn)}
                  </button>

                  {otpSent && (
                    <button
                      type="button"
                      className="cp-btn cp-btn--secondary cp-btn--block"
                      disabled={busy || cooldown > 0}
                      onClick={() => void handleRequestOtp("password_reset")}
                    >
                      {cooldown > 0 ? `${t.resendIn} ${cooldown}s` : t.resendCode}
                    </button>
                  )}
                </>
              )}

              <button
                type="button"
                className={recoveryComplete ? "cp-btn cp-btn--primary cp-btn--block" : "cp-btn cp-btn--ghost cp-btn--block"}
                onClick={() => switchMode("password")}
              >
                {t.backToLogin}
              </button>
            </form>
          )}

          <p className="cp-auth-note">{t.noEmailNote}</p>
        </div>

        <Link to="/" className="cp-back-link">
          <ArrowLeft size={14} aria-hidden="true" />
          <span>{t.backToHome}</span>
        </Link>
      </main>
    </div>
  );
}
