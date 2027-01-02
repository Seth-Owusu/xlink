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
  const displayUsername = voucher.username || voucher.voucherCode || voucher.code || "—";

  async function handleShare() {
    // Share ticket details safely without placing raw passwords or signed QR tokens in plain URL query strings
    const summaryLines = [
      `XLINK HOTSPOT Ticket`,
      `Package: ${voucher.packageName}`,
      `Username: ${displayUsername}`,
      `Data: ${formatVoucherData(voucher.dataLimitBytes)} • Validity: ${formatVoucherDuration(voucher.durationSeconds)}`,
      voucher.expiresAt ? `Expires: ${new Date(voucher.expiresAt).toLocaleString()}` : "",
      `Connect to XLINK Wi-Fi and sign in with your username and password.`,
    ].filter(Boolean);
    const shareText = summaryLines.join("\n");

    try {
      if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
        await navigator.share({ title: `XLINK Ticket ${displayUsername}`, text: shareText });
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
          <Wifi size={14} aria-hidden="true" />
          <div>
            <span className="xl-vcard-brand-name">XLINK</span>
            <span className="xl-vcard-brand-sub">Wi-Fi Ticket</span>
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

          <dl className="xl-vcard-creds">
            <div>
              <dt>Username</dt>
              <dd>{displayUsername}</dd>
            </div>
            <div>
              <dt>Password</dt>
              <dd>{voucher.password || "Hidden"}</dd>
            </div>
          </dl>

          {voucher.expiresAt ? (
            <p className="xl-vcard-expiry">
              Exp: <strong>{new Date(voucher.expiresAt).toLocaleDateString()}</strong>
            </p>
          ) : null}
        </div>

        <div className="xl-vcard-qr-col">
          <div className="xl-vcard-qr-frame">
            {voucher.qrDataUrl ? (
              <img
                src={voucher.qrDataUrl}
                alt={`QR login code for ${displayUsername}`}
                className="xl-vcard-qr-img"
              />
            ) : (
              <div className="xl-vcard-qr-placeholder">No QR</div>
            )}
          </div>
          <span className="xl-vcard-qr-caption">
            <ShieldCheck size={10} aria-hidden="true" />
            Scan
          </span>
        </div>
      </div>

      <footer className="xl-vcard-footer">
        <p className="xl-vcard-instructions">
          Sign in on XLINK Wi-Fi with your username &amp; password or scan QR.
        </p>

        {!hideActions ? (
          <div className="xl-vcard-actions no-print">
            <button
              type="button"
              className="xl-vcard-btn xl-vcard-btn--primary"
              onClick={() => downloadVoucherPdf(voucher)}
            >
              <Download size={12} aria-hidden="true" />
              PDF
            </button>
            <button type="button" className="xl-vcard-btn" onClick={handlePrint}>
              <Printer size={12} aria-hidden="true" />
              Print
            </button>
            <button type="button" className="xl-vcard-btn" onClick={() => void handleShare()}>
              {sharedMessage ? <Check size={12} aria-hidden="true" /> : <Share2 size={12} aria-hidden="true" />}
              {sharedMessage || "Share"}
            </button>
          </div>
        ) : null}
      </footer>
    </article>
  );
}
