import { one, run, getSetting, setSetting, nowIso } from "./db.js";
import { scopeSql, coversArea } from "./scope.js";
import { areaName, areaTypeOf } from "./geo.js";
import { audit } from "./audit.js";

/**
 * Verifying a whole area at once.
 *
 * A coordinator picks a state, LGA or ward inside their own area and either
 *   - verifies everyone there who is waiting (status "pending") in one go, or
 *   - switches on "verify new registrations here automatically": each new
 *     volunteer who votes in that area is verified the moment they register.
 *
 * Never touched: anyone flagged as a possible duplicate (a person checks
 * those), anyone the coordinator asked for more information or rejected, and
 * anyone who asked for their data to be deleted.
 *
 * Big areas are verified in batches inside a time budget, so a state with
 * hundreds of thousands of volunteers never outlives one request: the answer
 * says `more: true` and the page asks again.
 */

const AUTO_KEY = "auto_verify_areas";
const BATCH = 5000;
const BUDGET_MS = 20_000;

export const AREA_METHODS = { area: "Verified with their whole area", auto_area: "Verified automatically (area setting)" };

/** Column for an area code: state (3 characters), LGA (7) or ward (10). */
function areaColumn(code) {
  return { state: "vote_state_code", lga: "vote_lga_code", ward: "vote_ward_code" }[areaTypeOf(code)] ?? null;
}

/** A state, LGA or ward code the viewer oversees, or an error. */
export function checkArea(viewer, code) {
  const c = String(code ?? "").trim();
  if (!areaColumn(c) || !areaName(c) || areaName(c) === c) return { error: "Choose a state, LGA or ward." };
  if (!coversArea(viewer, c)) return { error: "That area is outside the area you coordinate." };
  return { code: c, col: areaColumn(c) };
}

function waitingWhere(viewer, col) {
  const s = scopeSql(viewer, "volunteer", "v");
  return {
    sql: `v.${col} = :area AND v.status = 'pending' AND v.deletion_requested_at IS NULL AND ${s.sql}
      AND NOT EXISTS (SELECT 1 FROM duplicate_flags f WHERE f.entity_type = 'volunteer' AND f.entity_id = v.id AND f.resolved_at IS NULL)`,
    params: s.params,
  };
}

/** What a coordinator sees before deciding: who is waiting, who is held back. */
export async function areaPreview(viewer, rawCode) {
  const a = checkArea(viewer, rawCode);
  if (a.error) return a;
  const s = scopeSql(viewer, "volunteer", "v");
  const counts = await one(
    `SELECT
       count(*) FILTER (WHERE v.status = 'pending' AND NOT flagged) AS waiting,
       count(*) FILTER (WHERE v.status = 'pending' AND flagged) AS flagged,
       count(*) FILTER (WHERE v.status = 'info_requested') AS info,
       count(*) FILTER (WHERE v.status = 'verified') AS verified
     FROM (SELECT v.status, EXISTS (SELECT 1 FROM duplicate_flags f WHERE f.entity_type = 'volunteer' AND f.entity_id = v.id AND f.resolved_at IS NULL) AS flagged
             FROM volunteers v WHERE v.${a.col} = :area AND v.deletion_requested_at IS NULL AND ${s.sql}) v`,
    { area: a.code, ...s.params },
  );
  const auto = (await getSetting(AUTO_KEY, {}))[a.code] ?? null;
  return {
    code: a.code,
    name: areaName(a.code),
    type: areaTypeOf(a.code),
    waiting: Number(counts.waiting),
    flagged: Number(counts.flagged),
    info: Number(counts.info),
    verified: Number(counts.verified),
    auto: auto ? { by: auto.byName, at: auto.at } : null,
  };
}

/**
 * Verifies the next volunteers waiting in an area until none are left or the
 * time budget is used. Returns { verified, more }.
 */
export async function verifyArea(viewer, rawCode, ip = null, { budgetMs = BUDGET_MS } = {}) {
  const a = checkArea(viewer, rawCode);
  if (a.error) return a;
  const w = waitingWhere(viewer, a.col);
  const stopAt = Date.now() + budgetMs;
  let verified = 0;
  let more = false;
  for (;;) {
    const now = nowIso();
    const r = await run(
      `UPDATE volunteers SET status = 'verified', status_reason = NULL, verified_by = :u, verified_at = :now,
         verification_method = 'area', updated_at = :now
       WHERE id IN (SELECT v.id FROM volunteers v WHERE ${w.sql} LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)`,
      { u: viewer.id, now, area: a.code, ...w.params },
    );
    verified += r.changes;
    if (r.changes < BATCH) break;
    if (Date.now() >= stopAt) { more = true; break; }
  }
  if (verified) {
    await audit(viewer, "volunteers_verified_by_area", "area", a.code, { area: areaName(a.code), count: verified }, ip);
  }
  return { verified, more };
}

/** Switches automatic verification of new registrations on or off for an area. */
export async function setAutoVerify(viewer, rawCode, on, ip = null) {
  const a = checkArea(viewer, rawCode);
  if (a.error) return a;
  const areas = { ...(await getSetting(AUTO_KEY, {})) };
  if (on) areas[a.code] = { by: viewer.id, byName: viewer.name, at: nowIso() };
  else delete areas[a.code];
  await setSetting(AUTO_KEY, areas);
  await audit(viewer, on ? "auto_verify_on" : "auto_verify_off", "area", a.code, { area: areaName(a.code) }, ip);
  return { ok: true };
}

/** Areas with automatic verification on that the viewer oversees, newest first. */
export async function autoAreas(viewer) {
  const areas = await getSetting(AUTO_KEY, {});
  return Object.entries(areas)
    .filter(([code]) => coversArea(viewer, code))
    .map(([code, v]) => ({ code, name: areaName(code), type: areaTypeOf(code), by: v.byName, at: v.at }))
    .sort((x, y) => String(y.at).localeCompare(String(x.at)));
}

/**
 * At registration: who switched on automatic verification for where this
 * volunteer votes (the ward first, then the LGA, then the state), or null.
 */
export async function autoVerifierFor({ state, lga, ward }) {
  const areas = await getSetting(AUTO_KEY, {});
  for (const code of [ward, lga, state]) if (code && areas[code]) return areas[code];
  return null;
}

/** Verifies one just-registered volunteer under an area's automatic setting. */
export async function autoVerify(volunteerId, rule) {
  const now = nowIso();
  const r = await run(
    `UPDATE volunteers SET status = 'verified', verified_by = :u, verified_at = :now, verification_method = 'auto_area', updated_at = :now
     WHERE id = :id AND status = 'pending'`,
    { u: rule.by, now, id: volunteerId },
  );
  return r.changes > 0;
}
