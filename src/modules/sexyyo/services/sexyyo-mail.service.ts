import { Injectable, Logger } from "@nestjs/common";

@Injectable()
export class SexyyoMailService {
  private readonly logger = new Logger(SexyyoMailService.name);

  async sendOtpEmail(
    toEmail: string,
    otpCode: string,
    purpose: "verify" | "reset" = "verify"
  ): Promise<{ sent: boolean; reason?: string; id?: string }> {
    const apiKey = process.env.RESEND_API_KEY;

    if (!apiKey) {
      const reason = "RESEND_API_KEY is not set in server environment variables.";
      this.logger.warn(`${reason} Cannot send email to ${toEmail}.`);
      return { sent: false, reason };
    }

    const fromAddress =
      process.env.RESEND_FROM || "Pedxo Pay <victor@pedxo.com>";

    const subject =
      purpose === "reset"
        ? `${otpCode} is your Pedxo Pay password reset code`
        : `${otpCode} is your Pedxo Pay verification code`;
    const heading =
      purpose === "reset"
        ? "Reset your password"
        : "Verify your email address";
    const intro =
      purpose === "reset"
        ? "Use the 6-digit code below to reset your Pedxo Pay password:"
        : "Thank you for signing up with Pedxo Pay. Please use the 6-digit verification code below to confirm your email:";

    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: fromAddress,
          to: [toEmail],
          subject,
          html: `
            <!DOCTYPE html>
            <html>
              <head>
                <meta charset="utf-8">
                <style>
                  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f9fafb; margin: 0; padding: 40px 20px; }
                  .container { max-width: 480px; margin: 0 auto; background-color: #ffffff; border-radius: 20px; border: 1px solid #e5e7eb; padding: 40px 32px; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05); }
                  .logo { font-size: 24px; font-weight: 800; color: #080C09; margin-bottom: 24px; }
                  .logo span { color: #10b981; }
                  h1 { font-size: 20px; font-weight: 700; color: #111827; margin: 0 0 12px 0; }
                  p { font-size: 14px; line-height: 22px; color: #4b5563; margin: 0 0 24px 0; }
                  .code-box { background-color: #f0fdf4; border: 1.5px solid #86efac; border-radius: 14px; padding: 20px; text-align: center; margin: 28px 0; }
                  .code { font-family: monospace; font-size: 36px; font-weight: 700; letter-spacing: 8px; color: #15803d; }
                  .footer { font-size: 12px; color: #9ca3af; text-align: center; margin-top: 32px; border-top: 1px solid #f3f4f6; padding-top: 20px; }
                </style>
              </head>
              <body>
                <div class="container">
                  <div class="logo">Pedxo<span>Pay</span></div>
                  <h1>${heading}</h1>
                  <p>${intro}</p>
                  <div class="code-box">
                    <div class="code">${otpCode}</div>
                  </div>
                  <p style="font-size: 13px; color: #6b7280;">This code is valid for 10 minutes. If you did not request this, you can safely ignore this email.</p>
                  <div class="footer">
                    &copy; ${new Date().getFullYear()} Pedxo Pay. All rights reserved.
                  </div>
                </div>
              </body>
            </html>
          `,
        }),
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        const reason = `Resend API error (${response.status}): ${data?.message || JSON.stringify(data)}`;
        this.logger.error(reason);
        return { sent: false, reason };
      }

      this.logger.log(`Resend email successfully sent to ${toEmail}. ID: ${data.id}`);
      return { sent: true, id: data.id };
    } catch (err: any) {
      const reason = `Failed to send email via Resend: ${err.message}`;
      this.logger.error(reason);
      return { sent: false, reason };
    }
  }

  async sendTransactionReceiptEmail(params: {
    toEmail: string;
    recipientName?: string;
    direction: "SENT" | "RECEIVED" | "CONVERTED";
    title: string;
    itemDescription: string;
    amountFormatted: string;
    counterpartyLabel: string;
    counterpartyName: string;
    reference: string;
    timestamp: Date;
    statusLabel?: string;
    note?: string;
  }): Promise<{ sent: boolean; reason?: string; id?: string }> {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey || !params.toEmail) {
      return { sent: false, reason: "RESEND_API_KEY or recipient email missing." };
    }

    const fromAddress =
      process.env.RESEND_FROM || "Pedxo Pay <victor@pedxo.com>";
    const isReceived = params.direction === "RECEIVED";
    const isConverted = params.direction === "CONVERTED";
    const badgeColor = isReceived || isConverted ? "#15803d" : "#0f172a";
    const badgeBg = isReceived || isConverted ? "#f0fdf4" : "#f8fafc";
    const badgeBorder = isReceived || isConverted ? "#86efac" : "#cbd5e1";
    const statusText = params.statusLabel || "Transaction Successful";
    const amountPrefix = isReceived ? "+" : isConverted ? "" : "-";
    const amountBoxLabel = isReceived
      ? "Credited to Wallet"
      : isConverted
        ? "Currency Conversion"
        : "Debited from Wallet";
    const formattedDate = params.timestamp.toLocaleString("en-US", {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "short",
    });

    const escapeHtml = (val: string) =>
      String(val || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");

    const subject = isReceived
      ? `Payment Received: ${params.amountFormatted} — ${params.title}`
      : `${statusText}: ${params.amountFormatted} — ${params.title}`;

    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: fromAddress,
          to: [params.toEmail],
          subject,
          html: `
            <!DOCTYPE html>
            <html>
              <head>
                <meta charset="utf-8">
                <style>
                  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f9fafb; margin: 0; padding: 32px 16px; }
                  .container { max-width: 520px; margin: 0 auto; background-color: #ffffff; border-radius: 20px; border: 1px solid #e5e7eb; padding: 32px 28px; }
                  .logo { font-size: 22px; font-weight: 800; color: #080C09; margin-bottom: 16px; }
                  .logo span { color: #10b981; }
                  .status-pill { display: inline-block; background-color: #e8f7ed; color: #15803d; border: 1px solid #86efac; border-radius: 999px; padding: 4px 12px; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.6px; margin-bottom: 12px; }
                  .amount-box { background-color: ${badgeBg}; border: 1.5px solid ${badgeBorder}; border-radius: 16px; padding: 20px; text-align: center; margin: 20px 0; }
                  .amount { font-size: 28px; font-weight: 800; color: ${badgeColor}; margin: 4px 0; }
                  .row { display: flex; justify-content: space-between; padding: 10px 0; border-bottom: 1px solid #f3f4f6; font-size: 13px; }
                  .label { color: #6b7280; }
                  .value { color: #111827; font-weight: 600; text-align: right; max-width: 65%; }
                  .footer { font-size: 12px; color: #9ca3af; text-align: center; margin-top: 24px; }
                </style>
              </head>
              <body>
                <div class="container">
                  <div class="logo">Pedxo<span>Pay</span></div>
                  <div class="status-pill">${escapeHtml(statusText)}</div>
                  <h2 style="margin:0 0 6px 0; font-size:18px; color:#111827;">${isReceived ? "Payment Received" : escapeHtml(statusText)}</h2>
                  <p style="margin:0; font-size:13px; color:#4b5563;">Hi ${escapeHtml(params.recipientName || "there")}, here is your Online Transaction Receipt.</p>
                  <div class="amount-box">
                    <div style="font-size:11px; text-transform:uppercase; letter-spacing:1px; color:#6b7280; font-weight:700;">${amountBoxLabel}</div>
                    <div class="amount">${amountPrefix}${escapeHtml(params.amountFormatted)}</div>
                  </div>
                  ${
                    params.note
                      ? `<div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;padding:12px 14px;font-size:12.5px;color:#166534;margin:0 0 16px 0;line-height:1.5;">${escapeHtml(params.note)}</div>`
                      : ""
                  }
                  <div class="row"><span class="label">Status</span><span class="value" style="color:#15803d;">${escapeHtml(statusText)}</span></div>
                  <div class="row"><span class="label">Item / Description</span><span class="value">${escapeHtml(params.itemDescription)}</span></div>
                  <div class="row"><span class="label">${escapeHtml(params.counterpartyLabel)}</span><span class="value">${escapeHtml(params.counterpartyName)}</span></div>
                  <div class="row"><span class="label">Reference</span><span class="value" style="font-family:monospace; font-size:12px;">${escapeHtml(params.reference)}</span></div>
                  <div class="row" style="border-bottom:none;"><span class="label">Date &amp; Time</span><span class="value">${escapeHtml(formattedDate)}</span></div>
                  <div class="footer">&copy; ${new Date().getFullYear()} Pedxo Pay. All rights reserved.</div>
                </div>
              </body>
            </html>
          `,
        }),
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const reason = `Resend API error (${response.status}): ${data?.message || JSON.stringify(data)}`;
        this.logger.warn(reason);
        return { sent: false, reason };
      }
      return { sent: true, id: data.id };
    } catch (err: any) {
      this.logger.warn(`Failed to send receipt email to ${params.toEmail}: ${err?.message || err}`);
      return { sent: false, reason: err?.message };
    }
  }

  async sendWithdrawalAdminAlertEmail(params: {
    toEmails: string[];
    userName: string;
    userEmail: string;
    userId: number;
    sourceWalletAccount: string;
    amountFormatted: string;
    currency: string;
    destinationType: "bank" | "crypto";
    bankName?: string;
    bankCode?: string;
    accountNumber: string;
    accountHolderName?: string;
    routingNumber?: string;
    nameVerified?: boolean;
    cryptoNetwork?: string;
    reference: string;
    openingBalance: string;
    closingBalance: string;
    timestamp: Date;
  }): Promise<{ sent: boolean; reason?: string; id?: string }> {
    const apiKey = process.env.RESEND_API_KEY;
    const recipients = (params.toEmails || []).filter(Boolean);
    if (!apiKey || recipients.length === 0) {
      return {
        sent: false,
        reason: "RESEND_API_KEY or admin alert recipient email missing.",
      };
    }

    const fromAddress =
      process.env.RESEND_FROM || "Pedxo Pay <victor@pedxo.com>";
    const formattedDate = params.timestamp.toLocaleString("en-US", {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "short",
    });

    const escapeHtml = (val: string) =>
      String(val || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");

    const subject = `Withdrawal Settlement Request: ${params.amountFormatted} — ${params.accountHolderName || params.userName} (${params.bankName || params.cryptoNetwork || params.destinationType})`;
    const verificationBadge =
      params.destinationType === "bank"
        ? params.nameVerified
          ? '<span style="background:#e8f7ed;color:#15803d;padding:2px 8px;border-radius:999px;font-size:10px;font-weight:700;margin-left:6px;">Verified via Bank API</span>'
          : '<span style="background:#fef3c7;color:#92400e;padding:2px 8px;border-radius:999px;font-size:10px;font-weight:700;margin-left:6px;">Manual Name</span>'
        : "";

    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: fromAddress,
          to: recipients,
          subject,
          html: `
            <!DOCTYPE html>
            <html>
              <head>
                <meta charset="utf-8">
                <style>
                  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f9fafb; margin: 0; padding: 32px 16px; }
                  .container { max-width: 560px; margin: 0 auto; background-color: #ffffff; border-radius: 20px; border: 1px solid #e5e7eb; padding: 32px 28px; }
                  .logo { font-size: 22px; font-weight: 800; color: #080C09; margin-bottom: 14px; }
                  .logo span { color: #10b981; }
                  .alert-pill { display: inline-block; background-color: #fef3c7; color: #92400e; border: 1px solid #fcd34d; border-radius: 999px; padding: 4px 12px; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 12px; }
                  .amount-box { background-color: #f0fdf4; border: 1.5px solid #86efac; border-radius: 16px; padding: 20px; text-align: center; margin: 20px 0; }
                  .amount { font-size: 28px; font-weight: 800; color: #15803d; margin: 4px 0; }
                  .row { display: flex; justify-content: space-between; padding: 10px 0; border-bottom: 1px solid #f3f4f6; font-size: 13px; gap: 12px; }
                  .label { color: #6b7280; }
                  .value { color: #111827; font-weight: 600; text-align: right; max-width: 65%; word-break: break-word; }
                  .footer { font-size: 12px; color: #9ca3af; text-align: center; margin-top: 24px; }
                </style>
              </head>
              <body>
                <div class="container">
                  <div class="logo">Pedxo<span>Pay</span></div>
                  <div class="alert-pill">Action Required: Transfer Funds to Settle Withdrawal</div>
                  <h2 style="margin:0 0 6px 0; font-size:18px; color:#111827;">User Withdrawal Request</h2>
                  <p style="margin:0; font-size:13px; color:#4b5563;">A PedxoPay user has withdrawn from their wallet. Transfer the amount below to their destination account to complete settlement.</p>
                  <div class="amount-box">
                    <div style="font-size:11px; text-transform:uppercase; letter-spacing:1px; color:#6b7280; font-weight:700;">Amount to Transfer</div>
                    <div class="amount">${escapeHtml(params.amountFormatted)}</div>
                  </div>
                  <div class="row"><span class="label">Account Holder Name</span><span class="value">${escapeHtml(params.accountHolderName || "Not provided")}${verificationBadge}</span></div>
                  ${
                    params.destinationType === "bank"
                      ? `<div class="row"><span class="label">Bank Name</span><span class="value">${escapeHtml(params.bankName || "—")}${params.bankCode ? ` (${escapeHtml(params.bankCode)})` : ""}</span></div>`
                      : `<div class="row"><span class="label">Crypto Network</span><span class="value">${escapeHtml(params.cryptoNetwork || "—")}</span></div>`
                  }
                  ${
                    params.destinationType === "bank" && params.routingNumber
                      ? `<div class="row"><span class="label">Routing / Sort / SWIFT Code</span><span class="value" style="font-family:monospace;">${escapeHtml(params.routingNumber)}</span></div>`
                      : ""
                  }
                  <div class="row"><span class="label">${params.destinationType === "bank" ? "Account Number" : "Wallet Address"}</span><span class="value" style="font-family:monospace;">${escapeHtml(params.accountNumber)}</span></div>
                  <div class="row"><span class="label">PedxoPay User</span><span class="value">${escapeHtml(params.userName)} · ${escapeHtml(params.userEmail)} · PDX-${params.userId}</span></div>
                  <div class="row"><span class="label">Source Wallet</span><span class="value" style="font-family:monospace;">${escapeHtml(params.sourceWalletAccount)} (${escapeHtml(params.currency)})</span></div>
                  <div class="row"><span class="label">Wallet Balance</span><span class="value">${escapeHtml(params.openingBalance)} → ${escapeHtml(params.closingBalance)}</span></div>
                  <div class="row"><span class="label">Payout Reference</span><span class="value" style="font-family:monospace; font-size:12px;">${escapeHtml(params.reference)}</span></div>
                  <div class="row" style="border-bottom:none;"><span class="label">Date &amp; Time</span><span class="value">${escapeHtml(formattedDate)}</span></div>
                  <div class="footer">&copy; ${new Date().getFullYear()} Pedxo Pay Settlement Desk</div>
                </div>
              </body>
            </html>
          `,
        }),
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const reason = `Resend API error (${response.status}): ${data?.message || JSON.stringify(data)}`;
        this.logger.warn(reason);
        return { sent: false, reason };
      }
      return { sent: true, id: data.id };
    } catch (err: any) {
      this.logger.warn(`Failed to send withdrawal alert email: ${err?.message || err}`);
      return { sent: false, reason: err?.message };
    }
  }
}
