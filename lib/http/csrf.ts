// Cross-site request protection for cookie-authenticated server routes.
//
// The session cookie is SameSite=Lax, which still lets a top-level form POST
// from another site reach handlers such as /authorize/decision. Every
// state-changing request that carries a cookie must therefore prove it came
// from this app: the browser-set Sec-Fetch-Site header, or failing that the
// Origin header, has to match. Server functions are covered separately by
// Start's own CSRF middleware (src/start.ts).

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// Routes that never authenticate with the session cookie. They take bearer
// tokens, OAuth client credentials or a shared secret, so a cross-site caller
// gains nothing, and their real clients (agents, CLIs, schedulers) do not send
// browser origin headers. Better Auth checks Origin itself under /api/auth.
export const CROSS_SITE_EXEMPT_PREFIXES = [
  "/mcp",
  "/api/strap",
  "/api/creed",
  "/token",
  "/register",
  "/revoke",
  "/device/authorize",
  "/api/internal",
  "/api/auth",
] as const;

// Protection is on by default: a new cookie-authenticated route is covered
// without being listed anywhere. The router matches paths case-insensitively,
// so the comparison is too.
export function needsSameOriginCheck(method: string, pathname: string): boolean {
  if (SAFE_METHODS.has(method.toUpperCase())) return false;
  const path = pathname.toLowerCase();
  return !CROSS_SITE_EXEMPT_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

function originOf(value: string | undefined): string | null {
  if (!value?.trim()) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

// The request's own origin plus the configured public origins, so a proxy that
// reports the wrong scheme or host does not lock out the real site.
export function allowedOrigins(request: Request, env: Record<string, string | undefined> = process.env): Set<string> {
  const origins = new Set<string>();
  for (const candidate of [request.url, env.NEXT_PUBLIC_SITE_URL, env.BETTER_AUTH_URL]) {
    const origin = originOf(candidate);
    if (origin) origins.add(origin);
  }
  return origins;
}

export function isSameOriginRequest(request: Request, origins: ReadonlySet<string>): boolean {
  const site = request.headers.get("sec-fetch-site");
  // Browsers set Sec-Fetch-Site and page scripts cannot change it.
  if (site === "same-origin") return true;
  if (site === "same-site" || site === "cross-site") return false;
  const origin = request.headers.get("origin");
  if (origin !== null) return origins.has(origin);
  // No browser provenance at all. That is a script or CLI, which cannot hold a
  // victim's cookies, so it is only accepted when it sends none.
  return !request.headers.has("cookie");
}

export function crossSiteRejection(
  request: Request,
  pathname: string,
  env: Record<string, string | undefined> = process.env,
): Response | null {
  if (!needsSameOriginCheck(request.method, pathname)) return null;
  if (isSameOriginRequest(request, allowedOrigins(request, env))) return null;
  return Response.json(
    { error: "cross_site_request", error_description: "This request must come from the Strap app." },
    { status: 403, headers: { "Cache-Control": "private, no-store" } },
  );
}
