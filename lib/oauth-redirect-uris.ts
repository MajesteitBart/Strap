// Which redirect URIs a client may register through dynamic client
// registration (RFC 7591).
//
// Authorization codes travel in the redirect, so a plaintext http:// callback on
// a public host would expose them to anyone on the network path. Plain http is
// accepted only for loopback, where native apps listen on an ephemeral port
// (RFC 8252 section 7.3). Web clients must use https. Native clients such as
// Cursor register a private-use scheme (cursor://), which RFC 8252 section 7.1
// allows, so other schemes stay open apart from those that can run or smuggle
// content if a redirect target is ever mishandled.

const MAX_REDIRECT_URI_LENGTH = 2048;
const BLOCKED_SCHEMES = new Set(["javascript", "data", "vbscript", "file", "blob", "about", "filesystem"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isRegistrableRedirectUri(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_REDIRECT_URI_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  // RFC 6749 section 3.1.2: a redirect URI must not include a fragment.
  if (value.includes("#")) return false;
  const scheme = url.protocol.slice(0, -1).toLowerCase();
  if (BLOCKED_SCHEMES.has(scheme)) return false;
  if (scheme === "https") return url.hostname.length > 0;
  if (scheme === "http") return LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  return scheme.length > 0;
}
