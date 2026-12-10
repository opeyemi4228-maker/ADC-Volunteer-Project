/**
 * Passcode rules shared by the server (lib/passcode.js) and the sign-in page,
 * so a weak passcode is caught before it is sent. No database here.
 */

export const PASSCODE_LENGTH = 5;
export const MAX_TRIES = 3;
export const LOCK_MINUTES = 60;

const RUNS = "0123456789012345678909876543210987654321";

/** Why a new passcode can't be used, or null when it is fine. */
export function passcodeProblem(code, phone = "") {
  const c = String(code ?? "");
  if (!new RegExp(`^\\d{${PASSCODE_LENGTH}}$`).test(c)) return `Your passcode must be exactly ${PASSCODE_LENGTH} numbers.`;
  if (/^(\d)\1+$/.test(c)) return "That passcode is too easy to guess. Don't use the same number five times.";
  if (RUNS.includes(c)) return "That passcode is too easy to guess. Don't use numbers in a row like 12345.";
  const digits = String(phone).replace(/\D/g, "");
  if (digits && digits.endsWith(c)) return "Don't use the last numbers of your phone number. Choose something only you know.";
  return null;
}

/** "1 hour", "45 minutes", "1 minute": how long a lock still lasts. */
export function lockWords(seconds) {
  const m = Math.max(1, Math.ceil(seconds / 60));
  if (m >= 60) return "1 hour";
  return `${m} ${m === 1 ? "minute" : "minutes"}`;
}
