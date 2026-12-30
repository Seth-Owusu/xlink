import { jsPDF } from "jspdf";
import {
  type IssuedVoucher,
  formatVoucherData,
  formatVoucherDuration,
  formatVoucherPrice,
} from "../voucherApi";

function drawVoucherCard(
  doc: jsPDF,
  voucher: IssuedVoucher,
  x: number,
  y: number,
  width: number,
  height: number,
) {
  // Card border & header band
  doc.setDrawColor(214, 219, 227);
  doc.setLineWidth(0.4);
  doc.setFillColor(255, 255, 255);
  doc.roundedRect(x, y, width, height, 3, 3, "FD");

  doc.setFillColor(15, 23, 42);
  doc.roundedRect(x, y, width, 16, 3, 3, "F");
  doc.rect(x, y + 10, width, 6, "F");

  // Brand title
  doc.setTextColor(255, 255, 255);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(10.5);
  doc.text("XLINK HOTSPOT", x + 5, y + 7.5);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(7);
  doc.setTextColor(203, 213, 225);
  doc.text("Wi-Fi Access Voucher", x + 5, y + 12.2);

  // Price badge in header
  doc.setTextColor(255, 255, 255);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(9.5);
  doc.text(formatVoucherPrice(voucher.pricePesewas, voucher.currency || "GHS"), x + width - 5, y + 9.5, {
    align: "right",
  });

  const leftW = width - 44;
  let cursorY = y + 23;

  // Package name
  doc.setTextColor(15, 23, 42);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.text(String(voucher.packageName || "Internet Package").slice(0, 26), x + 5, cursorY);
  cursorY += 5.5;

  // Data + Validity chips
  doc.setFont("helvetica", "normal");
  doc.setFontSize(7.5);
  doc.setTextColor(71, 85, 105);
  doc.text(
    `Data: ${formatVoucherData(voucher.dataLimitBytes)}   •   Validity: ${formatVoucherDuration(voucher.durationSeconds)}`,
    x + 5,
    cursorY,
  );
  cursorY += 8;

  // Voucher code box
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(226, 232, 240);
  doc.roundedRect(x + 5, cursorY - 4.5, leftW, 13, 1.5, 1.5, "FD");
  doc.setFont("helvetica", "normal");
  doc.setFontSize(6.5);
  doc.setTextColor(100, 116, 139);
  doc.text("VOUCHER CODE", x + 7.5, cursorY - 0.5);
  doc.setFont("courier", "bold");
  doc.setFontSize(11);
  doc.setTextColor(15, 23, 42);
  doc.text(String(voucher.voucherCode || voucher.code || "—"), x + 7.5, cursorY + 5.5);
  cursorY += 13;

  // Username & Password
  doc.setFont("helvetica", "normal");
  doc.setFontSize(6.5);
  doc.setTextColor(100, 116, 139);
  doc.text("USERNAME", x + 5, cursorY);
  doc.setFont("courier", "bold");
  doc.setFontSize(9.5);
  doc.setTextColor(15, 23, 42);
  doc.text(String(voucher.username || "—"), x + 5, cursorY + 4.5);
  cursorY += 10.5;

  if (voucher.password) {
    doc.setFont("helvetica", "normal");
    doc.setFontSize(6.5);
    doc.setTextColor(100, 116, 139);
    doc.text("PASSWORD", x + 5, cursorY);
    doc.setFont("courier", "bold");
    doc.setFontSize(9.5);
    doc.setTextColor(15, 23, 42);
    doc.text(String(voucher.password), x + 5, cursorY + 4.5);
    cursorY += 10;
  } else {
    doc.setFont("helvetica", "italic");
    doc.setFontSize(7);
    doc.setTextColor(100, 116, 139);
    doc.text("Password hidden (use account recovery if lost)", x + 5, cursorY + 2);
    cursorY += 8;
  }

  // Expiry info
  if (voucher.expiresAt) {
    const expLabel = new Date(voucher.expiresAt).toLocaleString();
    doc.setFont("helvetica", "normal");
    doc.setFontSize(6.8);
    doc.setTextColor(100, 116, 139);
    doc.text(`Expires: ${expLabel}`, x + 5, cursorY);
  }

  // QR code panel on right
  const qrSize = 31;
  const qrX = x + width - qrSize - 6;
  const qrY = y + 21;
  doc.setFillColor(255, 255, 255);
  doc.setDrawColor(226, 232, 240);
  doc.roundedRect(qrX - 1.5, qrY - 1.5, qrSize + 3, qrSize + 8.5, 1.5, 1.5, "FD");
  if (voucher.qrDataUrl && voucher.qrDataUrl.startsWith("data:image/")) {
    try {
      doc.addImage(voucher.qrDataUrl, "PNG", qrX, qrY, qrSize, qrSize);
    } catch {
      doc.setFontSize(7);
      doc.setTextColor(100, 116, 139);
      doc.text("QR unavailable", qrX + qrSize / 2, qrY + qrSize / 2, { align: "center" });
    }
  } else {
    doc.setFontSize(7);
    doc.setTextColor(100, 116, 139);
    doc.text("Scan unavailable", qrX + qrSize / 2, qrY + qrSize / 2, { align: "center" });
  }
  doc.setFont("helvetica", "bold");
  doc.setFontSize(6.2);
  doc.setTextColor(51, 65, 85);
  doc.text("SCAN TO CONNECT", qrX + qrSize / 2, qrY + qrSize + 4.2, { align: "center" });

  // Footer instructions
  const footerY = y + height - 9;
  doc.setDrawColor(226, 232, 240);
  doc.line(x + 5, footerY - 3, x + width - 5, footerY - 3);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(6.5);
  doc.setTextColor(71, 85, 105);
  doc.text(
    "Connect to XLINK Wi-Fi → Open captive portal → Scan QR or enter Voucher Code / Username & Password.",
    x + 5,
    footerY + 1,
    { maxWidth: width - 10 },
  );
  doc.setFontSize(6);
  doc.setTextColor(148, 163, 184);
  doc.text("Single-use signed QR token • Keep credentials confidential", x + 5, footerY + 5.2);
}

export function downloadVoucherPdf(voucher: IssuedVoucher): void {
  const doc = new jsPDF({ orientation: "landscape", unit: "mm", format: [150, 96] });
  drawVoucherCard(doc, voucher, 4, 4, 142, 88);
  const safeCode = (voucher.voucherCode || voucher.username || "voucher").replace(/[^A-Za-z0-9_-]/g, "");
  doc.save(`xlink-voucher-${safeCode}.pdf`);
}

export function downloadBulkVouchersPdf(vouchers: IssuedVoucher[]): void {
  if (!vouchers.length) return;
  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const pageW = 210;
  const margin = 10;
  const cardW = pageW - margin * 2;
  const cardH = 84;
  const gap = 8;
  const perPage = 3;

  vouchers.forEach((voucher, index) => {
    if (index > 0 && index % perPage === 0) {
      doc.addPage();
    }
    const slot = index % perPage;
    const y = margin + 10 + slot * (cardH + gap);
    if (slot === 0) {
      doc.setFont("helvetica", "bold");
      doc.setFontSize(9);
      doc.setTextColor(71, 85, 105);
      doc.text("XLINK HOTSPOT — Printable Voucher Sheet", margin, margin + 5);
    }
    drawVoucherCard(doc, voucher, margin, y, cardW, cardH);
  });

  const dateStamp = new Date().toISOString().slice(0, 10);
  doc.save(`xlink-vouchers-${dateStamp}.pdf`);
}
