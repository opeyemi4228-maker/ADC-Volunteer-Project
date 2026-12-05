import { after } from "next/server";

import { clientIp } from "@/lib/auth";
import { createMessage, dispatch } from "@/lib/messages";
import { audit } from "@/lib/audit";
import { ok, fail, body, requirePower } from "@/lib/http";

// Recipients are queued here (one statement, even for millions); sending
// runs after the response, in workers (lib/messages.js).
export const maxDuration = 300;

export async function POST(request) {
  const { viewer, denied } = await requirePower("message");
  if (denied) return denied;
  const r = await createMessage(viewer, await body(request));
  if (r.error) return fail(422, r.error);
  await audit(viewer, "message_campaign", "message", r.id, { recipients: r.count, cost: r.cost, status: r.status }, await clientIp());
  if (r.status === "sending") after(() => dispatch(r.id));
  return ok(r);
}
