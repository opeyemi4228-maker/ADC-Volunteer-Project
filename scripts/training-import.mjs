/**
 * Uploads a folder of training videos straight into storage and the
 * database: one lesson per volunteer role, one video per language.
 *
 *   npm run training:import -- "<folder>" [--dry-run]
 *
 * The folder holds one sub-folder per role, each with a video per language
 * named "<anything> - <Language>.mp4":
 *
 *   ADC Training Videos/
 *     Polling Unit Agent SOP/Polling Unit Agent SOP - English.mp4
 *     Polling Unit Agent SOP/Polling Unit Agent SOP - Hausa.mp4
 *     Door-to-Door Canvasser Volunteer/…
 *
 * Each lesson is tied to its role, so a volunteer sees only the lessons for
 * the roles they signed up for. Safe to run again: a role's lesson is found by
 * its role and kept (title, questions and viewing history stay); a video
 * already there with the same size is skipped, a different one replaces it.
 *
 * Reads the database and storage settings from .env.production (R2 there,
 * data/uploads locally). Run `npm run db:migrate` first.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { one, run, tx, nowIso, closeDb } from "../lib/db.js";
import { uuid } from "../lib/crypto.js";
import { writeObject, remoteStorage } from "../lib/objects.js";
import { queueObjectDeletion } from "../lib/storage-cleanup.js";
import { VOLUNTEER_ROLES, TRAINING_LANGUAGES } from "../lib/options.js";

/** Folder names (lower case, any punctuation) → volunteer role. */
const FOLDER_ROLE = [
  [/polling unit agent/, "pu_agent"],
  [/ward collation/, "ward_collation"],
  [/mobili[sz]er/, "mobiliser"],
  [/canvass/, "canvasser"],
  [/social media/, "social_media"],
  [/driver|logistics/, "logistics"],
  [/event/, "events"],
  [/legal|election monitoring/, "legal"],
  [/medical|first aid/, "medical"],
  [/data and it|data & it|\bit\b/, "data_it"],
  [/security/, "security_liaison"],
  [/fundrais/, "fundraising"],
];

/** Lesson titles, written for the volunteer reading them. */
const TITLES = {
  pu_agent: "Polling unit agent: what to do on election day",
  ward_collation: "Ward collation agent: witnessing and recording results",
  mobiliser: "Mobiliser: bringing people out",
  canvasser: "Door-to-door canvasser: talking with voters at home",
  social_media: "Social media and content: sharing the campaign online",
  logistics: "Driver and logistics: moving people and materials",
  events: "Event support: setting up and running meetings and rallies",
  legal: "Legal and election monitoring: watching the process",
  medical: "Medical and first aid: keeping people safe",
  data_it: "Data and IT: data entry, reporting and tech support",
  security_liaison: "Security liaison: working with security agencies",
  fundraising: "Fundraising: raising funds within the law",
};

const TYPES = { ".mp4": "video/mp4", ".mov": "video/quicktime", ".3gp": "video/3gpp" };
const MAX_BYTES = 200 * 1024 * 1024;

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const root = args.find((a) => !a.startsWith("--"));
if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
  console.error('Usage: npm run training:import -- "<folder of training videos>" [--dry-run]');
  process.exit(1);
}

const roleOf = (folder) => {
  const name = folder.toLowerCase().replace(/[-_]+/g, " ");
  return FOLDER_ROLE.find(([re]) => re.test(name))?.[1] ?? null;
};
const languageOf = (file) => {
  const stem = path.parse(file).name.toLowerCase();
  return TRAINING_LANGUAGES.find((l) => stem.endsWith(` ${l.value}`) || stem.endsWith(`-${l.value}`) || stem.endsWith(`_${l.value}`))?.value ?? null;
};
const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;

// Plan: every folder, matched to a role, and every file matched to a language.
const plan = [];
const problems = [];
for (const folder of (await fsp.readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
  const role = roleOf(folder);
  if (!role) { problems.push(`"${folder}": no volunteer role matches this folder name.`); continue; }
  if (plan.some((p) => p.role === role)) { problems.push(`"${folder}": a second folder for ${role}.`); continue; }
  const videos = [];
  for (const file of (await fsp.readdir(path.join(root, folder))).sort()) {
    const ext = path.extname(file).toLowerCase();
    if (file.startsWith(".")) continue;
    if (!TYPES[ext]) { problems.push(`"${folder}/${file}": not an MP4, MOV or 3GP video.`); continue; }
    const language = languageOf(file);
    if (!language) { problems.push(`"${folder}/${file}": the language is not in the name ("… - English.mp4").`); continue; }
    if (videos.some((v) => v.language === language)) { problems.push(`"${folder}/${file}": a second ${language} video.`); continue; }
    const full = path.join(root, folder, file);
    const size = (await fsp.stat(full)).size;
    if (size > MAX_BYTES) { problems.push(`"${folder}/${file}": larger than 200 MB.`); continue; }
    videos.push({ language, file: full, size, mime: TYPES[ext] });
  }
  plan.push({ role, folder, videos });
}

plan.sort((a, b) => VOLUNTEER_ROLES.findIndex((r) => r.value === a.role) - VOLUNTEER_ROLES.findIndex((r) => r.value === b.role));
console.log(`Storage: ${remoteStorage() ? "R2 (production)" : "local data/uploads"}${dryRun ? " — dry run, nothing is changed" : ""}`);
for (const p of plan) console.log(`  ${p.folder} → ${p.role}: ${p.videos.map((v) => v.language).join(", ")} (${mb(p.videos.reduce((n, v) => n + v.size, 0))})`);
if (problems.length) {
  console.error(`\nFix these first, then run again:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
if (dryRun) process.exit(0);

async function upload(key, file) {
  const buffer = await fsp.readFile(file);
  for (let attempt = 1; ; attempt++) {
    try { return await writeObject(key, buffer); }
    catch (e) {
      if (attempt >= 4) throw e;
      console.log(`    retrying (${e.message})`);
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}

let added = 0, replaced = 0, skipped = 0, lessons = 0;
try {
  for (const p of plan) {
    const roleLabel = VOLUNTEER_ROLES.find((r) => r.value === p.role);
    let m = await one("SELECT id, title FROM training_modules WHERE volunteer_role = :r ORDER BY created_at LIMIT 1", { r: p.role });
    if (!m) {
      const last = await one("SELECT COALESCE(MAX(sort), 0) AS n FROM training_modules");
      m = { id: uuid(), title: TITLES[p.role] ?? roleLabel.label };
      await run(
        `INSERT INTO training_modules (id, title, description, audience, volunteer_role, sort, creator_name, created_at, updated_at)
         VALUES (:id, :t, :d, 'volunteers', :r, :s, 'ADC Supervising Body', :now, :now)`,
        { id: m.id, t: m.title, d: `For ${roleLabel.label.toLowerCase()} volunteers. ${roleLabel.hint ?? ""}`.trim(), r: p.role, s: Number(last?.n ?? 0) + 1, now: nowIso() },
      );
      lessons++;
      console.log(`+ lesson "${m.title}"`);
    } else {
      console.log(`= lesson "${m.title}"`);
    }

    for (const v of p.videos) {
      const old = await one("SELECT storage_key, size, kind FROM training_videos WHERE module_id = :m AND language = :l", { m: m.id, l: v.language });
      if (old?.kind === "video" && Number(old.size) === v.size) { skipped++; console.log(`    ${v.language}: already there`); continue; }
      const id = uuid();
      const key = `training/${m.id}/${v.language}-${id}${path.extname(v.file).toLowerCase()}`;
      process.stdout.write(`    ${v.language}: uploading ${mb(v.size)}…`);
      await upload(key, v.file);
      await tx(async () => {
        await run("DELETE FROM training_videos WHERE module_id = :m AND language = :l", { m: m.id, l: v.language });
        await run(
          `INSERT INTO training_videos (id, module_id, language, kind, storage_key, mime, size, created_at)
           VALUES (:id, :m, :l, 'video', :k, :mime, :size, :now)`,
          { id, m: m.id, l: v.language, k: key, mime: v.mime, size: v.size, now: nowIso() },
        );
        await run("UPDATE training_modules SET updated_at = :now WHERE id = :m", { m: m.id, now: nowIso() });
      });
      if (old?.storage_key) await queueObjectDeletion(old.storage_key);
      old ? replaced++ : added++;
      console.log(" done");
    }
  }
  console.log(`\n${lessons} lesson(s) created; ${added} video(s) added, ${replaced} replaced, ${skipped} already there.`);
} finally {
  await closeDb();
}
