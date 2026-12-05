const WEBHOOKS = new Set(['/api/v1/whatsapp/webhook', '/api/v1/ussd/callback', '/api/v1/sms/delivery', '/api/v1/messages/dispatch']);

/** The site's address with and without "www.", so both forms of the domain work. */
function siteOrigins(siteUrl) {
  if (!siteUrl) return [];
  try {
    const u = new URL(siteUrl);
    const twin = new URL(siteUrl);
    twin.hostname = u.hostname.startsWith('www.') ? u.hostname.slice(4) : `www.${u.hostname}`;
    return [u.origin, twin.origin];
  } catch { return []; }
}

/**
 * True for a state-changing request sent by another website (cross-site
 * request forgery). Requests made by the site's own pages always pass,
 * whichever address the visitor used (with or without www, or the host's own
 * domain): browsers mark those "same-origin", and their Origin matches the
 * address the request was sent to.
 */
export function unsafeOrigin(request, siteUrl) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return false;
  if (WEBHOOKS.has(new URL(request.url).pathname)) return false; // verified by their own provider credentials
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite === 'cross-site') return true;
  if (fetchSite === 'same-origin') return false;
  const origin = request.headers.get('origin');
  if (!origin) return false; // non-browser API clients; authentication still applies
  try {
    const from = new URL(origin).origin;
    const self = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
    const own = [new URL(request.url).origin, ...(self ? [`${new URL(request.url).protocol}//${self}`] : [])];
    return ![...siteOrigins(siteUrl), ...own].includes(from);
  } catch { return true; }
}
