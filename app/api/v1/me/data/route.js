import { one } from "@/lib/db";
import { open } from "@/lib/crypto";
import { getRegistrant, getViewer } from "@/lib/auth";
import { audit } from "@/lib/audit";
import { fail } from "@/lib/http";
import { collectMyData, buildMyDataPdf, myPhoto } from "@/lib/my-data";

/** The person asking, as { phone, phoneHash }, or null when nobody has proved a number. */
async function dataSubject() {
  const reg = await getRegistrant();
  if (reg) return { phone: reg.phone, phoneHash: reg.phoneHash };
  const viewer = await getViewer().catch(() => null);
  const volunteerId = viewer?.roles.find((r) => r.role === "volunteer")?.area_code;
  if (!volunteerId) return null;
  const v = await one("SELECT phone_enc, phone_hash FROM volunteers WHERE id = :id", { id: volunteerId });
  return v ? { phone: open(v.phone_enc), phoneHash: v.phone_hash } : null;
}

/**
 * GET /api/v1/me/data: a copy of everything held about the person's own phone
 * number (the right of access, NDPA 2023 / spec §15), as a branded PDF with
 * the ADC Volunteers logo, in plain words. ?format=json gives the same data
 * as a machine-readable file (the right to data portability).
 *
 * For someone who proved their number with a code (Check my status), or a
 * volunteer signed in to their dashboard.
 */
export async function GET(request) {
  const subject = await dataSubject();
  if (!subject) return fail(401, "Verify your phone number to download your data.");

  const data = await collectMyData(subject);
  const v = await one("SELECT id FROM volunteers WHERE phone_hash = :h", { h: subject.phoneHash });
  const asJson = new URL(request.url).searchParams.get("format") === "json";
  audit({ name: "Registrant" }, asJson ? "self_data_download_json" : "self_data_download", v ? "volunteer" : null, v?.id ?? null);

  const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
  if (asJson) {
    const day = new Date(data.generated_at).toLocaleDateString("en-CA", { timeZone: "Africa/Lagos" });
    const name = `ADC-My-Data-${data.volunteer?.volunteer_id ?? "registrant"}-${day}.json`;
    return new Response(JSON.stringify(data, null, 2), {
      headers: { ...headers, "Content-Type": "application/json; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"` },
    });
  }

  const { bytes, filename } = await buildMyDataPdf(data, { photo: await myPhoto(subject.phoneHash) });
  return new Response(bytes, {
    headers: { ...headers, "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${filename}"`, "Content-Length": String(bytes.length) },
  });
}
