/**
 * Launch switches.
 *
 * SIGN_IN_OPEN: public sign-in for volunteers. On by default: "Sign in" shows
 * in the navbar and /login works. Set NEXT_PUBLIC_SIGN_IN_OPEN=0 on the host
 * and redeploy to close it: the site then shows no volunteer "Sign in" links,
 * /login sends people to Join, and the volunteer sign-in API refuses. The
 * coordinator page /signin always works and is linked from the footer.
 * (NEXT_PUBLIC_ values are read at build time, so a redeploy is required.)
 */
export const SIGN_IN_OPEN = process.env.NEXT_PUBLIC_SIGN_IN_OPEN !== "0";
