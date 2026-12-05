import { createHash } from "node:crypto";

import { one, run } from "./db.js";
import { memo } from "./memo.js";

/**
 * Figures every server shares: counts over the whole volunteers table that
 * would cost seconds of database time if each server, or each page view,
 * worked them out itself. At 10 million volunteers that difference is the
 * difference between one count a minute and thousands.
 *
 *   1. Each server keeps its own copy for a few seconds (lib/memo.js), so a
 *      crowd on one server sends one read, not one per visitor.
 *   2. Behind that, the figure lives in the shared_cache table. A server
 *      whose copy is older than `ttlMs` takes a short lease on the row, works
 *      the figure out once and stores it for every other server.
 *   3. While one server holds the lease, the others keep serving the last
 *      stored figure. Nobody waits and nobody repeats the work.
 *
 * Only for figures that are the same for everyone who asks with the same key
 * (the key must name the exact query: area, scope SQL and its parameters).
 * Values must survive JSON: numbers, strings, arrays and plain objects.
 */

const LEASE_SECONDS = 60;

/** A short, stable key for a query: its name plus a hash of everything it depends on. */
export function cacheKey(name, ...parts) {
  return `${name}:${createHash("sha256").update(JSON.stringify(parts)).digest("base64url").slice(0, 22)}`;
}

export function shared(key, ttlMs, fn, { localMs = Math.min(ttlMs, 15_000) } = {}) {
  return memo(`shared:${key}`, localMs, () => fromTable(key, ttlMs, fn));
}

async function fromTable(key, ttlMs, fn) {
  const row = await one(
    `SELECT value, computed_at > now() - make_interval(secs => :ttl) AS fresh FROM shared_cache WHERE key = :key`,
    { key, ttl: ttlMs / 1000 },
  );
  const stored = row && row.value !== "null" ? JSON.parse(row.value) : undefined;
  if (row?.fresh && stored !== undefined) return stored;

  // Take the lease: one server refreshes, the rest serve what is stored.
  const lease = row
    ? await one(
      `UPDATE shared_cache SET lease_until = now() + make_interval(secs => ${LEASE_SECONDS})
        WHERE key = :key AND (lease_until IS NULL OR lease_until < now()) RETURNING key`,
      { key },
    )
    : await one(
      `INSERT INTO shared_cache (key, value, computed_at, lease_until)
       VALUES (:key, 'null', 'epoch', now() + make_interval(secs => ${LEASE_SECONDS}))
       ON CONFLICT (key) DO NOTHING RETURNING key`,
      { key },
    );
  if (!lease && stored !== undefined) return stored;

  try {
    const value = await fn();
    await run(
      `INSERT INTO shared_cache (key, value, computed_at, lease_until) VALUES (:key, :value::jsonb, now(), NULL)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, computed_at = EXCLUDED.computed_at, lease_until = NULL`,
      { key, value: JSON.stringify(value ?? null) },
    );
    return value;
  } catch (error) {
    if (lease) await run("UPDATE shared_cache SET lease_until = NULL WHERE key = :key", { key }).catch(() => {});
    if (stored !== undefined) {
      console.error(`[cache] ${key.split(":")[0]} refresh failed, serving the last stored value:`, error.message);
      return stored;
    }
    throw error;
  }
}
