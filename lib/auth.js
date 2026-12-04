import { cache } from "react";
import { cookies, headers } from "next/headers";

import { all, one, run, nowIso, getSetting } from "./db.js";
import { seal, open, blind, token, uuid, hashCode, otpCode } from "./crypto.js";
import { send, logVerifySend, lastCodeSend } from "./notify.js";
import { otpProvider, twilioVerifyStart, consoleCodeAction, otpRefusal } from "./sms.js";
import { VERIFY_PREFIX } from "./otp.js";
import { takeRateLimit } from "./rate-limit.js";
import { powersFor, widgetsFor } from "./scope.js";
import { resolveAccess } from "./positions.js";

/**
 * Sessions, one-time codes and the signed-in viewer.
 *
 * Two kinds of session:
 *   registrant  anyone who proved a phone number by OTP; can resume a draft,
 *               see and change their own records, and nothing else
 *   user        a coordinator account; password + OTP (two factors, spec §15)
 */

const REG_COOKIE = "adc_reg";
const USER_COOKIE = "adc_session";
const OTP_TTL_MIN = 10;
// A resend goes by the other route (see requestOtp), so a stuck text is
// worked around after 30 s rather than a full minute.
const OTP_RESEND_SECONDS = 30;
const OTP_MAX_SENDS_PER_HOUR = 5;
const OTP_MAX_SENDS_PER_IP_HOUR = 20;

const minutesFromNow = (m) => new Date(Date.now() + m * 60_000).toISOString().replace("T", " ").slice(0, 19);

export async function clientIp() {
  const h = await headers();
  return (h.get("x-forwarded-for") ?? "").split(",")[0].trim() || h.get("x-real-ip") || "local";
}

/* ── One-time codes ────────────────────────────────────────────────────── */

/**
 * Sends a code. Rate limits: one per 30 s, five per hour per number, and 20
 * per hour per IP address (a device that is cycling through numbers).
 */
export async function requestOtp(phone, purpose, lang = "en") {
  const phoneHash = blind(phone);
  const ip = await clientIp();

  // The read-only checks go to the database together, not one after another:
  // every round trip here is time before the text leaves.
  const [last, sendCount, lastText] = await Promise.all([
    one("SELECT created_at FROM otp_codes WHERE phone_hash = :h ORDER BY created_at DESC LIMIT 1", { h: phoneHash }),
    one("SELECT COUNT(*) n FROM otp_codes WHERE phone_hash = :h AND created_at > :t", { h: phoneHash, t: minutesFromNow(-60) }),
    lastCodeSend(phone),
  ]);
  if (last) {
    const wait = OTP_RESEND_SECONDS - (Date.now() - Date.parse(`${last.created_at}Z`)) / 1000;
    if (wait > 0) return { ok: false, retryAfter: Math.ceil(wait), error: `Please wait ${Math.ceil(wait)} seconds before asking for a new code.` };
  }
  if (sendCount.n >= OTP_MAX_SENDS_PER_HOUR) return { ok: false, error: "Too many codes sent to this number. Try again in an hour." };
  // Per device: a shared counter (one keyed row), not a count over every code
  // sent, so the check stays instant however many codes go out.
  if (ip !== "local" && !(await takeRateLimit("otp-ip", ip, OTP_MAX_SENDS_PER_IP_HOUR, 3600))) {
    return { ok: false, error: "Too many codes requested from this device. Try again later." };
  }

  // Twilio Verify makes and keeps the code; we store its verification id in
  // place of the code hash. If Verify is down, we make the code ourselves and
  // send it through SMS_PROVIDER.
  let codeHash = null, code = null;
  if (otpProvider() === "twilio_verify") {
    try {
      const sid = await twilioVerifyStart(phone, lang);
      codeHash = `${VERIFY_PREFIX}${sid}`;
      await logVerifySend(phone, sid);
    } catch (error) {
      // A definite refusal (bad number, too many codes, blocked) won't go any
      // better through another gateway: say what's wrong instead.
      const refusal = otpRefusal(error);
      if (refusal) {
        console.warn("[otp] Twilio Verify refused:", error.message);
        return { ok: false, ...refusal };
      }
      console.error("[otp] Twilio Verify failed, falling back to SMS:", error.message);
    }
  }
  if (!codeHash) {
    code = otpCode();
    codeHash = hashCode(code);
  }

  const id = uuid();
  // Older codes are retired, then this one saved: in order, but alongside the
  // text going out (the database answers in milliseconds, the phone network
  // in seconds, so the row is always there before the code can be typed).
  const store = (async () => {
    await run("UPDATE otp_codes SET used_at = :now WHERE phone_hash = :h AND used_at IS NULL", { h: phoneHash, now: nowIso() });
    await run(
      `INSERT INTO otp_codes (id, phone_hash, purpose, code_hash, created_at, expires_at, ip)
       VALUES (:id, :h, :purpose, :code, :now, :exp, :ip)`,
      { id, h: phoneHash, purpose, code: codeHash, now: nowIso(), exp: minutesFromNow(OTP_TTL_MIN), ip },
    );
  })();

  if (!code) await store;
  if (code) {
    // A person asking again usually means the last code never arrived. Unless
    // the network reported it delivered, send this one by the other route, so
    // a route the network is silently dropping can't keep them out.
    const route = lastText?.provider === "kudisms" && lastText.delivery !== "delivered" ? (lastText.route === "corporate" ? "otp" : "corporate") : undefined;
    const [, sent] = await Promise.all([store, send({ channel: "sms", to: phone, template: "otp", lang, vars: { code }, route })]);
    // A code is never shown on screen or returned to the browser: it reaches
    // the person only by text. "console" sends nothing, so on the live site it
    // counts as a failure. On a developer's computer with no SMS sender set
    // up, the code is printed in the server's terminal, never on the page.
    const toConsole = sent.ok && sent.provider === "console";
    const devOnly = toConsole && process.env.NODE_ENV !== "production" && consoleCodeAction() === "show";
    if (!sent.ok || (toConsole && !devOnly)) {
      if (toConsole) console.error("[otp] No SMS sender delivered the code (SMS_PROVIDER is console). Set up KudiSMS.");
      // Nothing reached the phone: drop the row so the person can retry at once.
      await run("DELETE FROM otp_codes WHERE id = :id", { id });
      return { ok: false, status: 503, error: "We couldn't send the code just now. Please try again in a minute." };
    }
    if (devOnly) console.log(`[otp] Development only, no SMS sender set up: code for …${phone.slice(-4)} is ${code}`);
  }
  return { ok: true, retryAfter: OTP_RESEND_SECONDS };
}

export { verifyOtp } from "./otp.js";

/* ── Sessions ──────────────────────────────────────────────────────────── */

const cookieOptions = (days) => ({
  httpOnly: true,
  sameSite: "lax",
  secure: process.env.NODE_ENV === "production",
  path: "/",
  maxAge: days * 86400,
});

export async function startRegistrantSession(phone) {
  const id = token();
  await run(
    "INSERT INTO sessions (id, kind, phone_enc, phone_hash, mfa_ok, expires_at) VALUES (:id, 'registrant', :enc, :hash, 1, :exp)",
    { id, enc: seal(phone), hash: blind(phone), exp: minutesFromNow(60 * 24 * 30) },
  );
  (await cookies()).set(REG_COOKIE, id, cookieOptions(30));
}

/** The phone-verified person filling in a form, or null. */
export async function getRegistrant() {
  const id = (await cookies()).get(REG_COOKIE)?.value;
  if (!id) return null;
  const s = await one("SELECT * FROM sessions WHERE id = :id AND kind = 'registrant' AND expires_at > :now", { id, now: nowIso() });
  if (!s) return null;
  return { phone: open(s.phone_enc), phoneHash: s.phone_hash };
}

export async function endRegistrantSession() {
  const jar = await cookies();
  const id = jar.get(REG_COOKIE)?.value;
  if (id) await run("DELETE FROM sessions WHERE id = :id", { id });
  jar.delete(REG_COOKIE);
}

/** Step one of coordinator sign-in: password checked, OTP pending. */
export async function startUserSession(userId, { mfa = false } = {}) {
  const id = token();
  await run("INSERT INTO sessions (id, kind, user_id, mfa_ok, expires_at) VALUES (:id, 'user', :u, :mfa, :exp)", {
    id,
    u: userId,
    mfa: mfa ? 1 : 0,
    exp: minutesFromNow(mfa ? 60 * 12 : 15),
  });
  (await cookies()).set(USER_COOKIE, id, cookieOptions(mfa ? 0.5 : 0.02));
  return id;
}

export async function pendingUser() {
  const id = (await cookies()).get(USER_COOKIE)?.value;
  if (!id) return null;
  const s = await one("SELECT * FROM sessions WHERE id = :id AND kind = 'user' AND mfa_ok = 0 AND expires_at > :now", { id, now: nowIso() });
  if (!s) return null;
  const user = await one("SELECT * FROM users WHERE id = :id AND active = 1", { id: s.user_id });
  return user ? { session: s, user, phone: open(user.phone_enc) } : null;
}

export async function completeUserSession() {
  const jar = await cookies();
  const id = jar.get(USER_COOKIE)?.value;
  const s = await one("SELECT * FROM sessions WHERE id = :id AND kind = 'user'", { id });
  if (!s) return false;
  await run("DELETE FROM sessions WHERE id = :id", { id });
  await run("UPDATE users SET last_signin_at = :now WHERE id = :u", { u: s.user_id, now: nowIso() });
  await startUserSession(s.user_id, { mfa: true });
  return true;
}

export async function endUserSession() {
  const jar = await cookies();
  const id = jar.get(USER_COOKIE)?.value;
  if (id) await run("DELETE FROM sessions WHERE id = :id", { id });
  jar.delete(USER_COOKIE);
}

/**
 * The signed-in coordinator with their roles and powers, or null.
 * Plain data only, so it can be handed to client components.
 */
/**
 * The signed-in coordinator: session, account and roles in one query, and
 * looked up once per request however many layouts and pages ask for it.
 */
export const getViewer = cache(async () => {
  const id = (await cookies()).get(USER_COOKIE)?.value;
  if (!id) return null;
  const user = await one(
    `SELECT u.id, u.name, u.phone_enc,
       COALESCE((SELECT json_agg(json_build_object('role', r.role, 'area_type', r.area_type, 'area_code', r.area_code))
                 FROM role_assignments r WHERE r.user_id = u.id), '[]') AS roles
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = :id AND s.kind = 'user' AND s.mfa_ok = 1 AND s.expires_at > now() AND u.active = 1`,
    { id },
  );
  if (!user) return null;
  const roles = JSON.parse(user.roles);
  // What each coordinator position can open, as set by the Super Admin.
  const access = resolveAccess(await getSetting("position_access", {}));
  return { id: user.id, name: user.name, phone: open(user.phone_enc), roles, powers: powersFor(roles, access), widgets: widgetsFor(roles, access) };
});

export function can(viewer, power) {
  return Boolean(viewer?.powers?.includes(power));
}
