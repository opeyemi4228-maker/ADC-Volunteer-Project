import { one, run, nowIso } from "./db.js";
import { hashPassword, verifyPassword } from "./crypto.js";

/**
 * Volunteer passcodes.
 *
 * A member proves their phone once with a text code, then chooses five
 * digits. After that they sign in with phone number + passcode: no text, no
 * waiting. Three wrong passcodes lock the account for an hour; resetting the
 * passcode with a fresh text code unlocks it at once (the code proves they
 * hold the phone).
 *
 * The passcode is stored like a password (scrypt with a salt), never as text.
 */

export { PASSCODE_LENGTH, MAX_TRIES, LOCK_MINUTES, passcodeProblem, lockWords } from "./passcode-rules.js";
import { MAX_TRIES, LOCK_MINUTES } from "./passcode-rules.js";

/** Seconds the account is still locked for, or 0. */
export async function lockedFor(userId) {
  const row = await one(
    "SELECT GREATEST(0, CEIL(EXTRACT(EPOCH FROM (passcode_locked_until - now()))))::int AS s FROM users WHERE id = :id AND passcode_locked_until IS NOT NULL",
    { id: userId },
  );
  return row?.s ?? 0;
}

/**
 * Checks a passcode for an account that has one.
 *   { ok: true }
 *   { ok: false, locked: seconds }      locked now (before or because of this try)
 *   { ok: false, left: n }              wrong, n tries left before the lock
 */
export async function checkPasscode(user, code) {
  const wait = await lockedFor(user.id);
  if (wait > 0) return { ok: false, locked: wait };

  const right = /^\d+$/.test(String(code ?? "")) && verifyPassword(String(code), user.passcode_hash);
  if (right) {
    await run("UPDATE users SET passcode_fails = 0, passcode_locked_until = NULL, last_signin_at = :now WHERE id = :id", { id: user.id, now: nowIso() });
    return { ok: true };
  }

  // One statement, so two quick wrong tries can't both see "two left".
  const after = await one(
    `UPDATE users SET
       passcode_fails = CASE WHEN passcode_fails + 1 >= :max THEN 0 ELSE passcode_fails + 1 END,
       passcode_locked_until = CASE WHEN passcode_fails + 1 >= :max THEN now() + make_interval(mins => :mins) ELSE passcode_locked_until END
     WHERE id = :id
     RETURNING passcode_fails AS fails, passcode_locked_until IS NOT NULL AND passcode_locked_until > now() AS locked`,
    { id: user.id, max: MAX_TRIES, mins: LOCK_MINUTES },
  );
  if (after?.locked) return { ok: false, locked: LOCK_MINUTES * 60 };
  return { ok: false, left: MAX_TRIES - (after?.fails ?? 0) };
}

/** Saves a new passcode and clears any lock. */
export async function setPasscode(userId, code) {
  await run(
    "UPDATE users SET passcode_hash = :h, passcode_set_at = :now, passcode_fails = 0, passcode_locked_until = NULL WHERE id = :id",
    { h: hashPassword(String(code)), now: nowIso(), id: userId },
  );
}
