import assert from "node:assert/strict";
import test from "node:test";
import { connectionOptionsFromEnv, createConnection, poolMaxFromEnv, sslModeFromEnv } from "../lib/db/connection.ts";

test("hosted connections enforce verified TLS despite URL overrides", async () => {
  const db = createConnection("postgres://user:password@database.example.test/db?sslmode=disable&ssl=false", { sslCa: "test certificate authority" });
  try {
    assert.deepEqual(db.options.ssl, { rejectUnauthorized: true, ca: "test certificate authority" });
    assert.equal(db.options.prepare, false);
    assert.equal(db.options.max, 1);
  } finally {
    await db.end();
  }
});

test("private certificate authorities are scoped to their connection", async () => {
  const db = createConnection("postgres://user:password@database.example.test/db");
  try {
    assert.deepEqual(db.options.ssl, { rejectUnauthorized: true });
  } finally {
    await db.end();
  }
});

test("pool size defaults to one on serverless platforms and ten on a long-running server", () => {
  assert.equal(poolMaxFromEnv({}), 10);
  assert.equal(poolMaxFromEnv({ NETLIFY: "true" }), 1);
  assert.equal(poolMaxFromEnv({ AWS_LAMBDA_FUNCTION_NAME: "strap" }), 1);
  assert.equal(poolMaxFromEnv({ DATABASE_POOL_MAX: "4" }), 4);
  assert.equal(poolMaxFromEnv({ DATABASE_POOL_MAX: " 25 ", NETLIFY: "true" }), 25);
  for (const value of ["0", "-1", "1.5", "abc", "101", "1e2"]) {
    assert.throws(() => poolMaxFromEnv({ DATABASE_POOL_MAX: value }), /DATABASE_POOL_MAX/, value);
  }
});

test("TLS can be turned off only by DATABASE_SSL_MODE=disable", async () => {
  assert.equal(sslModeFromEnv({}), undefined);
  assert.equal(sslModeFromEnv({ DATABASE_SSL_MODE: "verify-full" }), "verify-full");
  assert.equal(sslModeFromEnv({ DATABASE_SSL_MODE: "DISABLE" }), "disable");
  for (const value of ["require", "prefer", "allow", "off"]) {
    assert.throws(() => sslModeFromEnv({ DATABASE_SSL_MODE: value }), /DATABASE_SSL_MODE/, value);
  }

  // A Coolify-style internal hostname connects in plaintext once opted in.
  const internal = createConnection("postgres://user:password@strap-db-abc123:5432/strap", connectionOptionsFromEnv({ DATABASE_SSL_MODE: "disable", DATABASE_POOL_MAX: "5" }));
  try {
    assert.equal(internal.options.ssl, false);
    assert.equal(internal.options.max, 5);
  } finally {
    await internal.end();
  }

  // Without the setting the same host still requires verified TLS.
  const hosted = createConnection("postgres://user:password@strap-db-abc123:5432/strap?sslmode=disable", connectionOptionsFromEnv({ DATABASE_SSL_CA: "ca" }));
  try {
    assert.deepEqual(hosted.options.ssl, { rejectUnauthorized: true, ca: "ca" });
    assert.equal(hosted.options.max, 10);
  } finally {
    await hosted.end();
  }

  // Local hosts default to plaintext only when DATABASE_SSL_MODE is unset; explicit verify-full forces TLS.
  const localDefault = createConnection("postgres://user:password@postgres:5432/strap", connectionOptionsFromEnv({}));
  const localVerified = createConnection("postgres://user:password@postgres:5432/strap", connectionOptionsFromEnv({ DATABASE_SSL_MODE: "verify-full" }));
  try {
    assert.equal(localDefault.options.ssl, false);
    assert.deepEqual(localVerified.options.ssl, { rejectUnauthorized: true });
  } finally {
    await localDefault.end();
    await localVerified.end();
  }
});
