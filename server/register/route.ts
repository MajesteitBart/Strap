import { isDatabaseConfigured } from "@/lib/env";
import { clientIpKey } from "@/lib/http/client-ip";
import { registerOAuthClient } from "@/lib/oauth";
import { isRegistrableRedirectUri } from "@/lib/oauth-redirect-uris";
import { checkRateLimit } from "@/lib/rate-limit";

// RFC 7591 Dynamic Client Registration. MCP clients self-register here with no
// pre-shared id, which is what makes "paste the URL" connect work for any
// client. Public clients only (no secret issued).

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
} as const;

const MAX_REDIRECT_URIS = 10;

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function POST(request: Request) {
  if (!isDatabaseConfigured()) {
    return Response.json(
      { error: "server_error" },
      { status: 503, headers: CORS_HEADERS }
    );
  }

  const verdict = checkRateLimit({
    scope: "oauth-register",
    identifier: clientIpKey(request),
    limit: 20,
    windowMs: 60_000,
  });
  if (!verdict.ok) {
    return Response.json(
      { error: "too_many_requests" },
      {
        status: 429,
        headers: { ...CORS_HEADERS, "Retry-After": String(verdict.retryAfterSeconds) },
      }
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return Response.json(
      { error: "invalid_client_metadata" },
      { status: 400, headers: CORS_HEADERS }
    );
  }

  const redirectUris = body.redirect_uris;
  if (
    !Array.isArray(redirectUris) ||
    redirectUris.length === 0 ||
    redirectUris.length > MAX_REDIRECT_URIS ||
    !redirectUris.every(isRegistrableRedirectUri)
  ) {
    return Response.json(
      {
        error: "invalid_redirect_uri",
        error_description:
          "redirect_uris must be a non-empty array of https, loopback http or private-use scheme URLs without a fragment.",
      },
      { status: 400, headers: CORS_HEADERS }
    );
  }

  const clientName =
    typeof body.client_name === "string" ? body.client_name : undefined;

  const client = await registerOAuthClient({
    clientName,
    redirectUris: redirectUris as string[],
  });

  return Response.json(
    {
      client_id: client.clientId,
      client_name: client.clientName,
      redirect_uris: client.redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
    { status: 201, headers: CORS_HEADERS }
  );
}
