import { timingSafeEqual } from "node:crypto";

import { recordDelivery } from "@/lib/notify";

/**
 * POST /api/v1/sms/delivery?key=…: delivery reports from KudiSMS
 * (https://kudisms.net/docs/callback). The gateway accepts a text at once and
 * reports here later whether the network delivered it (DELIVRD), dropped it
 * (UNDELIVRD, e.g. Do-Not-Disturb), let it expire or rejected it. Each report
 * is saved on the text in the outbox (Workspace → Messages).
 *
 * Set SMS_WEBHOOK_KEY, then register the address with
 *   npm run sms:check -- --callback
 * KudiSMS does not sign its reports, so the key in the address is what keeps
 * strangers from writing fake ones. Without a key the route is closed on the
 * live site.
 */
const keyOk = (given, key) => {
  const a = Buffer.from(String(given ?? "")), b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
};

export async function POST(request) {
  const key = process.env.SMS_WEBHOOK_KEY;
  if (!key && process.env.NODE_ENV === "production") return Response.json({ error: "Not configured." }, { status: 403 });
  if (key && !keyOk(new URL(request.url).searchParams.get("key"), key)) return Response.json({ error: "Not allowed." }, { status: 403 });

  let body;
  try {
    const type = request.headers.get("content-type") ?? "";
    if (type.includes("json")) body = await request.json();
    else {
      const raw = await request.text();
      try { body = JSON.parse(raw); } catch { body = Object.fromEntries(new URLSearchParams(raw)); }
    }
  } catch {
    return Response.json({ error: "Unreadable report." }, { status: 400 });
  }
  // A list of reports or a single one.
  const reports = Array.isArray(body) ? body : [body];
  let matched = 0;
  for (const r of reports.slice(0, 100)) {
    const { matched: hit, report } = await recordDelivery(r);
    if (!report) continue;
    if (hit) matched++;
    const to = report.recipient ? `…${report.recipient.slice(-4)}` : "?";
    const line = `[sms] delivery report for ${to}${report.network ? ` (${report.network})` : ""}: ${report.delivery}, ${report.detail}${hit ? "" : " (no matching text)"}`;
    report.delivery === "delivered" ? console.log(line) : console.warn(line);
  }
  // Always 200 once the key is right, so the gateway does not retry forever.
  return Response.json({ ok: true, matched });
}

/** Some gateways check the address with a GET before saving it. */
export function GET(request) {
  const key = process.env.SMS_WEBHOOK_KEY;
  if (!key || !keyOk(new URL(request.url).searchParams.get("key"), key)) return new Response(null, { status: 403 });
  return Response.json({ ok: true });
}
