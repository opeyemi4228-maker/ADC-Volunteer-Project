import { all, one, run, scalar, tx, nowIso } from "./db.js";
import { open, uuid } from "./crypto.js";
import { scopeSql } from "./scope.js";
import { areaName } from "./geo.js";
import { send } from "./notify.js";
import { VOLUNTEER_ROLES, AVAILABILITY, LANGUAGES, PVC_STATUS, labelOf } from "./options.js";

/**
 * Campaign messages (spec §9.6). Only volunteers who opted in to campaign
 * messages are ever counted or sent to. The count and cost are shown before
 * sending. Anything to more than 10,000 people waits for a second Super Admin
 * account to approve it, when the supervising body has one.
 */

export const APPROVAL_THRESHOLD = 10_000;
export const COST = { sms: 4, whatsapp: 6, email: 0.5 }; // naira per message (placeholder rates)

export function segments(body, channel) {
  if (channel !== "sms") return 1;
  const gsm = /^[\x20-\x7E\n£¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉÄÖÑÜ§¿äöñüà€]*$/.test(body);
  const single = gsm ? 160 : 70;
  const multi = gsm ? 153 : 67;
  return body.length <= single ? 1 : Math.ceil(body.length / multi);
}

function audienceWhere(viewer, f) {
  const s = scopeSql(viewer, "volunteer", "v");
  const parts = [s.sql, "v.status != 'rejected'", "v.deletion_requested_at IS NULL",
    "EXISTS (SELECT 1 FROM consents c WHERE c.subject_type = 'volunteer' AND c.subject_id = v.id AND c.consent_type = 'messaging' AND c.granted = 1 AND c.withdrawn_at IS NULL)"];
  const params = { ...s.params };
  if (f.area) { parts.push("(v.vote_ward_code LIKE :area::text || '%' OR v.vote_state_code = :area)"); params.area = f.area; }
  if (f.group) { parts.push("v.group_id = :group"); params.group = f.group; }
  if (f.role) { parts.push("EXISTS (SELECT 1 FROM volunteer_roles r WHERE r.volunteer_id = v.id AND r.role = :role)"); params.role = f.role; }
  if (f.availability) { parts.push("v.availability = :av"); params.av = f.availability; }
  if (f.language) { parts.push("EXISTS (SELECT 1 FROM volunteer_languages l WHERE l.volunteer_id = v.id AND l.language = :lang)"); params.lang = f.language; }
  if (f.pvc) { parts.push("v.pvc_status = :pvc"); params.pvc = f.pvc; }
  if (f.verified) parts.push("v.status = 'verified'");
  if (f.channel === "email") parts.push("v.email_enc IS NOT NULL");
  return { sql: parts.join(" AND "), params };
}

export async function audienceLabel(f) {
  return [
    f.area ? areaName(f.area) : "All volunteers",
    f.group && (await one("SELECT name FROM support_groups WHERE id = :id", { id: f.group }))?.name,
    f.role && labelOf(VOLUNTEER_ROLES, f.role),
    f.availability && labelOf(AVAILABILITY, f.availability),
    f.language && `${labelOf(LANGUAGES, f.language)} speakers`,
    f.pvc && `PVC: ${labelOf(PVC_STATUS, f.pvc)}`,
    f.verified && "verified only",
  ].filter(Boolean).join(" · ");
}

export async function preview(viewer, f, body = "", channel = "sms") {
  const w = audienceWhere(viewer, { ...f, channel });
  const count = await scalar(`SELECT COUNT(*) FROM volunteers v WHERE ${w.sql}`, w.params);
  const segs = segments(body, channel);
  const approvers = count > APPROVAL_THRESHOLD
    ? await scalar(
      `SELECT COUNT(DISTINCT u.id) FROM users u JOIN role_assignments r ON r.user_id = u.id
       WHERE r.role = 'super_admin' AND u.active = 1 AND u.id <> :me`,
      { me: viewer.id },
    )
    : 0;
  return { count, segments: segs, cost: Math.round(count * segs * COST[channel] * 100) / 100, needsApproval: approvers > 0, label: await audienceLabel(f) };
}

/* ── Delivery: batched, parallel, resumable ────────────────────────────── */

/**
 * A message can go to millions of volunteers, far more than one web request
 * can send. So delivery runs in workers:
 *
 *   - a worker claims the next BATCH queued recipients (FOR UPDATE SKIP
 *     LOCKED, so several workers never take the same person), sends to them
 *     PARALLEL at a time, marks them sent or failed, and repeats;
 *   - after `budgetMs` it stops and hands over to a fresh request
 *     (POST /api/v1/messages/dispatch), so no request outlives its time limit;
 *   - a batch claimed by a worker that crashed is picked up again after 10
 *     minutes; the nightly maintenance run restarts any message still sending.
 */
const BATCH = 200;
const PARALLEL = Math.max(1, Math.min(50, Number(process.env.MESSAGE_PARALLEL) || 20));
const WORKER_BUDGET_MS = 240_000;

async function inParallel(items, limit, fn) {
  let next = 0;
  const lane = async () => { while (next < items.length) await fn(items[next++]); };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
}

/**
 * Sends queued recipients of one message until none are left or time is up.
 * Returns "done" (all sent; the message is marked sent), "more" (time ran
 * out with recipients still queued) or "busy" (what is left is being sent by
 * another worker right now).
 */
export async function deliverSome(messageId, budgetMs = WORKER_BUDGET_MS) {
  const stopAt = Date.now() + budgetMs;
  const m = await one("SELECT id, channel, body, status FROM messages WHERE id = :id", { id: messageId });
  if (!m || m.status !== "sending") return "done";
  while (Date.now() < stopAt) {
    const claimed = await all(
      `UPDATE message_recipients r SET status = 'sending', claimed_at = now()
         FROM (SELECT volunteer_id FROM message_recipients
                WHERE message_id = :id AND (status = 'queued' OR (status = 'sending' AND claimed_at < now() - interval '10 minutes'))
                LIMIT ${BATCH} FOR UPDATE SKIP LOCKED) c
        WHERE r.message_id = :id AND r.volunteer_id = c.volunteer_id RETURNING r.volunteer_id`,
      { id: messageId },
    );
    if (!claimed.length) break;
    const ids = claimed.map((r) => r.volunteer_id);
    const people = await all("SELECT id, phone_enc, email_enc FROM volunteers WHERE id = ANY(:ids::text[])", { ids });
    const sent = [];
    await inParallel(people, PARALLEL, async (p) => {
      const to = m.channel === "email" ? open(p.email_enc) : open(p.phone_enc);
      if (to && (await send({ channel: m.channel, to, body: m.body })).ok) sent.push(p.id);
    });
    const ok = new Set(sent);
    const failed = ids.filter((id) => !ok.has(id)); // no address, gateway refused, or the record was erased
    if (sent.length) await run("UPDATE message_recipients SET status = 'sent' WHERE message_id = :id AND volunteer_id = ANY(:ids::text[])", { id: messageId, ids: sent });
    if (failed.length) await run("UPDATE message_recipients SET status = 'failed' WHERE message_id = :id AND volunteer_id = ANY(:ids::text[])", { id: messageId, ids: failed });
  }
  const left = await one(
    `SELECT count(*) FILTER (WHERE status = 'queued' OR (status = 'sending' AND claimed_at < now() - interval '10 minutes')) AS ready,
            count(*) FILTER (WHERE status = 'sending') AS in_flight
       FROM message_recipients WHERE message_id = :id AND status IN ('queued', 'sending')`,
    { id: messageId },
  );
  if (left.ready > 0) return "more";
  if (left.in_flight > 0) return "busy";
  await run("UPDATE messages SET status = 'sent', sent_at = :now WHERE id = :id AND status = 'sending'", { id: messageId, now: nowIso() });
  return "done";
}

/**
 * One worker's turn: deliver for a while, then pass the rest to a fresh
 * request. Call it after the response is sent (next/server `after`).
 */
export async function dispatch(messageId, { budgetMs = WORKER_BUDGET_MS } = {}) {
  let state;
  try {
    state = await deliverSome(messageId, budgetMs);
  } catch (error) {
    console.error("[messages] delivery stopped, handing over:", error.message);
    state = "more";
  }
  if (state === "more") await handOver(messageId);
  return state;
}

/** Starts a fresh worker for the rest of a message (a new request, with its own time limit). */
export async function handOver(messageId) {
  const site = (process.env.SITE_URL ?? "").replace(/\/+$/, "");
  const secret = process.env.CRON_SECRET;
  if (!site || !secret) {
    console.error("[messages] SITE_URL or CRON_SECRET is not set: the rest of this message waits for the nightly run.");
    return;
  }
  try {
    await fetch(`${site}/api/v1/messages/dispatch`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ id: messageId }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    console.error("[messages] could not hand over delivery; the nightly run will resume it:", error.message);
  }
}

export async function createMessage(viewer, { channel, body, subject, audience }) {
  if (!COST[channel]) return { error: "Choose a channel." };
  const text = String(body ?? "").trim();
  if (text.length < 5) return { error: "Write the message." };
  if (channel === "sms" && text.length > 459) return { error: "Keep SMS messages to three parts (459 characters)." };
  const p = await preview(viewer, audience ?? {}, text, channel);
  if (p.count === 0) return { error: "Nobody in this audience has agreed to receive campaign messages." };
  const w = audienceWhere(viewer, { ...(audience ?? {}), channel });
  const id = uuid();
  await tx(async () => {
    await run(
      `INSERT INTO messages (id, channel, subject, body, audience, audience_label, recipient_count, estimated_cost, status, created_by, creator_name)
       VALUES (:id, :ch, :sub, :body, :aud, :label, :n, :cost, :st, :by, :name)`,
      {
        id, ch: channel, sub: channel === "email" ? String(subject ?? "").slice(0, 120) || null : null, body: text,
        aud: JSON.stringify(audience ?? {}), label: p.label, n: p.count, cost: p.cost, st: p.needsApproval ? "awaiting_approval" : "sending",
        by: viewer.id, name: viewer.name,
      },
    );
    await run(`INSERT INTO message_recipients (message_id, volunteer_id) SELECT :id, v.id FROM volunteers v WHERE ${w.sql}`, { id, ...w.params });
  });
  // Sending starts after the response (the route calls dispatch): the person
  // sees "sending" at once, however many recipients there are.
  return { id, ...p, status: p.needsApproval ? "awaiting_approval" : "sending" };
}

export async function approveMessage(viewer, id) {
  const m = await one("SELECT * FROM messages WHERE id = :id AND status = 'awaiting_approval'", { id });
  if (!m) return { error: "This message is not waiting for approval." };
  if (m.created_by === viewer.id) return { error: "A different person must approve a message you wrote." };
  const r = await run("UPDATE messages SET approved_by = :u, approver_name = :n, status = 'sending' WHERE id = :id AND status = 'awaiting_approval'", { u: viewer.id, n: viewer.name, id });
  if (!r.changes) return { error: "This message is not waiting for approval." };
  return { ok: true, status: "sending" };
}
