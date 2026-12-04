// Pure client-IP parsing helpers shared by the server-only entry point and tests.
//
// Each reverse proxy appends the address it received a request from to
// X-Forwarded-For, so only the rightmost TRUST_PROXY_HOPS entries were written
// by our own infrastructure. Everything to their left is whatever the client
// sent and can be forged to dodge a per-IP rate limit. With one proxy in front
// of the app (Traefik on Coolify, Netlify's edge) the client is the last entry.
//
// TRUST_PROXY_HOPS=0 means nothing in front of the app is trusted, so the
// header is ignored. CLIENT_IP_HEADER names a single-value header that the
// proxy overwrites on every request (x-real-ip, cf-connecting-ip,
// x-nf-client-connection-ip); it is read first when configured.
import { isIP } from "node:net";

export const DEFAULT_TRUST_PROXY_HOPS = 1;
const MAX_TRUST_PROXY_HOPS = 10;
const HEADER_NAME = /^[a-z0-9-]{1,64}$/;

export type ClientIpOptions = {
  trustProxyHops: number;
  clientIpHeader: string | null;
};

export function trustProxyHopsFromEnv(env: Record<string, string | undefined> = process.env): number {
  const raw = env.TRUST_PROXY_HOPS?.trim();
  if (!raw || !/^\d{1,2}$/.test(raw)) return DEFAULT_TRUST_PROXY_HOPS;
  const hops = Number(raw);
  return hops <= MAX_TRUST_PROXY_HOPS ? hops : DEFAULT_TRUST_PROXY_HOPS;
}

export function clientIpOptionsFromEnv(env: Record<string, string | undefined> = process.env): ClientIpOptions {
  const header = env.CLIENT_IP_HEADER?.trim().toLowerCase() ?? "";
  return {
    trustProxyHops: trustProxyHopsFromEnv(env),
    clientIpHeader: HEADER_NAME.test(header) ? header : null,
  };
}

// Accepts a bare IPv4 or IPv6 address, tolerating the port or brackets some
// proxies add, and returns it normalized. Anything else is rejected.
export function normalizeIp(value: string | null | undefined): string | null {
  let candidate = value?.trim() ?? "";
  if (!candidate || candidate.length > 64) return null;
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(candidate);
  if (bracketed) candidate = bracketed[1];
  else if (/^[\d.]+:\d{1,5}$/.test(candidate)) candidate = candidate.slice(0, candidate.lastIndexOf(":"));
  if (!isIP(candidate)) return null;
  return candidate.toLowerCase();
}

export function clientIpFromHeaders(headers: Headers, options: ClientIpOptions = clientIpOptionsFromEnv()): string | null {
  if (options.clientIpHeader) {
    const direct = normalizeIp(headers.get(options.clientIpHeader));
    if (direct) return direct;
  }
  if (options.trustProxyHops === 0) return null;
  const entries = (headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) return null;
  // Fewer entries than trusted hops means every entry came from a trusted
  // proxy, so the leftmost one is the closest to the client.
  return normalizeIp(entries[Math.max(entries.length - options.trustProxyHops, 0)]);
}

// A rate-limit identifier. Requests without a trustworthy address share one
// bucket rather than each getting a fresh one.
export function clientIpKey(request: Request, options?: ClientIpOptions): string {
  return clientIpFromHeaders(request.headers, options) ?? "unknown";
}
