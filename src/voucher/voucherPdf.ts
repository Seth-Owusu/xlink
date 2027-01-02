import { jsPDF } from "jspdf";
import {
  type IssuedVoucher,
  formatVoucherData,
  formatVoucherDuration,
  formatVoucherPrice,
} from "../voucherApi";

/**
 * Draws a compact pocket-sized Wi-Fi access ticket (default ~90 x 52 mm).
 * Uses Username as the single voucher identifier alongside Password and QR.
 */
function drawVoucherCard(
  doc: jsPDF,
  voucher: IssuedVoucher,
  x: number,
  y: number,
  width: number,
  height: number,
) {
  const displayUsername = String(voucher.username || voucher.voucherCode || voucher.code || "—");
  const headerH = 9.5;

  // Outer card border (clean cut-friendly pocket ticket)
  doc.setDrawColor(203, 213, 225);
  doc.setLineWidth(0.3);
  doc.setFillColor(255, 255, 255);
  doc.roundedRect(x, y, width, height, 2, 2, "FD");

  // Header band
  doc.setFillColor(15, 23, 42);
  doc.roundedRect(x, y, width, headerH, 2, 2, "F");
  doc.rect(x, y + headerH - 3, width, 3, "F");

  // Thin blue accent strip under header
  doc.setFillColor(37, 99, 235);
  doc.rect(x, y + headerH, width, 0.8, "F");

  // Brand title
  doc.setTextColor(255, 255, 255);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(8.2);
  doc.text("XLINK WI-FI", x + 3.5, y + 6.1);

  // Price badge in header
  doc.setFont("helvetica", "bold");
  doc.setFontSize(8);
  doc.text(
    formatVoucherPrice(voucher.pricePesewas, voucher.currency || "GHS"),
    x + width - 3.5,
    y + 6.1,
    { align: "right" },
  );

  // QR panel sizing (compact, cleanly scannable ~20–21 mm)
  const qrSize = Math.min(21, Math.max(17, height - 24));
  const qrX = x + width - qrSize - 4;
  const qrY = y + headerH + 3.5;

  const leftW = qrX - (x + 3.5) - 2.5;
  let cursorY = y + headerH + 5.6;

  // Package name
  doc.setTextColor(15, 23, 42);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(8.2);
  doc.text(String(voucher.packageName || "Wi-Fi Package").slice(0, 24), x + 3.5, cursorY, {
    maxWidth: leftW,
  });
  cursorY += 3.6;

  // Data + Validity
  doc.setFont("helvetica", "normal");
  doc.setFontSize(6.2);
  doc.setTextColor(71, 85, 105);
  doc.text(
    `${formatVoucherData(voucher.dataLimitBytes)} • ${formatVoucherDuration(voucher.durationSeconds)}`,
    x + 3.5,
    cursorY,
    { maxWidth: leftW },
  );
  cursorY += 4.2;

  // Username box (acts as voucher code)
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(226, 232, 240);
  doc.setLineWidth(0.25);
  doc.roundedRect(x + 3.5, cursorY - 1.5, leftW, 9.2, 1.2, 1.2, "FD");
  doc.setFont("helvetica", "bold");
  doc.setFontSize(5.2);
  doc.setTextColor(100, 116, 139);
  doc.text("USERNAME", x + 5.2, cursorY + 1.2);
  doc.setFont("courier", "bold");
  doc.setFontSize(8.2);
  doc.setTextColor(15, 23, 42);
  doc.text(displayUsername, x + 5.2, cursorY + 5.8, { maxWidth: leftW - 3 });
  cursorY += 10.6;

  // Password box
  doc.setFillColor(248, 250, 252);
  doc.roundedRect(x + 3.5, cursorY - 1.5, leftW, 9.2, 1.2, 1.2, "FD");
  doc.setFont("helvetica", "bold");
  doc.setFontSize(5.2);
  doc.setTextColor(100, 116, 139);
  doc.text("PASSWORD", x + 5.2, cursorY + 1.2);
  if (voucher.password) {
    doc.setFont("courier", "bold");
    doc.setFontSize(7.6);
    doc.setTextColor(15, 23, 42);
    doc.text(String(voucher.password), x + 5.2, cursorY + 5.8, { maxWidth: leftW - 3 });
  } else {
    doc.setFont("helvetica", "italic");
    doc.setFontSize(5.8);
    doc.setTextColor(100, 116, 139);
    doc.text("Hidden (use recovery)", x + 5.2, cursorY + 5.5, { maxWidth: leftW - 3 });
  }

  // Expiry line
  if (voucher.expiresAt) {
    const expLabel = new Date(voucher.expiresAt).toLocaleDateString();
    doc.setFont("helvetica", "normal");
    doc.setFontSize(5.5);
    doc.setTextColor(100, 116, 139);
    doc.text(`Exp: ${expLabel}`, x + 3.5, y + height - 6.8, { maxWidth: leftW });
  }

  // QR Frame
  doc.setFillColor(255, 255, 255);
  doc.setDrawColor(226, 232, 240);
  doc.roundedRect(qrX - 1, qrY - 1, qrSize + 2, qrSize + 5.2, 1.2, 1.2, "FD");
  if (voucher.qrDataUrl && voucher.qrDataUrl.startsWith("data:image/")) {
    try {
      doc.addImage(voucher.qrDataUrl, "PNG", qrX, qrY, qrSize, qrSize);
    } catch {
      doc.setFontSize(5.5);
      doc.setTextColor(100, 116, 139);
      doc.text("No QR", qrX + qrSize / 2, qrY + qrSize / 2, { align: "center" });
    }
  } else {
    doc.setFontSize(5.5);
    doc.setTextColor(100, 116, 139);
    doc.text("No QR", qrX + qrSize / 2, qrY + qrSize / 2, { align: "center" });
  }
  doc.setFont("helvetica", "bold");
  doc.setFontSize(4.9);
  doc.setTextColor(51, 65, 85);
  doc.text("SCAN TO JOIN", qrX + qrSize / 2, qrY + qrSize + 2.8, { align: "center" });

  // Compact footer
  const footerY = y + height - 4.3;
  doc.setDrawColor(226, 232, 240);
  doc.setLineWidth(0.2);
  doc.line(x + 3.5, footerY - 1.3, x + width - 3.5, footerY - 1.3);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(5.1);
  doc.setTextColor(100, 116, 139);
  doc.text(
    "Connect to XLINK Wi-Fi • Enter username & password or scan QR",
    x + width / 2,
    footerY + 1.4,
    { align: "center", maxWidth: width - 7 },
  );
}

export function downloadVoucherPdf(voucher: IssuedVoucher): void {
  // Compact pocket-card ticket size (90 x 52 mm)
  const doc = new jsPDF({ orientation: "landscape", unit: "mm", format: [94, 56] });
  drawVoucherCard(doc, voucher, 2, 2, 90, 52);
  const safeUser = (voucher.username || voucher.voucherCode || "ticket").replace(/[^A-Za-z0-9_-]/g, "");
  doc.save(`xlink-ticket-${safeUser}.pdf`);
}

export function downloadBulkVouchersPdf(vouchers: IssuedVoucher[]): void {
  if (!vouchers.length) return;
  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const pageW = 210;
  const marginX = 11;
  const marginTop = 16;
  const cols = 2;
  const rows = 5;
  const gapX = 6;
  const gapY = 5.5;
  const cardW = (pageW - marginX * 2 - gapX) / cols; // ~91 mm
  const cardH = 51; // compact ticket height
  const perPage = cols * rows; // 10 compact tickets per A4 sheet

  vouchers.forEach((voucher, index) => {
    if (index > 0 && index % perPage === 0) {
      doc.addPage();
    }
    const slot = index % perPage;
    const col = slot % cols;
    const row = Math.floor(slot / cols);
    const x = marginX + col * (cardW + gapX);
    const y = marginTop + row * (cardH + gapY);

    if (slot === 0) {
      doc.setFont("helvetica", "bold");
      doc.setFontSize(8.5);
      doc.setTextColor(51, 65, 85);
      doc.text("XLINK WI-FI — Printable Tickets (10 per page)", marginX, 10);
    }

    drawVoucherCard(doc, voucher, x, y, cardW, cardH);
  });

  const dateStamp = new Date().toISOString().slice(0, 10);
  doc.save(`xlink-tickets-${dateStamp}.pdf`);
}
