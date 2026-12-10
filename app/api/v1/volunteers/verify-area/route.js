import { clientIp } from "@/lib/auth";
import { areaPreview, verifyArea, setAutoVerify, autoAreas } from "@/lib/area-verify";
import { ok, fail, body, requirePower } from "@/lib/http";

/**
 * Verify a whole state, LGA or ward (lib/area-verify.js).
 *
 *   GET  ?area=CODE                 → who is waiting there, and whether new
 *                                     registrations are verified automatically
 *   GET                             → the areas with automatic verification on
 *   POST { area, action: "verify" } → verifies everyone waiting: { verified, more }
 *                                     (more: true → call again for the rest)
 *   POST { area, action: "auto", on } → automatic verification on or off
 */
export async function GET(request) {
  const { viewer, denied } = await requirePower("verify");
  if (denied) return denied;
  const area = new URL(request.url).searchParams.get("area");
  if (!area) return ok({ auto: await autoAreas(viewer) });
  const p = await areaPreview(viewer, area);
  return p.error ? fail(422, p.error) : ok(p);
}

export async function POST(request) {
  const { viewer, denied } = await requirePower("verify");
  if (denied) return denied;
  const d = await body(request);
  const ip = await clientIp();
  if (d.action === "verify") {
    const r = await verifyArea(viewer, d.area, ip);
    return r.error ? fail(422, r.error) : ok(r);
  }
  if (d.action === "auto") {
    const r = await setAutoVerify(viewer, d.area, Boolean(d.on), ip);
    return r.error ? fail(422, r.error) : ok({ ...r, auto: await autoAreas(viewer) });
  }
  return fail(404, "Unknown action.");
}
