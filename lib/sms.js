/**
 * SMS gateways and one-time-code delivery.
 *
 * Two independent settings:
 *
 *   OTP_PROVIDER  how sign-in and registration codes are sent.
 *                 "twilio_verify": Twilio Verify sends and checks the code
 *                 from Twilio's own pre-registered senders (no Nigerian sender
 *                 ID to register, DND handled, SMS-pumping fraud blocked).
 *                 "sms" (default): we make the code and send it through
 *                 SMS_PROVIDER like any other message.
 *                 If Twilio Verify is down, codes fall back to SMS_PROVIDER.
 *
 *   SMS_PROVIDER  every other text (and the fallback for codes). A comma list
 *                 is tried in order, e.g. "africastalking,termii".
 *                 console | kudisms | africastalking | twilio | termii
 *
 * Every function reads the environment when it runs and takes an optional
 * fetchImpl, so tests can exercise them without a network.
 */

const TIMEOUT = 15_000;
const list = (v) => String(v ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

export const smsProviders = (env = process.env) => (list(env.SMS_PROVIDER).length ? list(env.SMS_PROVIDER) : ["console"]);
export const otpProvider = (env = process.env) => list(env.OTP_PROVIDER)[0] ?? "sms";

/** True when nothing really leaves the building: codes are shown on screen. */
export function isConsoleOnly(env = process.env) {
  return otpProvider(env) !== "twilio_verify" && smsProviders(env)[0] === "console";
}

/**
 * What to do with a one-time code that the "console" gateway accepted. Codes
 * are never shown on screen. "show": no real sender is set up at all, so on a
 * developer's computer (never the live site) the code is printed in the
 * server terminal. "fail": a real sender is set up but could not send, so
 * nothing reached the phone and the request fails.
 */
export const consoleCodeAction = (env = process.env) => (isConsoleOnly(env) ? "show" : "fail");

const twilioAuth = (env) => {
  // An API key (SK…) is preferred; the account auth token also works.
  const user = env.TWILIO_API_KEY_SID || env.TWILIO_ACCOUNT_SID;
  const pass = env.TWILIO_API_KEY_SECRET || env.TWILIO_AUTH_TOKEN;
  if (!env.TWILIO_ACCOUNT_SID || !user || !pass) throw new Error("TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN (or an API key) must be set.");
  return `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
};

/**
 * A refusal or failure from Twilio. `code` is Twilio's error code (e.g. 60203),
 * `transient` is true when trying again shortly could work (network trouble,
 * timeouts, Twilio 5xx or its own rate limit), false when it never will.
 */
export class TwilioError extends Error {
  constructor(message, { status = 0, code = null, transient = false } = {}) {
    super(message);
    this.name = "TwilioError";
    this.status = status;
    this.code = code;
    this.transient = transient;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * What to tell the person when Twilio refuses a code, by Twilio error code.
 * Codes not listed (and transient failures) get the general "try again".
 * https://www.twilio.com/docs/api/errors
 */
const OTP_REFUSALS = {
  60200: { status: 422, error: "That number can't receive a code. Check it and try again." },
  21211: { status: 422, error: "That number can't receive a code. Check it and try again." },
  21614: { status: 422, error: "That number can't receive text messages. Use a mobile number." },
  60205: { status: 422, error: "That number can't receive text messages. Use a mobile number." },
  60203: { status: 429, error: "Too many codes were sent to this number. Wait 10 minutes, then try again." },
  60202: { status: 429, error: "Too many wrong tries. Wait 10 minutes, then ask for a new code." },
  21610: { status: 422, error: "This number has blocked our text messages. Reply START to any of our texts, or contact support." },
  60410: { status: 422, error: "We can't send a code to this number right now. Please contact support." },
  60605: { status: 422, error: "We can't send a code to this number right now. Please contact support." },
  21408: { status: 422, error: "We can't send a code to this number right now. Please contact support." },
};

/** The person-facing message for a failed code request, or null to use the general one. */
export function otpRefusal(error) {
  return (error instanceof TwilioError && !error.transient && OTP_REFUSALS[error.code]) || null;
}

async function postForm(fetchImpl, url, headers, form) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", ...headers },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

/* ── Twilio Verify (codes only) ────────────────────────────────────────── */

const VERIFY_LOCALES = new Set(["en"]); // Twilio has no Hausa, Yoruba, Igbo or Pidgin.

/** One attempt to start a verification. Throws a TwilioError on any failure. */
async function verifyStartOnce(to, lang, { env, fetchImpl }) {
  const service = env.TWILIO_VERIFY_SERVICE_SID;
  if (!service) throw new TwilioError("TWILIO_VERIFY_SERVICE_SID must be set.");
  let res, data;
  try {
    ({ res, data } = await postForm(fetchImpl, `https://verify.twilio.com/v2/Services/${service}/Verifications`, { Authorization: twilioAuth(env) }, {
      To: to,
      Channel: "sms",
      Locale: VERIFY_LOCALES.has(lang) ? lang : "en",
    }));
  } catch (error) {
    if (error instanceof TwilioError) throw error;
    throw new TwilioError(`Twilio Verify unreachable: ${error.message}`, { transient: true });
  }
  if (res.ok && data.sid) return String(data.sid);
  const code = Number(data.code) || null;
  // 5xx and Twilio's own request limit (20429) pass; 60203 (too many codes to
  // this number) is a 429 too, but waiting a second won't change it.
  const transient = res.status >= 500 || code === 20429;
  throw new TwilioError(`Twilio Verify refused to send (${res.status}${code ? ` / ${code}` : ""}): ${data.message ?? "no verification id"}`, { status: res.status, code, transient });
}

/**
 * Starts a verification; returns its SID. Twilio makes, sends and keeps the
 * code. A transient failure is tried once more after a short pause, so one
 * slow answer doesn't cost the person their code.
 */
export async function twilioVerifyStart(to, lang = "en", { env = process.env, fetchImpl = fetch, retryDelayMs = 700 } = {}) {
  try {
    return await verifyStartOnce(to, lang, { env, fetchImpl });
  } catch (error) {
    if (!(error instanceof TwilioError) || !error.transient) throw error;
    console.warn("[otp] Twilio Verify hiccup, trying once more:", error.message);
    await sleep(retryDelayMs);
    return verifyStartOnce(to, lang, { env, fetchImpl });
  }
}

/**
 * Checks a code against a verification. "approved" | "wrong" | "gone"
 * (expired, already used or too many tries: Twilio answers 404).
 * Throws when Twilio cannot be reached, so the caller does not count a try.
 */
export async function twilioVerifyCheck(verificationSid, code, { env = process.env, fetchImpl = fetch } = {}) {
  const { res, data } = await postForm(fetchImpl, `https://verify.twilio.com/v2/Services/${env.TWILIO_VERIFY_SERVICE_SID}/VerificationCheck`, { Authorization: twilioAuth(env) }, {
    VerificationSid: verificationSid,
    Code: code,
  });
  if (res.status === 404) return "gone";
  if (!res.ok) throw new Error(`Twilio Verify check failed (${res.status}): ${data.message ?? ""}`);
  return data.status === "approved" ? "approved" : "wrong";
}

/* ── Plain SMS gateways ────────────────────────────────────────────────── */

/**
 * Africa's Talking (https://developers.africastalking.com/docs/sms). The
 * sender ID must be registered on the Nigerian transactional route so DND
 * numbers receive it. Username "sandbox" uses the sandbox host.
 */
async function africastalking(to, body, { env, fetchImpl }) {
  const username = env.AT_USERNAME, apiKey = env.AT_API_KEY;
  if (!username || !apiKey) throw new Error("AT_USERNAME and AT_API_KEY must be set.");
  const host = username === "sandbox" ? "https://api.sandbox.africastalking.com" : "https://api.africastalking.com";
  const form = { username, to, message: body };
  if (env.AT_SENDER_ID) form.from = env.AT_SENDER_ID;
  const { res, data } = await postForm(fetchImpl, `${host}/version1/messaging`, { apiKey }, form);
  const r = data.SMSMessageData?.Recipients?.[0];
  // 100 Processed, 101 Sent, 102 Queued.
  if (!res.ok || !r || ![100, 101, 102].includes(Number(r.statusCode))) {
    throw new Error(`Africa's Talking rejected the message (${res.status}): ${r?.status ?? data.SMSMessageData?.Message ?? "no recipient"}`);
  }
  return String(r.messageId);
}

/** Twilio Programmable Messaging, from a Messaging Service (recommended) or a sender. */
async function twilio(to, body, { env, fetchImpl }) {
  const form = { To: to, Body: body };
  if (env.TWILIO_MESSAGING_SERVICE_SID) form.MessagingServiceSid = env.TWILIO_MESSAGING_SERVICE_SID;
  else if (env.TWILIO_FROM) form.From = env.TWILIO_FROM;
  else throw new Error("TWILIO_MESSAGING_SERVICE_SID or TWILIO_FROM must be set.");
  const { res, data } = await postForm(fetchImpl, `https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, { Authorization: twilioAuth(env) }, form);
  if (!res.ok || !data.sid) throw new Error(`Twilio rejected the message (${res.status}): ${data.message ?? "no message id"}`);
  return String(data.sid);
}

/**
 * Termii (https://developers.termii.com). The "dnd" channel is the
 * transactional route that reaches Do-Not-Disturb numbers.
 */
async function termii(to, body, { env, fetchImpl }) {
  const key = env.TERMII_API_KEY, from = env.TERMII_SENDER_ID;
  if (!key || !from) throw new Error("TERMII_API_KEY and TERMII_SENDER_ID must be set.");
  const base = (env.TERMII_BASE_URL ?? "https://v4.api.termii.com").replace(/\/+$/, "");
  const res = await fetchImpl(`${base}/api/sms/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_key: key, to: String(to).replace(/\D/g, ""), from, sms: body, type: "plain", channel: env.TERMII_CHANNEL ?? "dnd" }),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.message_id) throw new Error(`Termii rejected the message (${res.status}): ${data.message ?? "no message id"}`);
  return String(data.message_id);
}

/**
 * KudiSMS (https://kudisms.net/docs/sms). One-time codes go through /otp,
 * which fills our code into a template KudiSMS has approved; other texts go
 * through /corporate, the transactional route. Both need an approved
 * Corporate sender ID. Only error_code "000" means it was accepted.
 *
 * "Accepted" is not "delivered": a network can still drop the text (DND,
 * sender ID not registered with it). KudiSMS reports that later to our
 * delivery webhook (app/api/v1/sms/delivery). `route` asks for one route
 * first ("otp" or "corporate"): a resend after an undelivered code goes the
 * other way, so one silently failing route never leaves a person without it.
 */
async function kudisms(to, body, { env, fetchImpl, code, route }) {
  const token = env.KUDISMS_API_KEY, senderID = env.KUDISMS_SENDER_ID;
  if (!token || !senderID) throw new Error("KUDISMS_API_KEY and KUDISMS_SENDER_ID must be set.");
  const recipients = String(to).replace(/\D/g, "");
  const corporate = async () => ({ id: await kudismsPost(fetchImpl, "corporate", { token, senderID, recipients, message: body }), route: "corporate" });
  if (!code) return corporate();

  const appnamecode = env.KUDISMS_APPNAME_CODE, templatecode = env.KUDISMS_TEMPLATE_CODE;
  if (!appnamecode || !templatecode) {
    console.error("[sms] KUDISMS_APPNAME_CODE or KUDISMS_TEMPLATE_CODE is not set; sending the code by the corporate route.");
    return corporate();
  }
  const viaOtp = async () => ({ id: await kudismsPost(fetchImpl, "otp", { token, senderID, recipients, otp: code, appnamecode, templatecode }), route: "otp" });
  // Each route covers for the other: if the first refuses, the code goes the
  // other way at once; if it is merely slow, the other route starts too after
  // a few seconds and whichever accepts first wins (same code, so a rare
  // second text is harmless). A person never waits out a 15 s timeout.
  const [first, second] = route === "corporate" ? [corporate, viaOtp] : [viaOtp, corporate];
  const hedgeMs = Number.isFinite(Number(env.KUDISMS_HEDGE_MS)) && env.KUDISMS_HEDGE_MS ? Number(env.KUDISMS_HEDGE_MS) : HEDGE_MS;
  return firstToAccept(first, second, hedgeMs, route === "corporate" ? "corporate" : "OTP");
}

/** How long a code waits on its first route before the other route starts as well. */
const HEDGE_MS = 4000;

/**
 * Runs `first`; starts `second` as soon as `first` fails, or after `hedgeMs`
 * if `first` has not answered by then. Resolves with the first success;
 * rejects with the last error only when both have failed.
 */
function firstToAccept(first, second, hedgeMs, firstName) {
  return new Promise((resolve, reject) => {
    let done = false, pending = 0, secondStarted = false, timer = null;
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); fn(v); };
    const watch = (p, isFirst) => {
      pending++;
      p.then((v) => finish(resolve, v), (error) => {
        pending--;
        if (done) return;
        if (isFirst && !secondStarted) {
          console.error(`[sms] KudiSMS ${firstName} route failed, trying the other route:`, error.message);
          startSecond();
        } else if (pending === 0) finish(reject, error);
        else console.error("[sms] KudiSMS route failed, waiting on the other:", error.message);
      });
    };
    const startSecond = () => {
      if (secondStarted || done) return;
      secondStarted = true;
      clearTimeout(timer);
      watch(Promise.resolve().then(second), false);
    };
    watch(Promise.resolve().then(first), true);
    if (!done && !secondStarted) {
      timer = setTimeout(() => {
        if (!done) console.warn(`[sms] KudiSMS ${firstName} route slow after ${hedgeMs} ms, sending by the other route as well.`);
        startSecond();
      }, hedgeMs);
    }
  });
}

async function kudismsPost(fetchImpl, path, form) {
  // Multipart, as in their docs: a urlencoded body is answered "missing parameters".
  const multipart = new FormData();
  for (const [k, v] of Object.entries(form)) multipart.append(k, v);
  const res = await fetchImpl(`https://my.kudisms.net/api/${path}`, { method: "POST", body: multipart, signal: AbortSignal.timeout(TIMEOUT) });
  const data = (await res.json().catch(() => null)) ?? {};
  if (!res.ok || data.error_code !== "000") {
    throw new Error(`KudiSMS rejected the message (${res.status}${data.error_code ? ` / ${data.error_code}` : ""}): ${data.msg ?? "no reason given"}`);
  }
  // data is "234…|message-id", or a list holding one such string.
  const first = Array.isArray(data.data) ? data.data[0] : data.data;
  return String(first ?? "").split("|")[1] || "kudisms";
}

const GATEWAYS = { kudisms, africastalking, twilio, termii };
export const SMS_GATEWAYS = ["console", ...Object.keys(GATEWAYS)];

/**
 * Sends one SMS, trying each SMS_PROVIDER in order until one accepts it.
 * `code` is the one-time code in `body`, for gateways with their own OTP route;
 * `route` is the route to try first where a gateway has two (KudiSMS).
 * Returns { provider, messageId, route? }; throws only when every gateway failed.
 */
export async function sendSms(to, body, { env = process.env, fetchImpl = fetch, code, route } = {}) {
  const errors = [];
  for (const name of smsProviders(env)) {
    if (name === "console") return { provider: "console", messageId: "console" };
    const gateway = GATEWAYS[name];
    if (!gateway) { errors.push(`"${name}" is not a known SMS provider`); continue; }
    try {
      const sent = await gateway(to, body, { env, fetchImpl, code, route });
      return typeof sent === "string" ? { provider: name, messageId: sent } : { provider: name, messageId: sent.id, route: sent.route };
    } catch (error) {
      errors.push(error.message);
      console.error(`[sms] ${name} failed, trying the next provider:`, error.message);
    }
  }
  throw new Error(errors.join(" | ") || "No SMS provider configured.");
}

/* ── Delivery reports ──────────────────────────────────────────────────── */

/** What each KudiSMS delivery code means, in plain words for the outbox. */
const KUDI_DELIVERY = {
  "000": "Delivered",
  99: "Not delivered: the number is on Do-Not-Disturb",
  100: "Not delivered by the network",
  101: "Expired: the network could not reach the phone in time",
  102: "Rejected by the network (often a sender ID not registered with it)",
  150: "Sent; the network gave no clear delivery status",
};

/**
 * Reads one KudiSMS delivery report (https://kudisms.net/docs/callback):
 *   { status: "DELIVRD", api_reference, data: { code, recipient, network, description, time } }
 * Returns { delivery, code, detail, recipient, network, reference } or null
 * when the body is not a delivery report. `delivery` is one of delivered,
 * undelivered, expired, rejected, unknown.
 */
export function parseDeliveryReport(body) {
  if (!body || typeof body !== "object") return null;
  const d = body.data && typeof body.data === "object" ? body.data : {};
  const raw = String(body.status ?? d.status ?? "").toUpperCase();
  if (!raw) return null;
  const delivery = { DELIVRD: "delivered", DELIVERED: "delivered", UNDELIVRD: "undelivered", UNDELIVERED: "undelivered", EXPIRED: "expired", REJECTD: "rejected", REJECTED: "rejected" }[raw] ?? "unknown";
  const code = String(d.code ?? body.code ?? "").trim() || null;
  const known = code != null ? KUDI_DELIVERY[code] ?? KUDI_DELIVERY[Number(code)] : null;
  const detail = known ?? (String(d.description ?? body.description ?? "").trim() || raw);
  const recipient = String(d.recipient ?? body.recipient ?? body.recipients ?? "").replace(/\D/g, "") || null;
  const reference = String(body.api_reference ?? body.message_id ?? d.message_id ?? body.messageId ?? body.id ?? "").trim() || null;
  return { delivery, code, detail, recipient, network: String(d.network ?? body.network ?? "").trim() || null, reference };
}
