import { one, all, scalar } from "@/lib/db";
import { blind, open } from "@/lib/crypto";
import { volunteerByPhone, createVolunteerAccount } from "@/lib/registration";
import { requestOtp, verifyOtp, startUserSession, pendingUser, completeUserSession, clientIp } from "@/lib/auth";
import { checkPasscode, setPasscode, passcodeProblem, lockedFor, lockWords, MAX_TRIES } from "@/lib/passcode";
import { normalizePhone, normalizeEmail, formatPhone } from "@/lib/validate";
import { getLang } from "@/lib/i18n/server";
import { audit } from "@/lib/audit";
import { ok, fail, body } from "@/lib/http";
import { captchaDenied } from "@/lib/captcha";
import { SIGN_IN_OPEN } from "@/lib/features";

/**
 * Member (volunteer) sign-in: phone number + a 5-digit passcode.
 *
 *   POST { phone }               → { next: "passcode" } when they have one,
 *                                  else a text code goes out: { next: "code", reason: "setup" }
 *   POST { phone, passcode }     → { done: true }, or a wrong/locked answer
 *   POST { phone, forgot: true } → a text code to reset it: { next: "code", reason: "reset" }
 *   POST { phone, code }         → the text code proves the phone: { next: "create" }
 *   POST { newPasscode }         → saves the passcode and signs them in: { done: true }
 *
 * Anyone registered can sign in, verified or not. Three wrong passcodes lock
 * the account for an hour; a reset by text code unlocks it. Members who
 * joined by USSD, WhatsApp or a field agent have no account yet: it is
 * created the first time they prove the number with a code.
 */
const MEMBER_PURPOSE = "member_signin";

async function memberByPhone(phone) {
  const user = await one("SELECT * FROM users WHERE phone_hash = :h", { h: blind(phone) });
  const roles = user ? (await all("SELECT role FROM role_assignments WHERE user_id = :u", { u: user.id })).map((r) => r.role) : [];
  if (user && roles.includes("volunteer")) return user.active ? { user, roles } : null;
  const volunteer = await volunteerByPhone(phone);
  if (!volunteer) return null;
  return { user: user?.active ? user : null, roles, volunteer };
}

const lockedReply = (seconds) => fail(
  423,
  `Too many wrong passcodes. Your account is locked for ${lockWords(seconds)}. Reset your passcode with a text code to unlock it now.`,
  { locked: seconds },
);

export async function POST(request) {
  if (!SIGN_IN_OPEN) return fail(403, "Volunteer sign-in is not open yet.");
  const input = await body(request);
  const ip = await clientIp();

  // Last step: a new passcode, for the person who just proved their phone.
  if (input.newPasscode !== undefined) {
    const pending = await pendingUser();
    if (!pending) return fail(401, "Your session timed out. Start again.", { restart: true });
    const roles = (await all("SELECT role FROM role_assignments WHERE user_id = :u", { u: pending.user.id })).map((r) => r.role);
    if (!roles.length || roles.some((r) => r !== "volunteer")) return fail(403, "Use coordinator sign in with your password.", { coordinator: true });
    const problem = passcodeProblem(input.newPasscode, pending.phone);
    if (problem) return fail(422, problem);
    const first = !pending.user.passcode_hash;
    await setPasscode(pending.user.id, input.newPasscode);
    await completeUserSession();
    await audit({ id: pending.user.id, name: pending.user.name }, first ? "passcode_set" : "passcode_reset", "user", pending.user.id, null, ip);
    await audit({ id: pending.user.id, name: pending.user.name }, "signin", "user", pending.user.id, { method: first ? "passcode_setup" : "passcode_reset" }, ip);
    return ok({ done: true });
  }

  const recent = await scalar(`SELECT COUNT(*) FROM audit_log WHERE action = 'signin_failed' AND ip = :ip AND "timestamp" > now() - interval '15 minutes'`, { ip });
  if (recent >= 10 && ip !== "local") return fail(429, "Too many attempts. Wait 15 minutes and try again.");

  const phone = normalizePhone(input.phone);
  if (!phone) return fail(422, "Enter the Nigerian mobile number you registered with, e.g. 0803 123 4567.");
  // Steps that send a text or reveal whether a number is registered need the bot check.
  if (!input.code && input.passcode === undefined) {
    const denied = await captchaDenied(request, "member_signin", ip);
    if (denied) return denied;
  }

  const member = await memberByPhone(phone);
  // The Super Admin and coordinators who are not volunteers have no member
  // record: send them to the password sign-in rather than "not registered".
  if (!member && await one(
    "SELECT 1 AS x FROM users u JOIN role_assignments r ON r.user_id = u.id WHERE u.phone_hash = :h AND u.active = 1 AND r.role <> 'volunteer' LIMIT 1",
    { h: blind(phone) },
  )) {
    return fail(403, "This number belongs to a campaign coordinator account. Use coordinator sign in with your password.", { coordinator: true });
  }
  if (!member) {
    await audit(null, "signin_failed", "user", null, { login: "member_phone" }, ip);
    return fail(404, "We couldn't find a member registered with this phone number. Check the number you used when you registered.");
  }
  // Coordinators who are also members keep their password for their coordinator tools.
  if (member.roles.some((r) => r !== "volunteer")) {
    return fail(403, "This number belongs to a campaign coordinator account. Use coordinator sign in with your password.", { coordinator: true });
  }

  const display = formatPhone(phone);
  const masked = `…${phone.slice(-4)}`;
  const hasPasscode = Boolean(member.user?.passcode_hash);

  const sendCode = async (reason) => {
    const sent = await requestOtp(phone, MEMBER_PURPOSE, await getLang());
    if (!sent.ok) return fail(sent.status ?? 429, sent.error, { retryAfter: sent.retryAfter });
    return ok({ next: "code", reason, display, masked, retryAfter: sent.retryAfter });
  };

  // Phone number entered.
  if (!input.code && input.passcode === undefined && !input.forgot) {
    if (hasPasscode) return ok({ next: "passcode", display, masked, locked: await lockedFor(member.user.id) });
    return sendCode("setup");
  }

  // "Forgot passcode": a text code, then a new passcode.
  if (input.forgot) return sendCode(hasPasscode ? "reset" : "setup");

  // Passcode typed.
  if (input.passcode !== undefined) {
    if (!hasPasscode) return fail(409, "You haven't set a passcode yet. We'll text you a code to set one.", { setup: true });
    const result = await checkPasscode(member.user, input.passcode);
    if (!result.ok) {
      await audit(null, "signin_failed", "user", member.user.id, { login: "member_passcode", locked: Boolean(result.locked) }, ip);
      if (result.locked) return lockedReply(result.locked);
      return fail(401, result.left === 1
        ? "Wrong passcode. You have 1 try left before your account is locked for 1 hour."
        : `Wrong passcode. You have ${result.left} tries left before your account is locked for 1 hour.`, { left: result.left, max: MAX_TRIES });
    }
    await startUserSession(member.user.id, { mfa: true });
    await audit({ id: member.user.id, name: member.user.name }, "signin", "user", member.user.id, { method: "passcode" }, ip);
    return ok({ done: true });
  }

  // Text code typed: the phone is proven. Next they choose a passcode.
  const result = await verifyOtp(phone, input.code, MEMBER_PURPOSE);
  if (!result.ok) {
    await audit(null, "signin_failed", "user", member.user?.id ?? null, { login: "member_otp" }, ip);
    return fail(400, result.error, { expired: result.expired });
  }

  let userId = member.user?.id;
  if (!userId) {
    const v = member.volunteer;
    const name = `${v.first_name} ${v.surname}`.trim();
    // Keep their email on the account only if no other account already uses it.
    const email = normalizeEmail(open(v.email_enc));
    const taken = email && await one("SELECT 1 FROM users WHERE email_hash = :h", { h: blind(email) });
    userId = await createVolunteerAccount(v.id, { name, phone, email: taken ? null : email });
  }
  // A short "phone proven, passcode not chosen yet" session: it opens nothing
  // but the next step.
  await startUserSession(userId, { mfa: false });
  return ok({ next: "create", reason: hasPasscode ? "reset" : "setup" });
}
