// Production server for the built app (`npm run build && npm start`), used by
// the Docker image on Coolify, CI and local verification. The HTTP handling
// (static files, compression, request origin, body limit, timeouts) lives in
// scripts/serve-http.mjs.
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { closeGracefully, createStrapServer } from "./serve-http.mjs";

const root = resolve(import.meta.dirname, "..");
const app = (await import(pathToFileURL(join(root, "dist/server/server.js")).href)).default;
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "localhost";

const server = createStrapServer({
  fetchHandler: (request) => app.fetch(request, { context: {} }),
  clientDir: join(root, "dist/client"),
  fallbackHost: `${host}:${port}`,
});

server.listen(port, host, () => {
  process.stdout.write(`Strap listening on http://${host}:${port}\n`);
});

// Coolify and Docker stop containers with SIGTERM; Ctrl+C sends SIGINT. A
// second signal while closing exits at once.
let closing = false;
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    if (closing) process.exit(1);
    closing = true;
    process.stdout.write(`${signal} received, finishing open requests.\n`);
    closeGracefully(server).then(() => process.exit(0));
  });
}
