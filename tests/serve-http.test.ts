import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  closeGracefully,
  createStrapServer,
  HEADERS_TIMEOUT_MS,
  KEEP_ALIVE_TIMEOUT_MS,
  parseHost,
  REQUEST_TIMEOUT_MS,
  requestOrigin,
  requestPath,
  serverOptionsFromEnv,
} from "../scripts/serve-http.mjs";

const SITE = "https://strap.example.test";

test("host values are validated before they become the request origin", () => {
  for (const host of ["strap.example.test", "STRAP.example.test:443", "localhost:3000", "127.0.0.1:3000", "[::1]:3000", "strap_app:3000", "strap-db-abc123"]) {
    assert.ok(parseHost(host), host);
  }
  for (const host of ["", "a/b", "evil.example/path", "user@evil.example", "a b", "host:99999", "host:", "..", "a..b", "[::1", `${"a".repeat(262)}`, undefined]) {
    assert.equal(parseHost(host), null, String(host));
  }
});

test("the configured public origin wins for its host and the proxy scheme applies elsewhere", () => {
  const options = { ...serverOptionsFromEnv({ NEXT_PUBLIC_SITE_URL: SITE }), fallbackHost: "localhost:3000" };
  assert.equal(requestOrigin({ host: "strap.example.test" }, options), SITE);
  assert.equal(requestOrigin({ host: "strap.example.test", "x-forwarded-proto": "http" }, options), SITE);
  assert.equal(requestOrigin({ host: "legacy.example.test", "x-forwarded-proto": "https" }, options), "https://legacy.example.test");
  assert.equal(requestOrigin({ host: "legacy.example.test", "x-forwarded-proto": "HTTPS, http" }, options), "https://legacy.example.test");
  assert.equal(requestOrigin({ host: "127.0.0.1:3000" }, options), "http://127.0.0.1:3000");
  assert.equal(requestOrigin({ host: "legacy.example.test", "x-forwarded-proto": "javascript" }, options), "http://legacy.example.test");
  assert.equal(requestOrigin({ host: "internal:3000", "x-forwarded-host": "strap.example.test" }, options), SITE);
  assert.equal(requestOrigin({}, options), "http://localhost:3000");
  assert.equal(requestOrigin({ host: "a/b" }, options), null);
  assert.equal(requestOrigin({ host: "ok.example.test", "x-forwarded-host": "bad/host" }, options), null);
});

test("without a trusted proxy the forwarded headers are ignored", () => {
  const options = { ...serverOptionsFromEnv({ TRUST_PROXY_HOPS: "0" }), fallbackHost: "localhost:3000" };
  assert.equal(requestOrigin({ host: "app.example.test", "x-forwarded-proto": "https", "x-forwarded-host": "evil.example" }, options), "http://app.example.test");
});

test("absolute-form request targets keep only their path", () => {
  assert.equal(requestPath("/api/health?x=1"), "/api/health?x=1");
  assert.equal(requestPath("http://evil.example/api/app/state?x=1"), "/api/app/state?x=1");
  assert.equal(requestPath("*"), "/");
  assert.equal(requestPath(undefined), "/");
  assert.equal(requestPath("not a target"), null);
});

type Seen = { url: string; body: string; contentLength: string | null };

async function startServer(t: test.TestContext, env: Record<string, string>, handler?: (request: Request) => Promise<Response>) {
  const clientDir = mkdtempSync(join(tmpdir(), "strap-serve-"));
  writeFileSync(join(clientDir, "robots.txt"), "User-agent: *\n");
  writeFileSync(join(clientDir, "logo.png"), Buffer.alloc(2048, 7));
  writeFileSync(join(clientDir, "_headers"), "/*\n  X-Test-Static: yes\n");
  const seen: Seen[] = [];
  const errors: string[] = [];
  const server: Server = createStrapServer({
    clientDir,
    fallbackHost: "localhost:0",
    env,
    writeError: (message) => errors.push(message),
    fetchHandler: handler ?? (async (request) => {
      const body = await request.text();
      seen.push({ url: request.url, body, contentLength: request.headers.get("content-length") });
      return Response.json({ ok: true });
    }),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await closeGracefully(server, 100);
    rmSync(clientDir, { recursive: true, force: true });
  });
  return { server, port: (server.address() as AddressInfo).port, seen, errors };
}

function send(port: number, options: { method?: string; path?: string; headers?: Record<string, string | number>; body?: Buffer | string; chunks?: Buffer[] }) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method: options.method ?? "GET", path: options.path ?? "/", headers: options.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    // The server may answer 413 and close before the upload finishes.
    req.on("error", (error: NodeJS.ErrnoException) => (error.code === "EPIPE" || error.code === "ECONNRESET" ? undefined : reject(error)));
    if (options.chunks) {
      for (const chunk of options.chunks) req.write(chunk);
      req.end();
    } else {
      req.end(options.body);
    }
  });
}

function rawRequest(port: number, text: string) {
  return new Promise<string>((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(text));
    let response = "";
    socket.on("data", (chunk) => (response += chunk.toString("latin1")));
    socket.on("end", () => resolve(response));
    socket.on("error", reject);
  });
}

test("the app sees the public https origin behind a TLS-terminating proxy", async (t) => {
  const { port, seen } = await startServer(t, { NEXT_PUBLIC_SITE_URL: SITE });
  await send(port, { path: "/api/app/state?x=1", headers: { host: "strap.example.test" } });
  await send(port, { path: "/api/health", headers: { host: "legacy.example.test", "x-forwarded-proto": "https" } });
  await send(port, { path: "/api/health", headers: { host: `127.0.0.1:${port}` } });
  assert.deepEqual(seen.map((entry) => entry.url), [
    `${SITE}/api/app/state?x=1`,
    "https://legacy.example.test/api/health",
    `http://127.0.0.1:${port}/api/health`,
  ]);
});

test("a malformed Host header is answered with 400 instead of a crash", async (t) => {
  const { port, seen } = await startServer(t, {});
  const response = await rawRequest(port, "GET /api/health HTTP/1.1\r\nHost: evil.example/path\r\nConnection: close\r\n\r\n");
  assert.match(response, /^HTTP\/1\.1 400 /);
  assert.match(response, /"error":"bad_request"/);
  assert.equal(seen.length, 0);
});

test("HEAD on an uncompressed static file sends headers and no body", async (t) => {
  const { port } = await startServer(t, {});
  const head = await send(port, { method: "HEAD", path: "/logo.png" });
  assert.equal(head.status, 200);
  assert.equal(head.headers["content-length"], "2048");
  assert.equal(head.headers["x-test-static"], "yes");
  assert.equal(head.body.length, 0);
  const get = await send(port, { path: "/logo.png" });
  assert.equal(get.body.length, 2048);
  // The raw socket shows that HEAD wrote no body bytes after the headers.
  const raw = await rawRequest(port, "HEAD /logo.png HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
  assert.equal(raw.split("\r\n\r\n")[1], "");
  const compressed = await send(port, { method: "HEAD", path: "/robots.txt", headers: { "accept-encoding": "gzip" } });
  assert.equal(compressed.headers["content-encoding"], "gzip");
  assert.equal(compressed.body.length, 0);
});

test("request bodies over the limit are refused with 413", async (t) => {
  const { port, seen } = await startServer(t, { MAX_REQUEST_BODY_BYTES: "1024" });
  const declared = await send(port, { method: "POST", path: "/api/app/state", headers: { "content-type": "application/json" }, body: Buffer.alloc(2048, 97) });
  assert.equal(declared.status, 413);
  assert.deepEqual(JSON.parse(declared.body.toString()), { error: "payload_too_large" });
  const chunked = await send(port, { method: "POST", path: "/api/app/state", headers: { "transfer-encoding": "chunked" }, chunks: [Buffer.alloc(600, 97), Buffer.alloc(600, 98)] });
  assert.equal(chunked.status, 413);
  const allowed = await send(port, { method: "POST", path: "/api/app/state", headers: { "transfer-encoding": "chunked" }, chunks: [Buffer.from("he"), Buffer.from("llo")] });
  assert.equal(allowed.status, 200);
  assert.deepEqual(seen, [{ url: `http://127.0.0.1:${port}/api/app/state`, body: "hello", contentLength: "5" }]);
});

test("a client that disconnects mid-upload is dropped without reaching the app", async (t) => {
  const { port, seen, errors } = await startServer(t, {});
  await new Promise<void>((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write("POST /api/app/state HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\nonly-part");
      setTimeout(() => socket.destroy(), 50);
    });
    socket.on("close", () => resolve());
    socket.on("error", reject);
  });
  const after = await send(port, { method: "POST", path: "/api/app/state", body: "ok" });
  assert.equal(after.status, 200);
  assert.deepEqual(seen.map((entry) => entry.body), ["ok"]);
  assert.deepEqual(errors, []);
});

test("the default limit leaves room for full-state saves, avatars and skill bundles", () => {
  assert.equal(serverOptionsFromEnv({}).maxBodyBytes, 32 * 1024 * 1024);
  assert.equal(serverOptionsFromEnv({ MAX_REQUEST_BODY_BYTES: "abc" }).maxBodyBytes, 32 * 1024 * 1024);
  assert.equal(serverOptionsFromEnv({}).trustProxyHops, 1);
});

test("timeouts bound slow clients and shutdown waits for in-flight requests", async (t) => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { server, port } = await startServer(t, {}, async () => {
    await gate;
    return new Response("done");
  });
  assert.equal(server.keepAliveTimeout, KEEP_ALIVE_TIMEOUT_MS);
  assert.equal(server.headersTimeout, HEADERS_TIMEOUT_MS);
  assert.equal(server.requestTimeout, REQUEST_TIMEOUT_MS);
  assert.ok(server.headersTimeout > server.keepAliveTimeout);

  const inFlight = send(port, { path: "/slow" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  let closed = false;
  const closing = closeGracefully(server, 5_000).then(() => (closed = true));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(closed, false, "the server waits for the open request");
  release();
  const response = await inFlight;
  assert.equal(response.status, 200);
  assert.equal(response.body.toString(), "done");
  await closing;
  assert.equal(server.listening, false);
});
