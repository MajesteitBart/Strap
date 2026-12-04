// HTTP layer of the production server (scripts/serve.mjs). It lives in its own
// module so tests can run it against a stub app and a temporary client folder.
//
// Requests are served the way Netlify does: a file in the client folder wins
// (with the headers from its _headers file, and /path served from /path.html),
// and everything else goes to the server build's fetch handler. Text responses
// are compressed like a CDN would.
//
// Behind a TLS-terminating proxy such as Traefik on Coolify, the request URL
// handed to the app must carry the public https origin, or OAuth callbacks,
// GitHub redirects and same-origin checks see http:// and fail.
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import { Readable } from "node:stream";
import { brotliCompressSync, constants, createBrotliCompress, createGzip, gzipSync } from "node:zlib";

// Room for full-state /api/app/state autosaves (up to 500 proposals and 500
// activity entries with before/after content), 3 MiB avatars and 10 MiB skill
// bundles plus encoding overhead, while an unbounded upload is refused before
// it reaches the app.
export const DEFAULT_MAX_BODY_BYTES = 32 * 1024 * 1024;
export const DEFAULT_TRUST_PROXY_HOPS = 1;
// Slightly above common proxy idle timeouts so the proxy, not Node, closes
// idle keep-alive connections first; headersTimeout must exceed it.
export const KEEP_ALIVE_TIMEOUT_MS = 65_000;
export const HEADERS_TIMEOUT_MS = 66_000;
export const REQUEST_TIMEOUT_MS = 120_000;
// Docker sends SIGKILL 10 seconds after SIGTERM.
export const SHUTDOWN_TIMEOUT_MS = 8_000;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml",
  ".webmanifest": "application/manifest+json",
};

const COMPRESSIBLE = /^(text\/|application\/(json|javascript|xml|manifest\+json)|image\/svg\+xml)/;
const HOST_VALUE = /^(?:[a-z0-9_](?:[a-z0-9_.-]*[a-z0-9_])?\.?|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

/** @param {string | undefined} raw @param {number} fallback @param {number} max */
function boundedInteger(raw, fallback, max) {
  const value = raw?.trim();
  if (!value || !/^\d+$/.test(value)) return fallback;
  const parsed = Number(value);
  return parsed <= max ? parsed : fallback;
}

/** @param {string | undefined} value */
function httpOrigin(value) {
  if (!value?.trim()) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * Server settings read once at startup.
 * @param {Record<string, string | undefined>} env
 */
export function serverOptionsFromEnv(env = process.env) {
  const configuredOrigins = [...new Set([env.NEXT_PUBLIC_SITE_URL, env.BETTER_AUTH_URL].map(httpOrigin).filter((origin) => origin !== null))];
  return {
    configuredOrigins,
    trustProxyHops: boundedInteger(env.TRUST_PROXY_HOPS, DEFAULT_TRUST_PROXY_HOPS, 10),
    maxBodyBytes: boundedInteger(env.MAX_REQUEST_BODY_BYTES, DEFAULT_MAX_BODY_BYTES, 1024 * 1024 * 1024) || DEFAULT_MAX_BODY_BYTES,
  };
}

/**
 * A Host or X-Forwarded-Host value: a DNS name or bracketed IPv6 address with
 * an optional port. Returns it lowercased, or null when it is malformed.
 * @param {string | undefined} value
 */
export function parseHost(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 261) return null;
  if (!HOST_VALUE.test(value) || value.includes("..")) return null;
  const port = /:(\d{1,5})$/.exec(value.startsWith("[") ? value.slice(value.indexOf("]")) : value);
  if (port && Number(port[1]) > 65535) return null;
  try {
    new URL(`http://${value}`);
  } catch {
    return null;
  }
  return value.toLowerCase();
}

/** @param {string | string[] | undefined} value */
function firstHeaderValue(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw?.split(",")[0]?.trim() || undefined;
}

/**
 * The public origin for a request, or null when its host is malformed.
 *
 * A host that matches NEXT_PUBLIC_SITE_URL or BETTER_AUTH_URL takes the
 * configured origin, so the scheme is right even if the proxy omits
 * X-Forwarded-Proto. Any other host (a compatibility domain, an internal health
 * check) uses X-Forwarded-Proto, restricted to http and https, when a trusted
 * proxy sits in front (TRUST_PROXY_HOPS above 0), and plain http otherwise.
 *
 * @param {import("node:http").IncomingHttpHeaders} headers
 * @param {{ configuredOrigins: string[], trustProxyHops: number, fallbackHost: string }} options
 */
export function requestOrigin(headers, { configuredOrigins, trustProxyHops, fallbackHost }) {
  const hostHeader = headers.host;
  if (hostHeader !== undefined && !parseHost(hostHeader)) return null;
  const forwardedHost = trustProxyHops > 0 ? firstHeaderValue(headers["x-forwarded-host"]) : undefined;
  const host = parseHost(forwardedHost ?? hostHeader ?? fallbackHost);
  if (!host) return null;
  const configured = configuredOrigins.find((origin) => new URL(origin).host === new URL(`http://${host}`).host);
  if (configured) return configured;
  const forwardedProto = trustProxyHops > 0 ? firstHeaderValue(headers["x-forwarded-proto"])?.toLowerCase() : undefined;
  const scheme = forwardedProto === "https" || forwardedProto === "http" ? forwardedProto : "http";
  return new URL(`${scheme}://${host}`).origin;
}

/**
 * Path and query from the request target. Absolute-form targets keep only
 * their path, so a client cannot pick the origin through the request line.
 * @param {string | undefined} target
 */
export function requestPath(target) {
  if (!target || target === "*") return "/";
  if (target.startsWith("/")) return target;
  try {
    const url = new URL(target);
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

class PayloadTooLargeError extends Error {}
class ClientClosedError extends Error {}

/**
 * Reads the whole body, refusing it as soon as it passes the limit.
 * @param {import("node:http").IncomingMessage} request
 * @param {number} limit
 * @returns {Promise<Buffer>}
 */
function readBody(request, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (/** @type {Error | null} */ error) => {
      if (settled) return;
      settled = true;
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
      request.off("close", onClose);
      if (error) {
        // Discard the rest of the upload; the response closes the connection.
        request.resume();
        reject(error);
      } else {
        resolve(Buffer.concat(chunks));
      }
    };
    const onData = (/** @type {Buffer} */ chunk) => {
      size += chunk.length;
      if (size > limit) finish(new PayloadTooLargeError());
      else chunks.push(chunk);
    };
    const onEnd = () => finish(null);
    // A client that disconnects mid-upload surfaces as ECONNRESET or a close
    // without "end". Neither is a server fault worth logging.
    const onError = (/** @type {NodeJS.ErrnoException} */ error) => finish(error.code === "ECONNRESET" ? new ClientClosedError() : error);
    const onClose = () => finish(new ClientClosedError());
    request.on("data", onData);
    request.on("end", onEnd);
    request.on("error", onError);
    request.on("close", onClose);
  });
}

/**
 * @param {import("node:http").ServerResponse} response
 * @param {number} status
 * @param {string} error
 */
function sendError(response, status, error) {
  if (response.headersSent) return response.end();
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json");
  response.setHeader("Cache-Control", "no-store");
  if (status === 413 || status === 400) response.setHeader("Connection", "close");
  response.end(JSON.stringify({ error }));
}

/** @param {string} clientDir */
function readHeaderRules(clientDir) {
  // Netlify _headers format: a path pattern line, then indented "Name: value" lines.
  const file = join(clientDir, "_headers");
  if (!existsSync(file)) return [];
  /** @type {Array<{ pattern: string, headers: Array<[string, string]> }>} */
  const rules = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (!/^\s/.test(line)) {
      rules.push({ pattern: line.trim(), headers: [] });
    } else if (rules.length) {
      const index = line.indexOf(":");
      rules.at(-1)?.headers.push([line.slice(0, index).trim(), line.slice(index + 1).trim()]);
    }
  }
  return rules;
}

/** @param {string} pattern @param {string} pathname */
function matches(pattern, pathname) {
  if (pattern.endsWith("/*")) return pathname.startsWith(pattern.slice(0, -1));
  return pattern === pathname;
}

/**
 * @param {{
 *   fetchHandler: (request: Request) => Promise<Response>,
 *   clientDir: string,
 *   fallbackHost: string,
 *   env?: Record<string, string | undefined>,
 *   writeError?: (message: string) => void,
 * }} options
 */
export function createStrapServer({ fetchHandler, clientDir, fallbackHost, env = process.env, writeError = (message) => process.stderr.write(message) }) {
  const settings = serverOptionsFromEnv(env);
  const headerRules = readHeaderRules(clientDir);

  /** @param {string} pathname */
  function staticFileFor(pathname) {
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return null;
    }
    if (decoded.includes("\0")) return null;
    const candidates = decoded.endsWith("/") ? [join(decoded, "index.html")] : [decoded, `${decoded}.html`];
    for (const candidate of candidates) {
      const file = normalize(join(clientDir, candidate));
      if (!file.startsWith(clientDir + sep)) continue;
      if (file === join(clientDir, "_headers")) continue;
      if (existsSync(file) && statSync(file).isFile()) return file;
    }
    return null;
  }

  /** @param {import("node:http").IncomingMessage} request @param {string | null} contentType */
  function pickEncoding(request, contentType) {
    if (!contentType || !COMPRESSIBLE.test(contentType)) return null;
    const accepted = request.headers["accept-encoding"] ?? "";
    if (/\bbr\b/.test(accepted)) return "br";
    if (/\bgzip\b/.test(accepted)) return "gzip";
    return null;
  }

  // Build output never changes while the server runs, so each file is
  // compressed once.
  /** @type {Map<string, Buffer>} */
  const compressedFiles = new Map();
  /** @param {string} file @param {string} encoding */
  function compressedFile(file, encoding) {
    const key = `${encoding}:${file}`;
    let bytes = compressedFiles.get(key);
    if (!bytes) {
      const raw = readFileSync(file);
      bytes = encoding === "br"
        ? brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } })
        : gzipSync(raw, { level: 9 });
      compressedFiles.set(key, bytes);
    }
    return bytes;
  }

  /**
   * @param {import("node:http").IncomingMessage} request
   * @param {import("node:http").ServerResponse} response
   * @param {string} pathname
   * @param {string} file
   */
  function sendStatic(request, response, pathname, file) {
    const contentType = MIME[/** @type {keyof typeof MIME} */ (extname(file))] ?? "application/octet-stream";
    response.statusCode = 200;
    response.setHeader("Content-Type", contentType);
    response.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
    for (const rule of headerRules) {
      if (matches(rule.pattern, pathname)) for (const [name, value] of rule.headers) response.setHeader(name, value);
    }
    const encoding = pickEncoding(request, contentType);
    if (!encoding) {
      response.setHeader("Content-Length", statSync(file).size);
      if (request.method === "HEAD") return response.end();
      return createReadStream(file).pipe(response);
    }
    const body = compressedFile(file, encoding);
    response.setHeader("Content-Encoding", encoding);
    response.setHeader("Vary", "Accept-Encoding");
    response.setHeader("Content-Length", body.length);
    response.end(request.method === "HEAD" ? undefined : body);
  }

  /**
   * @param {import("node:http").IncomingMessage} request
   * @param {import("node:http").ServerResponse} response
   * @param {URL} url
   */
  async function sendDynamic(request, response, url) {
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (Array.isArray(value)) for (const item of value) headers.append(name, item);
      else if (value !== undefined) headers.set(name, value);
    }
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    let body;
    if (hasBody) {
      body = await readBody(request, settings.maxBodyBytes);
      headers.delete("transfer-encoding");
      headers.set("content-length", String(body.length));
    }
    const webRequest = new Request(url, { method: request.method, headers, body });
    const webResponse = await fetchHandler(webRequest);
    response.statusCode = webResponse.status;
    for (const [name, value] of webResponse.headers) {
      if (name === "set-cookie") continue;
      response.setHeader(name, value);
    }
    const cookies = webResponse.headers.getSetCookie();
    if (cookies.length) response.setHeader("Set-Cookie", cookies);
    if (!webResponse.body || request.method === "HEAD") return response.end();
    const encoding = webResponse.headers.has("content-encoding") ? null : pickEncoding(request, webResponse.headers.get("content-type"));
    if (!encoding) return Readable.fromWeb(/** @type {import("node:stream/web").ReadableStream} */ (webResponse.body)).pipe(response);
    response.setHeader("Content-Encoding", encoding);
    response.appendHeader("Vary", "Accept-Encoding");
    response.removeHeader("Content-Length");
    // Fast settings and per-chunk flushing keep streamed HTML streaming.
    const compressor = encoding === "br"
      ? createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 4 }, flush: constants.BROTLI_OPERATION_FLUSH })
      : createGzip({ level: 6, flush: constants.Z_SYNC_FLUSH });
    Readable.fromWeb(/** @type {import("node:stream/web").ReadableStream} */ (webResponse.body)).pipe(compressor).pipe(response);
  }

  const server = createServer((request, response) => {
    const path = requestPath(request.url);
    const origin = requestOrigin(request.headers, { ...settings, fallbackHost });
    let url;
    try {
      url = path && origin ? new URL(`${origin}${path}`) : null;
    } catch {
      url = null;
    }
    if (!url) return sendError(response, 400, "bad_request");
    const declaredLength = Number(request.headers["content-length"] ?? 0);
    if (declaredLength > settings.maxBodyBytes) return sendError(response, 413, "payload_too_large");
    const file = request.method === "GET" || request.method === "HEAD" ? staticFileFor(url.pathname) : null;
    if (file) return sendStatic(request, response, url.pathname, file);
    sendDynamic(request, response, url).catch((error) => {
      if (error instanceof PayloadTooLargeError) return sendError(response, 413, "payload_too_large");
      if (error instanceof ClientClosedError) return response.destroy();
      writeError(`${error?.stack ?? error}\n`);
      sendError(response, 500, "server_error");
    });
  });
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  return server;
}

/**
 * Stops accepting connections, lets in-flight requests finish and resolves
 * once the server has closed. Connections still open after the timeout
 * (long-lived streams) are cut so the process can exit before Docker kills it.
 * @param {import("node:http").Server} server
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
export function closeGracefully(server, timeoutMs = SHUTDOWN_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => server.closeAllConnections(), timeoutMs);
    // Keep-alive connections go idle once their last response is sent; close
    // them then instead of waiting for the keep-alive timeout.
    const sweep = setInterval(() => server.closeIdleConnections(), 200);
    timer.unref();
    sweep.unref();
    server.close(() => {
      clearTimeout(timer);
      clearInterval(sweep);
      resolve();
    });
    server.closeIdleConnections();
  });
}
