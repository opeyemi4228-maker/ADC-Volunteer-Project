import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A throwaway in-memory Postgres and upload folder for this run.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adc-test-"));
process.env.PGLITE_DIR = "memory://";
for (const k of ["DATABASE_URL", "DATABASE_URL_POOLED", "APP_DATABASE_URL"]) delete process.env[k];
process.env.STORAGE_DIR = path.join(dir, "uploads");
process.env.APP_SECRET = "test-secret-for-unit-tests-only";

let reg, scope, conv, db, geo;
before(async () => {
  reg = await import("../lib/registration.js");
  scope = await import("../lib/scope.js");
  conv = await import("../lib/conversation.js");
  db = await import("../lib/db.js");
  geo = await import("../lib/geo.js");
});
after(() => db.closeDb());

const volunteer = (over = {}) => ({
  about: { first_name: "Chukwuemeka", surname: "Obi", gender: "male", dob: "1992-04-17" },
  vote: { state: "FCT", lga: "FCT-002", ward: "FCT-002-09", pu: "", pu_unknown: true, pvc: "yes" },
  help: { roles: ["mobiliser"], languages: ["english"], availability: "weekends", smartphone: "yes", channel: "sms" },
  consent: { accurate: true, data: true },
  ...over,
});

test("locations must be a real INEC combination (§11)", () => {
  assert.equal(geo.checkLocation({ state: "FCT", lga: "FCT-002", ward: "FCT-002-09" }), null);
  assert.match(geo.checkLocation({ state: "LAG", lga: "FCT-002", ward: "FCT-002-09" }), /LGA/);
  assert.match(geo.checkLocation({ state: "FCT", lga: "FCT-002", ward: "FCT-003-01" }), /ward/);
  const pu = geo.wardUnits("FCT-002-09")[0].code;
  assert.equal(geo.checkLocation({ state: "FCT", lga: "FCT-002", ward: "FCT-002-09", pu }), null);
  assert.match(geo.checkLocation({ state: "FCT", lga: "FCT-002", ward: "FCT-002-01", pu }), /polling unit/);
});

test("an age is stored as its birth year, and reads back as that age", async () => {
  const made = await reg.createVolunteer(volunteer({ about: { first_name: "Tunde", surname: "Bakare", gender: "male", age: "34" } }), { phone: "+2348091110077" });
  const row = await db.one("SELECT date_of_birth FROM volunteers WHERE id = :id", { id: made.id });
  assert.equal(String(row.date_of_birth).slice(0, 10), `${new Date().getFullYear() - 34}-01-01`);
  const { ageOn } = await import("../lib/validate.js");
  assert.equal(ageOn(String(row.date_of_birth).slice(0, 10)), 34);
});

test("under-18s are blocked and every step validates (§6, §11)", async () => {
  const young = volunteer({ about: { first_name: "Ada", surname: "Eze", gender: "female", dob: `${new Date().getFullYear() - 16}-01-01` } });
  assert.match((await reg.validateVolunteer(young))["about.age"], /18 or older/);
  // Age is what the forms ask for now.
  const byAge = (age) => volunteer({ about: { first_name: "Ada", surname: "Eze", gender: "female", age } });
  assert.match((await reg.validateVolunteer(byAge("17")))["about.age"], /18 or older/);
  assert.match((await reg.validateVolunteer(byAge("abc")))["about.age"], /age in years/);
  assert.match((await reg.validateVolunteer(byAge("150")))["about.age"], /Check your age/);
  assert.equal((await reg.validateVolunteer(byAge("18"), { channel: "ussd" }))["about.age"], undefined);
  assert.deepEqual(await reg.validateVolunteer(volunteer(), { channel: "ussd" }), {});
  // The website asks for the phone in step 1 (no code any more).
  assert.match((await reg.validateVolunteer(volunteer()))["about.phone"], /Nigerian mobile number/);
  const web = volunteer({ bank: { accounts: [{ bank: "ZENITH BANK", number: "2087654321", name: "Chukwuemeka Obi" }] } });
  web.about = { ...web.about, phone: "0809 111 0099" };
  // No password: members sign in with a one-time code sent to this phone.
  assert.deepEqual(await reg.validateVolunteer(web), {});
  // At most three roles.
  web.help = { ...web.help, roles: ["pu_agent", "mobiliser", "canvasser", "legal"] };
  assert.match((await reg.validateVolunteer(web))["help.roles"], /up to 3/);
});

test("exact phone match blocks; similar name + same DOB + same ward is flagged (§11)", async () => {
  const a = await reg.createVolunteer(volunteer(), { phone: "+2348091110001" });
  assert.ok(a.publicId.startsWith("ADC-M-37-"));
  const again = await reg.createVolunteer(volunteer(), { phone: "+2348091110001" });
  assert.ok(again.duplicatePhone);
  const b = await reg.createVolunteer(volunteer({ about: { first_name: "Chukwuemeka", surname: "Obih", gender: "male", dob: "1992-04-17" } }), { phone: "+2348091110002" });
  const flags = await db.all("SELECT * FROM duplicate_flags WHERE entity_id = :id", { id: b.id });
  assert.equal(flags.length, 1);
  assert.equal(flags[0].other_id, a.id);
});

test("the website asks for exactly one bank account", async () => {
  const web = (accounts) => volunteer({ about: { first_name: "Ada", surname: "Eze", gender: "female", dob: "1990-01-01", phone: "0809 111 0098" }, bank: { accounts } });
  const none = await reg.validateVolunteer(web(undefined));
  assert.match(none["bank.accounts.0.bank"], /Choose your bank/);
  assert.match(none["bank.accounts.0.number"], /10-digit/);
  // Other channels can't collect it, so it is optional there.
  assert.deepEqual(await reg.validateVolunteer(volunteer(), { channel: "ussd" }), {});
  // Nicknames and any letter case find the listed bank; spaces in the number are fine.
  assert.deepEqual(await reg.validateVolunteer(web([{ bank: "GUARANTY TRUST BANK", number: "012 345 6780", name: "Ada Eze" }, {}])), {});
  const short = await reg.validateVolunteer(web([{ bank: "ACCESS BANK", number: "01234", name: "Ada Eze" }]));
  assert.match(short["bank.accounts.0.number"], /10 digits/);
  // A leftover second account (e.g. an old saved draft) is ignored, never refused.
  assert.deepEqual(await reg.validateVolunteer(web([{ bank: "ACCESS BANK", number: "0691234567", name: "Ada Eze" }, { bank: "KUDA MICROFINANCE BANK" }])), {});
  assert.match((await reg.validateVolunteer(web([{ bank: "Not A Real Bank", number: "0691234567", name: "Ada Eze" }])))["bank.accounts.0.bank"], /from the list/);
  assert.deepEqual(await reg.validateVolunteer(web([{ bank: "Hometown Credit Union", other: true, number: "0691234567", name: "Ada Eze" }])), {});
});

test("one bank account is saved, sealed, and shown masked unless allowed in full", async () => {
  const v = await reg.createVolunteer(volunteer({
    about: { first_name: "Bisi", surname: "Ade", gender: "female", dob: "1991-05-05" },
    bank: { accounts: [
      { bank: "OPAY DIGITAL SERVICES LIMITED", number: "8034567012", name: "bisi  ade" },
      { bank: "ZENITH BANK", number: "2234567891", name: "Bisi Ade" },
    ] },
  }), { phone: "+2348091110021" });
  const masked = await reg.bankAccountsOf(v.id);
  assert.deepEqual(masked.map((a) => [a.slot, a.bank, a.display, a.number, a.name]), [
    [1, "OPAY DIGITAL SERVICES LIMITED", "•••• 7012", null, "BISI ADE"],
  ]);
  const full = await reg.bankAccountsOf(v.id, { full: true });
  assert.equal(full[0].number, "8034567012");
  assert.equal(full[0].display, "803 456 7012");
  assert.equal(full.length, 1, "a second account sent by an old form is not kept");
  const rows = await db.all("SELECT row_to_json(t)::text AS j FROM volunteer_bank_accounts t");
  assert.ok(!rows.some((r) => r.j.includes("8034567012") || r.j.includes("2234567891")), "account numbers are sealed");
});

test("phone numbers are never stored in clear (§15)", async () => {
  // Every row of every table, as text.
  const tables = await db.all("SELECT tablename FROM pg_tables WHERE schemaname = 'public'");
  let raw = "";
  for (const { tablename } of tables) raw += (await db.all(`SELECT row_to_json(t)::text AS j FROM "${tablename}" t`)).map((r) => r.j).join("\n");
  assert.ok(raw.includes("ADC-M-37-"), "the scan sees the volunteer rows");
  assert.ok(!raw.includes("+2348091110001"));
  assert.ok(!raw.includes("8091110001"));
});

test("a ward coordinator sees only their ward (§2, §20)", async () => {
  await reg.createVolunteer(volunteer({ vote: { state: "LAG", lga: "LAG-010", ward: geo.lgaOf("LAG-010").wards[0].code, pu_unknown: true, pvc: "yes" } }), { phone: "+2348091110003" });
  const ward = { id: "w", roles: [{ role: "ward_coordinator", area_type: "ward", area_code: "FCT-002-09" }] };
  const s = scope.scopeSql(ward, "volunteer");
  const seen = await db.all(`SELECT vote_ward_code FROM volunteers WHERE ${s.sql}`, s.params);
  assert.ok(seen.length >= 2);
  assert.ok(seen.every((r) => r.vote_ward_code === "FCT-002-09"));
  const nobody = scope.scopeSql({ roles: [] }, "volunteer");
  assert.equal(nobody.sql, "FALSE");
  const admin = scope.scopeSql({ roles: [{ role: "national_admin" }] }, "volunteer");
  assert.equal(admin.sql, "TRUE");
});

test("groups: duplicate names in the same LGA are flagged, join codes are unique", async () => {
  const group = (name, phone) => ({
    about: { name, category: "youth", operating_level: "ward", date_formed: "2025-03", size: "51-200" },
    location: { state: "FCT", lga: "FCT-002", ward: "FCT-002-09", areas: [] },
    leaders: [
      { position: "coordinator", first_name: "Abdul", surname: "Musa", phone },
      { position: "secretary", first_name: "Grace", surname: "Nwosu", phone: `${phone.slice(0, -1)}9` },
    ],
    account: { email: `${phone.slice(-4)}@example.com`, password: "kubwa-2027" },
    consent: { accurate: true, data: true },
  });
  assert.deepEqual(await reg.validateGroup(group("Kubwa Youth Vanguard", "+2348031230000")), {});
  const weak = group("Weak", "+2348031230009");
  weak.account.password = "12345678";
  assert.match((await reg.validateGroup(weak))["account.password"], /letters/);
  const g1 = await reg.createGroup(group("Kubwa Youth Vanguard", "+2348031230000"), { registrantPhone: "+2348031230000" });
  const g2 = await reg.createGroup(group("Kubwa Youths Vanguard", "+2348031230001"), { registrantPhone: "+2348031230001" });
  assert.notEqual(g1.joinCode, g2.joinCode);
  assert.match(g1.publicId, /^ADC-SG-37-\d{4}$/);
  const flags = await db.all("SELECT reason FROM duplicate_flags WHERE entity_id = :id", { id: g2.id });
  assert.ok(flags.some((f) => /Similar name/.test(f.reason)));
  const one = group("Solo", "+2348031230002");
  one.leaders = [one.leaders[0]];
  assert.match((await reg.validateGroupStep(3, one)).leaders, /other leader/);
});

test("every USSD screen fits in 160 characters (§7.1)", () => {
  const lang = "en";
  for (const s of geo.stateList) {
    for (const l of geo.stateTree(s.code).lgas) {
      const items = l.wards.map((w) => ({ value: w.code, label: w.name }));
      const first = conv.pageOf("Ward where you vote", items, 0, lang);
      for (let p = 0; p < first.pages; p += 1) assert.ok(conv.pageOf("Ward where you vote", items, p, lang).text.length <= 160, `${l.name} page ${p}`);
    }
  }
});

test("USSD registration completes and resumes after a dropped session (§7.1)", async () => {
  const phone = "+2348099990001";
  let out = await conv.openSession("ussd", phone);
  for (const input of ["1", "Ọlá", "Bello"]) out = await conv.answer("ussd", phone, input);
  // The network drops here. Redialling offers to continue.
  out = await conv.openSession("ussd", phone);
  assert.match(out.text, /Continue where I stopped/);
  for (const input of ["1", "2", "1995", "0", "0", "0", "0", "1", "3", "6", "1", "1", "0", "1", "1"]) out = await conv.answer("ussd", phone, input);
  assert.ok(out.end, out.text);
  assert.match(out.text, /Volunteer ID ADC-M-37-/);
  const v = await reg.volunteerByPhone(phone);
  assert.equal(v.registration_channel, "ussd");
  assert.equal(v.vote_ward_code, "FCT-002-09"); // option 6 in Bwari is Kubwa
});

test("membership lists: CSV with quotes and XML are read; rows without a name are skipped", async () => {
  const members = await import("../lib/members.js");
  const csv = members.parseCsv('Full Name,Phone,Gender\n"Bello, Amina",0803 222 3333,Female\nƊahiru Ƙabir,08061112222,Male\n,08000000000,\n');
  const [header, ...rows] = csv;
  const out = members.cleanRecords(rows.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]]))));
  assert.equal(out.rows.length, 2);
  assert.equal(out.skipped, 1);
  assert.equal(out.rows[0].full_name, "Bello, Amina".replace(",", ",") );
  assert.equal(out.rows[1].phone, "+2348061112222");
  const xml = members.parseXml('<?xml version="1.0"?><members><member><name>Ngozi Eze</name><phone>08031110000</phone></member><member name="Tunde Bello" phone="08031110001"/></members>');
  assert.equal(members.cleanRecords(xml).rows.length, 2);
});

test("certificates are only issued to verified volunteers, and carry a number", async () => {
  const cert = await import("../lib/certificate.js");
  const v = await db.one("SELECT id FROM volunteers LIMIT 1");
  await db.run("UPDATE volunteers SET status = 'pending' WHERE id = :id", { id: v.id });
  assert.equal(await cert.buildCertificate(v.id), null);
  await db.run("UPDATE volunteers SET status = 'verified', verified_at = now() WHERE id = :id", { id: v.id });
  const c = await cert.buildCertificate(v.id);
  assert.match(c.number, /^ADC-CERT-\d{4}-\d+$/);
  assert.equal(Buffer.from(c.bytes).subarray(0, 5).toString(), "%PDF-");
});
