import fs from "node:fs";
import path from "node:path";
import { PDFDocument, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";

import { all, one } from "./db.js";
import { open } from "./crypto.js";
import { placeLabel, areaName } from "./geo.js";
import { formatPhone, ageOn, SOCIAL_NETWORKS } from "./validate.js";
import { bankAccountsOf } from "./registration.js";
import { portrait } from "./certificate.js";
import {
  GENDERS, PVC_STATUS, VOLUNTEER_STATUS, AVAILABILITY, CONTACT_CHANNELS, REGISTRATION_CHANNELS, VOLUNTEER_ROLES,
  LANGUAGES, GROUP_CATEGORIES, OPERATING_LEVELS, LEADER_POSITIONS, ACTIVITY_TYPES, labelOf,
} from "./options.js";

/**
 * "Download my data": a copy of everything the system holds about a person
 * (the right of access, Nigeria Data Protection Act 2023, s. 34), as a
 * branded PDF anyone can open, read and print, in plain words, never codes.
 *
 * Who may ask is decided by the route (app/api/v1/me/data): each person only
 * ever gets the data for their own phone number.
 */

/* ── Collecting ────────────────────────────────────────────────────────── */

const CONSENTS = {
  accuracy: "The details I gave are true and complete",
  data: "ADC may keep and use my details to organise volunteers",
  messaging: "ADC may send me updates and campaign messages",
};
const REVIEW = { submitted: "Waiting for review", pending: "Waiting for review", approved: "Accepted", rejected: "Not accepted" };
const REQUESTS = { delete: "Delete my data", deletion: "Delete my data", access: "Copy of my data", correction: "Correct my data" };
const REQUEST_STATUS = { open: "Received", pending: "Received", in_progress: "Being handled", done: "Completed", completed: "Completed", rejected: "Declined" };

const yesNo = (b) => (b == null ? null : b ? "Yes" : "No");
const nice = (s) => (s ? String(s).replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()) : null);
const many = (list, options) => list.map((x) => labelOf(options, x)).join(", ");

/** Everything held about this phone number, labelled for a person to read. */
export async function collectMyData({ phone, phoneHash }) {
  const v = await one("SELECT * FROM volunteers WHERE phone_hash = :h", { h: phoneHash });

  const groupRows = await all(
    `SELECT DISTINCT g.* FROM support_groups g LEFT JOIN group_leaders l ON l.group_id = g.id
      WHERE g.registrant_hash = :h OR l.phone_hash = :h ORDER BY g.created_at`,
    { h: phoneHash },
  );
  const groups = await Promise.all(groupRows.map(async (g) => {
    const position = (await one("SELECT position FROM group_leaders WHERE group_id = :g AND phone_hash = :h", { g: g.id, h: phoneHash }))?.position;
    return {
      group_id: g.public_id, name: g.name, category: labelOf(GROUP_CATEGORIES, g.category), operating_level: labelOf(OPERATING_LEVELS, g.operating_level),
      place: placeLabel(g), status: labelOf(VOLUNTEER_STATUS, g.status), your_role: position ? labelOf(LEADER_POSITIONS, position) : "You registered this group",
      registered_at: g.created_at,
    };
  }));

  const subjects = [v?.id, ...groupRows.map((g) => g.id)].filter(Boolean);
  const consents = subjects.length
    ? (await all(
      `SELECT subject_type, consent_type, granted, notice_version, channel, captured_at, withdrawn_at FROM consents
        WHERE subject_id IN (${subjects.map((_, i) => `:s${i}`).join(",")}) ORDER BY captured_at`,
      Object.fromEntries(subjects.map((id, i) => [`s${i}`, id])),
    )).map((c) => ({
      about: c.subject_type === "volunteer" ? "Your volunteer registration" : "Your support group",
      statement: CONSENTS[c.consent_type] ?? nice(c.consent_type), agreed: yesNo(Boolean(c.granted)),
      privacy_notice_version: c.notice_version, how: labelOf(REGISTRATION_CHANNELS, c.channel), when: c.captured_at, withdrawn: c.withdrawn_at,
    }))
    : [];

  const requests = (await all("SELECT kind, status, created_at, handled_at FROM data_requests WHERE subject_hash = :h ORDER BY created_at", { h: phoneHash }))
    .map((r) => ({ request: REQUESTS[r.kind] ?? nice(r.kind), status: REQUEST_STATUS[r.status] ?? nice(r.status), made: r.created_at, handled: r.handled_at }));

  let volunteer = null;
  if (v) {
    const [roles, languages, social, banks, activities, reports, media, training, answers, messages, group] = await Promise.all([
      all("SELECT role FROM volunteer_roles WHERE volunteer_id = :id", { id: v.id }),
      all("SELECT language FROM volunteer_languages WHERE volunteer_id = :id", { id: v.id }),
      all("SELECT network, handle, url FROM social_accounts WHERE owner_type = 'volunteer' AND owner_id = :id", { id: v.id }),
      bankAccountsOf(v.id, { full: true }),
      all("SELECT title, type, date, review_status, created_at FROM activities WHERE volunteer_id = :id ORDER BY created_at DESC", { id: v.id }),
      all(`SELECT t.title, r.achieved_value, t.target_unit, r.notes, r.created_at FROM task_reports r JOIN tasks t ON t.id = r.task_id
            WHERE r.volunteer_id = :id ORDER BY r.created_at DESC`, { id: v.id }),
      all("SELECT kind, caption, event_name, moderation_status, created_at FROM media_items WHERE volunteer_id = :id ORDER BY created_at DESC", { id: v.id }),
      all(`SELECT m.title, string_agg(DISTINCT w.language, ',') AS languages, SUM(w.seconds_watched)::int AS seconds,
              bool_or(w.completed = 1) AS completed, MAX(w.last_seen_at) AS last_seen
            FROM training_views w JOIN training_modules m ON m.id = w.module_id
           WHERE w.volunteer_id = :id GROUP BY m.id, m.title ORDER BY MAX(w.last_seen_at) DESC`, { id: v.id }),
      all(`SELECT m.title, r.language, r.submitted_at FROM training_responses r JOIN training_modules m ON m.id = r.module_id
            WHERE r.volunteer_id = :id ORDER BY r.submitted_at DESC`, { id: v.id }),
      all(`SELECT m.channel, m.subject, m.body, COALESCE(m.sent_at, m.created_at) AS sent FROM message_recipients r JOIN messages m ON m.id = r.message_id
            WHERE r.volunteer_id = :id ORDER BY COALESCE(m.sent_at, m.created_at) DESC LIMIT 100`, { id: v.id }),
      v.group_id ? one("SELECT public_id, name FROM support_groups WHERE id = :id", { id: v.group_id }) : null,
    ]);
    const dob = v.date_of_birth ? String(v.date_of_birth instanceof Date ? v.date_of_birth.toISOString() : v.date_of_birth).slice(0, 10) : null;
    volunteer = {
      volunteer_id: v.public_id,
      name: [v.first_name, v.middle_name, v.surname].filter(Boolean).join(" "),
      first_name: v.first_name, middle_name: v.middle_name, surname: v.surname,
      gender: labelOf(GENDERS, v.gender),
      age: dob ? ageOn(dob) : null,
      birth_year: dob ? Number(dob.slice(0, 4)) : null,
      phone: formatPhone(open(v.phone_enc)),
      phone_confirmed: v.phone_verified_at,
      email: open(v.email_enc) || null,
      where_you_vote: placeLabel({ state_code: v.vote_state_code, lga_code: v.vote_lga_code, ward_code: v.vote_ward_code }),
      polling_unit: v.vote_pu_code ? `${areaName(v.vote_pu_code) || ""} (${v.vote_pu_code})`.trim() : null,
      where_you_live: v.res_state_code ? placeLabel({ state_code: v.res_state_code, lga_code: v.res_lga_code, ward_code: v.res_ward_code }) : null,
      voters_card: labelOf(PVC_STATUS, v.pvc_status),
      occupation: v.occupation,
      availability: v.availability ? labelOf(AVAILABILITY, v.availability) : null,
      has_smartphone: yesNo(v.has_smartphone === null || v.has_smartphone === undefined ? null : Boolean(v.has_smartphone)),
      preferred_contact: v.preferred_channel ? labelOf(CONTACT_CHANNELS, v.preferred_channel) : null,
      registered_through: labelOf(REGISTRATION_CHANNELS, v.registration_channel),
      registered_by_field_agent: v.registered_by_agent ? "Yes" : null,
      registered_at: v.created_at,
      last_updated: v.updated_at,
      status: labelOf(VOLUNTEER_STATUS, v.status),
      status_reason: v.status_reason,
      verified_at: v.verified_at,
      photo: v.photo_key ? `On file (added ${fmtDate(v.photo_updated_at ?? v.created_at)})` : "None",
      support_group: group ? `${group.name} (${group.public_id})` : null,
      roles: many(roles.map((r) => r.role), VOLUNTEER_ROLES),
      languages: many(languages.map((r) => r.language), LANGUAGES),
      social_accounts: social.map((s) => ({ network: SOCIAL_NETWORKS[s.network]?.label ?? nice(s.network), handle: s.handle, link: s.url })),
      bank_accounts: banks.map((a) => ({ bank: a.bank, account_number: a.number, account_name: a.name })),
      activities: activities.map((a) => ({ title: a.title, type: labelOf(ACTIVITY_TYPES, a.type), date: a.date, review: REVIEW[a.review_status] ?? nice(a.review_status), reported: a.created_at })),
      task_reports: reports.map((r) => ({ task: r.title, achieved: r.achieved_value == null ? null : `${r.achieved_value}${r.target_unit ? ` ${r.target_unit}` : ""}`, notes: r.notes, reported: r.created_at })),
      photos_and_videos: media.map((m) => ({ kind: nice(m.kind), about: m.caption || m.event_name || null, review: REVIEW[m.moderation_status] ?? nice(m.moderation_status), sent: m.created_at })),
      training: training.map((t) => ({ lesson: t.title, languages: many(String(t.languages ?? "").split(",").filter(Boolean), LANGUAGES), watched: minutes(t.seconds), finished: t.completed ? "Yes" : "Not yet", last_watched: t.last_seen })),
      training_answers: answers.map((a) => ({ lesson: a.title, language: labelOf(LANGUAGES, a.language), answered: a.submitted_at })),
      messages_received: messages.map((m) => ({ channel: nice(m.channel), message: clip(m.subject || m.body, 140), sent: m.sent })),
    };
  }

  return { generated_at: new Date().toISOString(), phone: formatPhone(phone), volunteer, groups, consents, requests };
}

const minutes = (s) => {
  const n = Math.round(Number(s ?? 0) / 60);
  return n < 1 ? "Under a minute" : n === 1 ? "1 minute" : `${n} minutes`;
};
const clip = (s, n) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** "8 December 2026, 14:05" in Nigerian time, from a database time or ISO string. */
export function fmtDate(value, { time = true } = {}) {
  if (!value) return "";
  let d = value instanceof Date ? value : null;
  if (!d) {
    const s = String(value);
    d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T12:00:00Z` : /[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s.replace(" ", "T") : `${s.replace(" ", "T")}Z`);
  }
  if (Number.isNaN(d.getTime())) return String(value);
  const opts = { timeZone: "Africa/Lagos", day: "numeric", month: "long", year: "numeric", ...(time && !/^\d{4}-\d{2}-\d{2}$/.test(String(value)) ? { hour: "2-digit", minute: "2-digit", hour12: false } : {}) };
  return d.toLocaleString("en-GB", opts).replace(" at ", ", ");
}

/* ── The PDF ───────────────────────────────────────────────────────────── */

const ROOT = process.cwd();
// Noto Sans cut down to the Latin letters, accents and marks English, Hausa,
// Yoruba, Igbo and Pidgin need (assets/fonts/pdf, made with fontTools from the
// full fonts): about 185 KB each instead of 630, so the PDF stays small on
// mobile data. Embedded whole, since pdf-lib's own subsetter drops glyphs.
const FONT = (w) => fs.readFileSync(path.join(ROOT, "assets", "fonts", "pdf", `NotoSans_${w}.ttf`));
const SITE = (process.env.SITE_URL ?? "http://localhost:3000").replace(/\/+$/, "");

const GREEN = rgb(0.039, 0.451, 0.22); // #0a7338
const DEEP = rgb(0.024, 0.247, 0.125); // #063f20
const ORANGE = rgb(0.957, 0.451, 0.129); // #f47321
const MINT = rgb(0.918, 0.969, 0.937); // #eaf7ef
const INK = rgb(0.102, 0.102, 0.102);
const MUTED = rgb(0.357, 0.38, 0.408);
const LINE = rgb(0.875, 0.89, 0.882);
const WHITE = rgb(1, 1, 1);

const W = 595.28, H = 841.89; // A4 portrait
const M = 48; // side margin
const TOP = H - 64; // where content starts on pages after the first
const BOTTOM = 70; // above the footer

/** The data as a branded A4 PDF: { bytes, filename }. */
export async function buildMyDataPdf(data, { photo = null } = {}) {
  const v = data.volunteer;
  const name = v?.name ?? "Registrant";
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  pdf.setTitle(`Your personal data: ${name}`);
  pdf.setAuthor("ADC Volunteers System");
  pdf.setSubject("A copy of the personal data the ADC Volunteers System holds (Nigeria Data Protection Act 2023)");
  pdf.setCreator("ADC Volunteers System");
  pdf.setCreationDate(new Date(data.generated_at));

  const regular = await pdf.embedFont(FONT("400Regular"));
  const semibold = await pdf.embedFont(FONT("600SemiBold"));
  const bold = await pdf.embedFont(FONT("700Bold"));
  const logo = await pdf.embedPng(fs.readFileSync(path.join(ROOT, "public", "brand", "adc-logo.png")));
  const portraitImg = photo ? await pdf.embedJpg(photo).catch(() => null) : null;

  // Text people typed can hold characters the font lacks (emoji): leave them out rather than fail.
  const glyphs = new Set(regular.getCharacterSet());
  const clean = (s) => [...String(s ?? "")].filter((ch) => ch === " " || glyphs.has(ch.codePointAt(0))).join("").replace(/\s+/g, " ").trim();

  function wrap(text, font, size, width) {
    const lines = [];
    for (const para of clean(text).split("\n")) {
      let line = "";
      for (const word of para.split(" ")) {
        const next = line ? `${line} ${word}` : word;
        if (font.widthOfTextAtSize(next, size) <= width) { line = next; continue; }
        if (line) lines.push(line);
        // A single word longer than the line (a link, an account name): break it.
        let w = word;
        while (font.widthOfTextAtSize(w, size) > width) {
          let cut = w.length - 1;
          while (cut > 1 && font.widthOfTextAtSize(w.slice(0, cut), size) > width) cut--;
          lines.push(w.slice(0, cut));
          w = w.slice(cut);
        }
        line = w;
      }
      lines.push(line);
    }
    return lines.length ? lines : [""];
  }

  let page, y;
  const pages = [];

  function newPage() {
    page = pdf.addPage([W, H]);
    pages.push(page);
    page.drawRectangle({ x: 0, y: 0, width: W, height: H, color: WHITE });
    if (pages.length > 1) {
      // A slim running header: logo, title, rule.
      const lw = 22, lh = lw * (logo.height / logo.width);
      page.drawImage(logo, { x: M, y: H - 26 - lh, width: lw, height: lh });
      page.drawText("ADC Volunteers System", { x: M + lw + 8, y: H - 38, size: 9.5, font: semibold, color: DEEP });
      const right = `Your personal data · ${clean(name)}`;
      page.drawText(right, { x: W - M - regular.widthOfTextAtSize(right, 8.5), y: H - 38, size: 8.5, font: regular, color: MUTED });
      page.drawLine({ start: { x: M, y: H - 48 }, end: { x: W - M, y: H - 48 }, thickness: 0.75, color: LINE });
      y = TOP;
    }
  }
  const ensure = (h) => { if (y - h < BOTTOM) newPage(); };

  function text(s, { x = M, size = 10, font = regular, color = INK, width = W - 2 * M, lead = 1.45 } = {}) {
    for (const line of wrap(s, font, size, width)) {
      ensure(size * lead);
      page.drawText(line, { x, y: y - size, size, font, color });
      y -= size * lead;
    }
  }

  function section(title, note) {
    ensure(64);
    y -= 14;
    page.drawRectangle({ x: M, y: y - 15, width: 4, height: 15, color: ORANGE });
    page.drawText(clean(title), { x: M + 12, y: y - 13, size: 13, font: bold, color: DEEP });
    y -= 22;
    page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.75, color: LINE });
    y -= 10;
    if (note) { text(note, { size: 9, color: MUTED }); y -= 4; }
  }

  /** Label and value rows; empty values are shown as "Not given", so nothing looks missing by mistake. */
  function rows(list) {
    const lw = 150, vx = M + lw + 12, vw = W - M - vx;
    list.forEach(([label, value], i) => {
      const val = value == null || value === "" ? "Not given" : String(value);
      const vl = wrap(val, semibold, 10, vw);
      const ll = wrap(label, regular, 9.5, lw);
      const h = Math.max(vl.length * 14.5, ll.length * 13.5) + 9;
      ensure(h);
      if (i % 2 === 0) page.drawRectangle({ x: M, y: y - h + 2, width: W - 2 * M, height: h, color: rgb(0.975, 0.98, 0.977) });
      ll.forEach((l, j) => page.drawText(l, { x: M + 8, y: y - 13 - j * 13.5, size: 9.5, font: regular, color: MUTED }));
      vl.forEach((l, j) => page.drawText(l, { x: vx, y: y - 13 - j * 14.5, size: 10, font: semibold, color: val === "Not given" ? MUTED : INK }));
      y -= h;
    });
  }

  /** A table: columns of [heading, width share]; rows of strings. Says so plainly when there are none. */
  function table(cols, list, empty) {
    if (!list.length) { text(empty, { size: 10, color: MUTED }); return; }
    const total = cols.reduce((n, c) => n + c[1], 0);
    const widths = cols.map((c) => ((W - 2 * M) * c[1]) / total);
    const head = () => {
      ensure(40);
      page.drawRectangle({ x: M, y: y - 20, width: W - 2 * M, height: 20, color: MINT });
      let x = M + 7;
      cols.forEach(([h], i) => { page.drawText(h.toUpperCase(), { x, y: y - 13.5, size: 7.5, font: semibold, color: GREEN }); x += widths[i]; });
      y -= 24;
    };
    head();
    for (const r of list) {
      const cells = r.map((c, i) => wrap(c == null || c === "" ? "—" : String(c), regular, 9, widths[i] - 12));
      const h = Math.max(...cells.map((c) => c.length)) * 13 + 8;
      if (y - h < BOTTOM) { newPage(); head(); }
      let x = M + 7;
      cells.forEach((lines, i) => {
        lines.forEach((l, j) => page.drawText(l, { x, y: y - 11 - j * 13, size: 9, font: regular, color: INK }));
        x += widths[i];
      });
      y -= h;
      page.drawLine({ start: { x: M, y: y + 3 }, end: { x: W - M, y: y + 3 }, thickness: 0.5, color: LINE });
    }
  }

  /* Page one: the branded header and who this is about. */
  newPage();
  const band = 118;
  page.drawRectangle({ x: 0, y: H - band, width: W, height: band, color: DEEP });
  page.drawRectangle({ x: 0, y: H - band - 5, width: W, height: 5, color: ORANGE });
  // The logo on a white tile, so its colours read on the dark band.
  const tile = 74, lw = 58, lh = lw * (logo.height / logo.width);
  page.drawRectangle({ x: M, y: H - 22 - tile, width: tile, height: tile, color: WHITE, borderColor: rgb(1, 1, 1), borderWidth: 0 });
  page.drawImage(logo, { x: M + (tile - lw) / 2, y: H - 22 - tile + (tile - lh) / 2, width: lw, height: lh });
  const tx = M + tile + 18;
  page.drawText("ADC VOLUNTEERS SYSTEM", { x: tx, y: H - 44, size: 9, font: semibold, color: rgb(0.62, 0.86, 0.71) });
  page.drawText("Your personal data", { x: tx, y: H - 72, size: 24, font: bold, color: WHITE });
  page.drawText(`Generated ${fmtDate(data.generated_at)} (Nigerian time)`, { x: tx, y: H - 92, size: 9.5, font: regular, color: rgb(0.85, 0.92, 0.88) });

  y = H - band - 5 - 26;
  // Who it is about, with their photo when there is one.
  const pw = 74, ph = 92;
  const top = y;
  const textW = W - 2 * M - (portraitImg ? pw + 20 : 0);
  if (portraitImg) {
    page.drawRectangle({ x: W - M - pw - 3, y: top - ph - 3, width: pw + 6, height: ph + 6, color: WHITE, borderColor: GREEN, borderWidth: 1.2 });
    page.drawImage(portraitImg, { x: W - M - pw, y: top - ph, width: pw, height: ph });
  }
  text(name, { size: 20, font: bold, color: INK, width: textW, lead: 1.25 });
  if (v) {
    text(`Volunteer ID ${v.volunteer_id}  ·  ${v.status}`, { size: 10.5, font: semibold, color: GREEN, width: textW });
  }
  text(`Phone number ${data.phone}`, { size: 10, color: MUTED, width: textW });
  y -= 6;
  text(
    `This is a copy of all the personal data the ADC Volunteers System holds about the phone number above, as the Nigeria Data Protection Act 2023 entitles you to.${v?.bank_accounts.length ? " It includes your bank details, so keep it safe and share it only with people you trust." : " Keep it safe and share it only with people you trust."}`,
    { size: 9.5, color: INK, width: textW },
  );
  if (portraitImg) y = Math.min(y, top - ph - 12);

  if (!v && !data.groups.length) {
    section("What we hold");
    text("We hold no volunteer or support group registration for this phone number. The only record is that this number asked for a code to sign in or register.", { size: 10 });
  }

  if (v) {
    section("About you");
    rows([
      ["First name", v.first_name], ["Middle name", v.middle_name], ["Surname", v.surname], ["Gender", v.gender],
      ["Age", v.age != null ? `${v.age} (you gave your age; we keep the birth year ${v.birth_year})` : null],
      ["Occupation", v.occupation], ["Languages you speak", v.languages],
    ]);

    section("How to reach you");
    rows([
      ["Phone number", `${v.phone}${v.phone_confirmed ? ` (confirmed by code on ${fmtDate(v.phone_confirmed, { time: false })})` : ""}`],
      ["Email", v.email], ["Preferred way to contact you", v.preferred_contact], ["Has a smartphone", v.has_smartphone],
    ]);
    for (const s of v.social_accounts) rows([[s.network, [s.handle, s.link].filter(Boolean).join(" · ")]]);

    section("Where you vote and live");
    rows([
      ["Where you vote", v.where_you_vote], ["Polling unit", v.polling_unit], ["Where you live", v.where_you_live], ["Voter's card (PVC)", v.voters_card],
    ]);

    section("Volunteering");
    rows([
      ["Volunteering as", v.roles], ["Availability", v.availability], ["Support group", v.support_group],
      ["Registration status", v.status], ...(v.status_reason ? [["Reason given", v.status_reason]] : []),
      ["Verified on", v.verified_at ? fmtDate(v.verified_at) : null], ["Registered through", v.registered_through],
      ...(v.registered_by_field_agent ? [["Registered by a field agent", "Yes"]] : []),
      ["Registered on", fmtDate(v.registered_at)], ["Last updated", fmtDate(v.last_updated)], ["Photo", v.photo],
    ]);

    section("Bank account", "Used only to pay you for approved volunteer work. Stored encrypted.");
    if (v.bank_accounts.length) rows(v.bank_accounts.flatMap((a, i) => [[v.bank_accounts.length > 1 ? `Bank (${i + 1})` : "Bank", a.bank], ["Account number", a.account_number], ["Account name", a.account_name]]));
    else text("You have not given a bank account.", { size: 10, color: MUTED });
  }

  if (data.groups.length) {
    section("Support groups", "Groups you registered or lead.");
    table([["Group", 3], ["ID", 2], ["Your role", 2], ["Place", 3], ["Status", 1.4]],
      data.groups.map((g) => [`${g.name}${g.category ? ` (${g.category})` : ""}`, g.group_id, g.your_role, g.place, g.status]), "");
  }

  if (v) {
    section("Your activities", "Meetings, door-to-door visits and other work you reported.");
    table([["Activity", 4], ["Type", 2], ["Date", 2], ["Review", 2]],
      v.activities.map((a) => [a.title, a.type, fmtDate(a.date, { time: false }), a.review]), "You have not reported any activities.");

    section("Task progress you reported");
    table([["Task", 4], ["Achieved", 2], ["Notes", 3], ["Reported", 2.4]],
      v.task_reports.map((r) => [r.task, r.achieved, r.notes, fmtDate(r.reported)]), "You have not reported progress on any task.");

    section("Photos and videos you sent");
    table([["Kind", 1.4], ["About", 4], ["Review", 2], ["Sent", 2.6]],
      v.photos_and_videos.map((m) => [m.kind, m.about, m.review, fmtDate(m.sent)]), "You have not sent any photos or videos.");

    section("Training");
    table([["Lesson", 4], ["Languages", 2], ["Watched", 1.8], ["Finished", 1.3], ["Last watched", 2.4]],
      v.training.map((t) => [t.lesson, t.languages, t.watched, t.finished, fmtDate(t.last_watched)]), "You have not watched any training lessons yet.");
    if (v.training_answers.length) {
      y -= 6;
      table([["Feedback answered for", 5], ["Language", 2], ["When", 3]], v.training_answers.map((a) => [a.lesson, a.language, fmtDate(a.answered)]), "");
    }

    section("Messages sent to you", v.messages_received.length >= 100 ? "The latest 100." : null);
    table([["Message", 6], ["By", 1.3], ["Sent", 2.6]],
      v.messages_received.map((m) => [m.message, m.channel, fmtDate(m.sent)]), "No campaign messages have been sent to you.");
  }

  section("What you agreed to", data.consents.length ? "Recorded when you registered." : null);
  table([["Statement", 5], ["Agreed", 1.2], ["How", 1.6], ["When", 2.6]],
    data.consents.map((c) => [`${c.statement}${data.groups.length ? ` (${c.about.toLowerCase()})` : ""}${c.withdrawn ? `, withdrawn ${fmtDate(c.withdrawn)}` : ""}`, c.agreed, c.how, fmtDate(c.when)]),
    "No agreements are recorded.");

  if (data.requests.length) {
    section("Your data requests");
    table([["Request", 3], ["Status", 2], ["Made", 2.5], ["Handled", 2.5]], data.requests.map((r) => [r.request, r.status, fmtDate(r.made), fmtDate(r.handled)]), "");
  }

  section("Your rights");
  text("You can ask us to correct anything here that is wrong, or to delete your data. Use Check my status on our website, or contact our Data Protection Officer. We answer within 30 days.", { size: 9.5 });
  text(`Privacy notice: ${SITE.replace(/^https?:\/\//, "")}/privacy`, { size: 9.5, font: semibold, color: GREEN });

  // Footer on every page: whose data it is, and the page number.
  const who = clean(`Confidential · Personal data of ${name}${v ? ` (${v.volunteer_id})` : ""}`);
  pages.forEach((p, i) => {
    p.drawLine({ start: { x: M, y: 46 }, end: { x: W - M, y: 46 }, thickness: 0.75, color: LINE });
    p.drawText(who, { x: M, y: 32, size: 8, font: regular, color: MUTED });
    const n = `Page ${i + 1} of ${pages.length}`;
    p.drawText(n, { x: W - M - semibold.widthOfTextAtSize(n, 8), y: 32, size: 8, font: semibold, color: MUTED });
    p.drawText("African Democratic Congress · ADC Volunteers System", { x: M, y: 20, size: 7.5, font: regular, color: MUTED });
  });

  // The date in Nigeria (en-CA writes it as YYYY-MM-DD), not in UTC.
  const day = new Date(data.generated_at).toLocaleDateString("en-CA", { timeZone: "Africa/Lagos" });
  return { bytes: await pdf.save(), filename: `ADC-My-Data-${v?.volunteer_id ?? "registrant"}-${day}.pdf` };
}

/** The volunteer's own photo for the PDF, or null. */
export async function myPhoto(phoneHash) {
  const v = await one("SELECT photo_key, photo_thumb_key FROM volunteers WHERE phone_hash = :h", { h: phoneHash });
  return v ? portrait(v) : null;
}
