import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A throwaway in-memory Postgres for this run.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adc-passcode-test-"));
process.env.PGLITE_DIR = "memory://";
process.env.STORAGE_DIR = path.join(dir, "uploads");
process.env.APP_SECRET = "test-secret-for-unit-tests-only";
for (const k of ["DATABASE_URL", "DATABASE_URL_POOLED", "APP_DATABASE_URL"]) delete process.env[k];

let db, pc, crypto, area;
before(async () => {
  db = await import("../lib/db.js");
  pc = await import("../lib/passcode.js");
  crypto = await import("../lib/crypto.js");
  area = await import("../lib/area-verify.js");
});
after(() => db.closeDb());

test("a passcode is exactly five digits, and easy guesses are refused", async () => {
  const { passcodeProblem } = await import("../lib/passcode-rules.js");
  assert.equal(passcodeProblem("40719", "+2348031234567"), null);
  assert.match(passcodeProblem("4071", ""), /exactly 5/);
  assert.match(passcodeProblem("407195", ""), /exactly 5/);
  assert.match(passcodeProblem("40a19", ""), /exactly 5/);
  assert.match(passcodeProblem("77777", ""), /same number/);
  assert.match(passcodeProblem("12345", ""), /in a row/);
  assert.match(passcodeProblem("98765", ""), /in a row/);
  assert.match(passcodeProblem("34567", ""), /in a row/);
  assert.match(passcodeProblem("34567".split("").reverse().join(""), ""), /in a row/);
  assert.match(passcodeProblem("34567", "+2348031234567"), /in a row/);
  assert.match(passcodeProblem("11605", "+2348142111605"), /phone number/);
});

async function makeUser(code) {
  const id = crypto.uuid();
  await db.run("INSERT INTO users (id, name, phone_enc, phone_hash, password_hash, passcode_hash) VALUES (:id, 'Test', 'x', :h, 'none', :p)", {
    id, h: `h-${id}`, p: code ? crypto.hashPassword(code) : null,
  });
  return db.one("SELECT * FROM users WHERE id = :id", { id });
}

test("the right passcode signs in and clears earlier wrong tries", async () => {
  const user = await makeUser("40719");
  assert.deepEqual(await pc.checkPasscode(user, "11111"), { ok: false, left: 2 });
  assert.deepEqual(await pc.checkPasscode(user, "40719"), { ok: true });
  assert.equal((await db.one("SELECT passcode_fails FROM users WHERE id = :id", { id: user.id })).passcode_fails, 0);
});

test("three wrong passcodes lock the account for an hour, even for the right one", async () => {
  const user = await makeUser("40719");
  assert.deepEqual(await pc.checkPasscode(user, "00000"), { ok: false, left: 2 });
  assert.deepEqual(await pc.checkPasscode(user, "00001"), { ok: false, left: 1 });
  const third = await pc.checkPasscode(user, "00002");
  assert.equal(third.ok, false);
  assert.equal(third.locked, 3600);
  const locked = await pc.checkPasscode(user, "40719");
  assert.equal(locked.ok, false, "the right passcode is refused while locked");
  assert.ok(locked.locked > 3500 && locked.locked <= 3600);
  assert.ok(await pc.lockedFor(user.id) > 3500);
});

test("a new passcode (after a text code) unlocks the account at once", async () => {
  const user = await makeUser("40719");
  for (const c of ["00000", "00001", "00002"]) await pc.checkPasscode(user, c);
  assert.ok(await pc.lockedFor(user.id) > 0);
  await pc.setPasscode(user.id, "52816");
  assert.equal(await pc.lockedFor(user.id), 0);
  const fresh = await db.one("SELECT * FROM users WHERE id = :id", { id: user.id });
  assert.deepEqual(await pc.checkPasscode(fresh, "40719"), { ok: false, left: 2 }, "the old passcode no longer works");
  assert.deepEqual(await pc.checkPasscode(fresh, "52816"), { ok: true });
  assert.ok(!fresh.passcode_hash.includes("52816"), "stored hashed, never as text");
});

test("an area is verified in one go; duplicates, info requests and other areas are left alone", async () => {
  const add = async (ward, status = "pending", flagged = false) => {
    const id = crypto.uuid();
    await db.run(
      `INSERT INTO volunteers (id, public_id, first_name, surname, name_key, gender, date_of_birth, phone_enc, phone_hash, vote_state_code, vote_lga_code, vote_ward_code, pvc_status, status)
       VALUES (:id, :pid, 'Ada', 'Obi', 'ada obi', 'female', '1990-01-01', 'x', :h, :s, :l, :w, 'yes', :st)`,
      { id, pid: `T-${id.slice(0, 8)}`, h: `vh-${id}`, s: ward.slice(0, 3), l: ward.slice(0, 7), w: ward, st: status },
    );
    if (flagged) await db.run("INSERT INTO duplicate_flags (id, entity_type, entity_id, other_id, reason) VALUES (:f, 'volunteer', :id, 'other', 'test')", { f: crypto.uuid(), id });
    return id;
  };
  const a = await add("FCT-002-09");
  const b = await add("FCT-002-01");
  const dup = await add("FCT-002-09", "pending", true);
  const info = await add("FCT-002-09", "info_requested");
  const elsewhere = await add("FCT-003-01");
  const admin = { id: "admin", name: "Super Admin", roles: [{ role: "super_admin", area_type: "national", area_code: "NG" }], powers: ["verify"] };

  const before = await area.areaPreview(admin, "FCT-002");
  assert.equal(before.waiting, 2);
  assert.equal(before.flagged, 1);
  assert.equal(before.info, 1);

  assert.deepEqual(await area.verifyArea(admin, "FCT-002"), { verified: 2, more: false });
  const status = async (id) => (await db.one("SELECT status, verification_method FROM volunteers WHERE id = :id", { id }));
  assert.deepEqual(await status(a), { status: "verified", verification_method: "area" });
  assert.equal((await status(b)).status, "verified");
  assert.equal((await status(dup)).status, "pending");
  assert.equal((await status(info)).status, "info_requested");
  assert.equal((await status(elsewhere)).status, "pending");

  const ward = { id: "w", name: "Ward coordinator", roles: [{ role: "ward_coordinator", area_type: "ward", area_code: "FCT-002-09" }], powers: ["verify"] };
  assert.match((await area.verifyArea(ward, "FCT-003")).error, /outside/);
});

test("automatic verification: the ward, LGA or state rule is found for a new registration", async () => {
  const admin = { id: "admin", name: "Super Admin", roles: [{ role: "super_admin", area_type: "national", area_code: "NG" }], powers: ["verify"] };
  await area.setAutoVerify(admin, "FCT-002", true);
  assert.equal((await area.autoVerifierFor({ state: "FCT", lga: "FCT-002", ward: "FCT-002-09" })).by, "admin");
  assert.equal(await area.autoVerifierFor({ state: "FCT", lga: "FCT-003", ward: "FCT-003-01" }), null);
  assert.deepEqual((await area.autoAreas(admin)).map((x) => x.code), ["FCT-002"]);
  await area.setAutoVerify(admin, "FCT-002", false);
  assert.equal(await area.autoVerifierFor({ state: "FCT", lga: "FCT-002", ward: "FCT-002-09" }), null);
});
