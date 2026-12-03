/**
 * A small per-server cache for public numbers that every visitor sees the same
 * way (home page counts, map counts). Three guarantees, so a crowd or a flood
 * of requests cannot overload the database:
 *
 *   - Fresh for `ttlMs`: within that time the stored value is returned with no query.
 *   - One query at a time: when it expires, concurrent callers share one refresh
 *     instead of each starting their own.
 *   - Stale on error: if a refresh fails (database busy or down), the last good
 *     value keeps being served for up to `staleMs`, and the next refresh is
 *     tried no sooner than 5 seconds later.
 *
 * Never use it for anything that differs per person.
 */
const entries = (globalThis.__adcMemo ??= new Map()); // key -> { value, at, pending, retryAt }
const MAX_KEYS = 2000;

export async function memo(key, ttlMs, fn, { staleMs = 30 * 60_000 } = {}) {
  const now = Date.now();
  let e = entries.get(key);
  if (e && "value" in e && now - e.at < ttlMs) return e.value;
  if (!e) {
    if (entries.size >= MAX_KEYS) entries.delete(entries.keys().next().value);
    e = {};
    entries.set(key, e);
  }
  const hasStale = "value" in e && now - e.at < staleMs;
  if (hasStale && e.retryAt && now < e.retryAt) return e.value;
  if (!e.pending) {
    e.pending = (async () => {
      try {
        const value = await fn();
        Object.assign(e, { value, at: Date.now(), retryAt: 0 });
        return value;
      } catch (error) {
        e.retryAt = Date.now() + 5_000;
        throw error;
      } finally {
        e.pending = null;
      }
    })();
  }
  if (!hasStale) return e.pending;
  // Someone is refreshing already or we just started: serve the last good value now.
  e.pending.catch((error) => console.error(`[memo] ${key} refresh failed, serving last good value:`, error.message));
  return e.value;
}

/** For tests. */
export function clearMemo() {
  entries.clear();
}
