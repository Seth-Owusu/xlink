import { useState } from "react";
import { Download, Printer, Share2, Check, Wifi, ShieldCheck } from "lucide-react";
import {
  type IssuedVoucher,
  formatVoucherData,
  formatVoucherDuration,
  formatVoucherPrice,
} from "../voucherApi";
import { downloadVoucherPdf } from "./voucherPdf";

interface VoucherCardProps {
  voucher: IssuedVoucher;
  compact?: boolean;
  hideActions?: boolean;
}

export function VoucherCard({ voucher, compact = false, hideActions = false }: VoucherCardProps) {
  const [sharedMessage, setSharedMessage] = useState("");
  const displayCode = voucher.voucherCode || voucher.code || "—";

  async function handleShare() {
    // Share voucher details safely without placing raw passwords or signed QR tokens in plain URL query strings
    const summaryLines = [
      `XLINK HOTSPOT Voucher`,
      `Package: ${voucher.packageName}`,
      `Voucher Code: ${displayCode}`,
      `Username: ${voucher.username}`,
      `Data: ${formatVoucherData(voucher.dataLimitBytes)} • Validity: ${formatVoucherDuration(voucher.durationSeconds)}`,
      voucher.expiresAt ? `Expires: ${new Date(voucher.expiresAt).toLocaleString()}` : "",
      `Connect to XLINK Wi-Fi and enter your code and password at the captive portal.`,
    ].filter(Boolean);
    const shareText = summaryLines.join("\n");

    try {
      if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
        await navigator.share({ title: `XLINK Voucher ${displayCode}`, text: shareText });
        setSharedMessage("Shared");
      } else if (typeof navigator !== "undefined" && navigator.clipboard) {
        await navigator.clipboard.writeText(shareText);
        setSharedMessage("Copied");
      }
      setTimeout(() => setSharedMessage(""), 2500);
    } catch {
      // User dismissed share dialog or clipboard unavailable
    }
  }

  function handlePrint() {
    window.print();
  }

  return (
    <article className={`xl-vcard ${compact ? "xl-vcard--compact" : ""}`}>
      <header className="xl-vcard-header">
        <div className="xl-vcard-brand">
          <Wifi size={18} aria-hidden="true" />
          <div>
            <span className="xl-vcard-brand-name">XLINK HOTSPOT</span>
            <span className="xl-vcard-brand-sub">Wi-Fi Access Voucher</span>
          </div>
        </div>
        <div className="xl-vcard-price">
          {formatVoucherPrice(voucher.pricePesewas, voucher.currency || "GHS")}
        </div>
      </header>

      <div className="xl-vcard-body">
        <div className="xl-vcard-info">
          <h3 className="xl-vcard-package">{voucher.packageName}</h3>
          <div className="xl-vcard-meta">
            <span>{formatVoucherData(voucher.dataLimitBytes)}</span>
            <span aria-hidden="true">•</span>
            <span>{formatVoucherDuration(voucher.durationSeconds)}</span>
            {voucher.deviceLimit ? (
              <>
                <span aria-hidden="true">•</span>
                <span>{voucher.deviceLimit} {voucher.deviceLimit === 1 ? "device" : "devices"}</span>
              </>
            ) : null}
          </div>

          <div className="xl-vcard-code-box">
            <span className="xl-vcard-label">Voucher code</span>
            <strong className="xl-vcard-code">{displayCode}</strong>
          </div>

          <dl className="xl-vcard-creds">
            <div>
              <dt>Username</dt>
              <dd>{voucher.username || "—"}</dd>
            </div>
            <div>
              <dt>Password</dt>
              <dd>{voucher.password || "Hidden for security"}</dd>
            </div>
          </dl>

          {voucher.expiresAt ? (
            <p className="xl-vcard-expiry">
              Valid until <strong>{new Date(voucher.expiresAt).toLocaleString()}</strong>
            </p>
          ) : null}
        </div>

        <div className="xl-vcard-qr-col">
          <div className="xl-vcard-qr-frame">
            {voucher.qrDataUrl ? (
              <img
                src={voucher.qrDataUrl}
                alt={`QR login code for voucher ${displayCode}`}
                className="xl-vcard-qr-img"
              />
            ) : (
              <div className="xl-vcard-qr-placeholder">QR code unavailable</div>
            )}
          </div>
          <span className="xl-vcard-qr-caption">
            <ShieldCheck size={12} aria-hidden="true" />
            Scan to connect
          </span>
          {voucher.qrExpiresAt ? (
            <span className="xl-vcard-qr-exp">
              QR exp: {new Date(voucher.qrExpiresAt).toLocaleDateString()}
            </span>
          ) : null}
        </div>
      </div>

      <footer className="xl-vcard-footer">
        <p className="xl-vcard-instructions">
          Connect to <strong>XLINK Wi-Fi</strong>, open the captive portal, and scan the QR code or
          sign in with your voucher code / username and password. Keep credentials private.
        </p>

        {!hideActions ? (
          <div className="xl-vcard-actions no-print">
            <button
              type="button"
              className="xl-vcard-btn xl-vcard-btn--primary"
              onClick={() => downloadVoucherPdf(voucher)}
            >
              <Download size={14} aria-hidden="true" />
              Download PDF
            </button>
            <button type="button" className="xl-vcard-btn" onClick={handlePrint}>
              <Printer size={14} aria-hidden="true" />
              Print
            </button>
            <button type="button" className="xl-vcard-btn" onClick={() => void handleShare()}>
              {sharedMessage ? <Check size={14} aria-hidden="true" /> : <Share2 size={14} aria-hidden="true" />}
              {sharedMessage || "Share"}
            </button>
          </div>
        ) : null}
      </footer>
    </article>
  );
}
