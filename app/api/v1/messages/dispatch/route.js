import { timingSafeEqual } from "node:crypto";
import { after } from "next/server";

import { dispatch } from "@/lib/messages";

/**
 * POST /api/v1/messages/dispatch { id }: one more delivery worker for a
 * message that is still sending. Called by the site itself (lib/messages.js
 * handOver) when a worker runs out of time, and by the nightly maintenance
 * run. Server-to-server only: it needs CRON_SECRET.
 *
 * It answers at once and works after the response, so the worker that called
 * it can finish too.
 */
export const maxDuration = 300;

export async function POST(request) {
  const expected = process.env.CRON_SECRET ? `Bearer ${process.env.CRON_SECRET}` : "";
  const supplied = request.headers.get("authorization") ?? "";
  const a = Buffer.from(expected), b = Buffer.from(supplied);
  if (!expected || a.length !== b.length || !timingSafeEqual(a, b)) return new Response("Unauthorized", { status: 401 });
  const { id } = await request.json().catch(() => ({}));
  if (typeof id !== "string" || !id) return Response.json({ error: "Give the message id." }, { status: 400 });
  // Leave room under the 300 s limit for the hand-over call at the end.
  after(() => dispatch(id, { budgetMs: 270_000 }));
  return Response.json({ ok: true }, { status: 202 });
}
