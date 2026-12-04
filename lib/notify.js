import { run, one } from "./db.js";
import { seal, blind, uuid } from "./crypto.js";
import { fill } from "./templates.js";

import { sendSms, isConsoleOnly, smsProviders, parseDeliveryReport } from "./sms.js";
import { normalizePhone } from "./validate.js";

/**
 * Outgoing SMS / WhatsApp / email. Every message is written to the outbox
 * first, then handed to the provider. SMS_PROVIDER=console (the default in
 * development) only logs it, so the whole site can be exercised without an
 * aggregator account; the outbox is visible in Workspace -> Messages.
 *
 * SMS gateways (KudiSMS, Africa's Talking, Twilio, Termii, with failover) live in
 * lib/sms.js. One-time codes can go through Twilio Verify instead: see
 * requestOtp in lib/auth.js.
 */

async function deliver(channel, to, body, code, route) {
  if (channel === "sms") return sendSms(to, body, { code, route });
  if (smsProviders()[0] === "console") {
    console.log(`[notify] ${channel} delivery simulated`);
    return { provider: "console", messageId: "console" };
  }
  throw new Error(`${channel} delivery is not configured.`);
}

/**
 * Records and sends one message. Returns { ok, provider, text }; a failed
 * send is logged and marked in the outbox, never thrown.
 */
export async function send({ channel = "sms", to, template, lang = "en", vars = {}, body, route }) {
  const text = body ?? fill(template, lang, vars);
  const id = uuid();
  // The text leaves at once; the outbox row is written while the gateway
  // answers, not before, so the database never delays a code.
  const recorded = run("INSERT INTO outbox (id, channel, to_enc, to_hash, template, body) VALUES (:id, :channel, :to_enc, :to_hash, :template, :body)", {
    id,
    channel,
    to_enc: seal(to),
    to_hash: blind(to),
    template: template ?? null,
    body: template === "otp" ? "[Authentication code redacted]" : text,
  });
  const delivering = deliver(channel, to, text, template === "otp" ? vars.code : undefined, route);
  // Neither may go unwatched: whichever fails is handled below.
  delivering.catch(() => {});
  await recorded;
  try {
    const sent = await delivering;
    await run("UPDATE outbox SET status = 'sent', message_id = :m, provider = :p, route = :r WHERE id = :id", { id, m: sent.messageId, p: sent.provider, r: sent.route ?? null });
    if (sent.provider !== "console") console.log(`[sms] ${template ?? "message"} to …${String(to).slice(-4)} accepted by ${sent.provider}${sent.route ? ` (${sent.route} route)` : ""}, id ${sent.messageId}`);
    return { ok: true, provider: sent.provider, route: sent.route ?? null, text };
  } catch (error) {
    await run("UPDATE outbox SET status = 'failed' WHERE id = :id", { id });
    console.error("[notify]", error.message);
    return { ok: false, provider: null, text };
  }
}

/** Records a code sent by Twilio Verify, so the outbox stays complete. */
export async function logVerifySend(to, verificationSid) {
  await run("INSERT INTO outbox (id, channel, to_enc, to_hash, template, body, message_id, status) VALUES (:id, 'sms', :to_enc, :to_hash, 'otp', :body, :m, 'sent')", {
    id: uuid(), to_enc: seal(to), to_hash: blind(to), body: "[Authentication code sent by Twilio Verify]", m: verificationSid,
  });
}

/**
 * The last one-time code texted to this number in the past 30 minutes: which
 * route carried it and what the network reported, or null. A resend uses it
 * to try the other route when the last code did not (yet) arrive.
 */
export async function lastCodeSend(to) {
  return one(
    `SELECT provider, route, delivery FROM outbox
      WHERE to_hash = :h AND channel = 'sms' AND template = 'otp' AND status = 'sent'
        AND created_at > now() - interval '30 minutes'
      ORDER BY created_at DESC LIMIT 1`,
    { h: blind(to) },
  );
}

/**
 * Records one delivery report from the SMS gateway on the text it is about:
 * by the gateway's message id when the report carries it, otherwise the
 * newest text to that number still waiting for a report (past two days).
 * Returns { matched, report }.
 */
export async function recordDelivery(body) {
  const report = parseDeliveryReport(body);
  if (!report) return { matched: false, report: null };
  const set = "delivery = :delivery, delivery_detail = :detail, network = :network, delivery_at = now()";
  const vals = { delivery: report.delivery, detail: report.detail, network: report.network };
  let hit = null;
  if (report.reference) {
    hit = await one(`UPDATE outbox SET ${set} WHERE id = (SELECT id FROM outbox WHERE message_id = :ref AND channel = 'sms' ORDER BY created_at DESC LIMIT 1) RETURNING id`, { ...vals, ref: report.reference });
  }
  const phone = !hit && report.recipient ? normalizePhone(report.recipient) : null;
  if (phone) {
    hit = await one(
      `UPDATE outbox SET ${set} WHERE id = (
         SELECT id FROM outbox WHERE to_hash = :h AND channel = 'sms' AND status = 'sent' AND delivery IS NULL
            AND created_at > now() - interval '2 days'
          ORDER BY created_at DESC LIMIT 1) RETURNING id`,
      { ...vals, h: blind(phone) },
    );
  }
  return { matched: Boolean(hit), report };
}

/** Codes are shown on screen and messages only recorded (development / pre-launch). */
export const isConsoleProvider = isConsoleOnly();

/* ── Email ─────────────────────────────────────────────────────────────── */

let transport = null;
async function mailer() {
  if (!process.env.SMTP_URL) return null;
  if (!transport) {
    const nodemailer = (await import("nodemailer")).default;
    transport = nodemailer.createTransport(process.env.SMTP_URL);
  }
  return transport;
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/** A plain, readable HTML email: one message, one button, no tracking. */
function emailHtml({ heading, paragraphs, button }) {
  return `<!doctype html><html><body style="margin:0;background:#f3f5f4;font-family:Arial,Helvetica,sans-serif;color:#1a1a1a">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" style="max-width:560px;background:#ffffff;border:1px solid #dfe3e1;border-radius:12px" cellpadding="0" cellspacing="0">
<tr><td style="padding:28px 28px 8px"><p style="margin:0;font-size:13px;font-weight:bold;color:#0a7338">ADC Volunteers System</p>
<h1 style="margin:10px 0 0;font-size:22px;line-height:1.3">${esc(heading)}</h1></td></tr>
<tr><td style="padding:8px 28px 8px;font-size:16px;line-height:1.55">${paragraphs.map((p) => `<p style="margin:12px 0">${esc(p)}</p>`).join("")}</td></tr>
${button ? `<tr><td style="padding:8px 28px 28px"><a href="${esc(button.href)}" style="display:inline-block;background:#0a7338;color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 20px;border-radius:8px">${esc(button.label)}</a></td></tr>` : ""}
</table>
<p style="font-size:12px;color:#5b6168;margin:16px 0 0">African Democratic Congress · You received this because this address is registered on the ADC Volunteers System.</p>
</td></tr></table></body></html>`;
}

/**
 * Sends an email through the outbox. Without SMTP_URL it is only logged
 * (development), exactly like SMS with SMS_PROVIDER=console.
 */
export async function sendEmail({ to, subject, heading, paragraphs, button, template = "email" }) {
  const text = [heading, "", ...paragraphs, ...(button ? ["", `${button.label}: ${button.href}`] : [])].join("\n");
  const id = uuid();
  await run("INSERT INTO outbox (id, channel, to_enc, to_hash, template, body) VALUES (:id, 'email', :to_enc, :to_hash, :template, :body)", {
    id, to_enc: seal(to), to_hash: blind(to), template, body: template === "password_reset" ? "[Password reset link redacted]" : `${subject}\n\n${text}`,
  });
  try {
    const t = await mailer();
    if (t) {
      const info = await t.sendMail({ from: process.env.EMAIL_FROM ?? "ADC Volunteers System <no-reply@adc.example>", to, subject, text, html: emailHtml({ heading, paragraphs, button }) });
      await run("UPDATE outbox SET status = 'sent', message_id = :m WHERE id = :id", { id, m: info.messageId ?? "smtp" });
    } else {
      if (process.env.NODE_ENV === "production") throw new Error("SMTP_URL must be configured for email delivery in production.");
      console.log("[email] delivery simulated");
      await run("UPDATE outbox SET status = 'sent', message_id = 'console' WHERE id = :id", { id });
    }
  } catch (error) {
    await run("UPDATE outbox SET status = 'failed' WHERE id = :id", { id });
    console.error("[email]", error.message);
  }
}

export const isEmailLive = Boolean(process.env.SMTP_URL);
