// Shared by the server client, migration commands, and database tests.
import postgres from "postgres";

// verify-full: TLS with certificate and hostname verification (the default).
// disable: plaintext, for a database reachable only on a private network, such
// as a Coolify Postgres container on the same Docker network.
export type DatabaseSslMode = "verify-full" | "disable";

export type ConnectionOptions = {
  sslCa?: string;
  sslMode?: DatabaseSslMode;
  // Pool size. Scripts and tests rely on the single-connection default.
  max?: number;
};

type Env = Record<string, string | undefined>;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "postgres"]);
const MAX_POOL_SIZE = 100;

// Serverless platforms run many short-lived instances that each hold their own
// pool, so one connection per instance keeps the transaction pooler from
// filling up. A long-running Node server (Coolify, Docker) shares one pool
// across concurrent requests and needs more than one connection.
export function poolMaxFromEnv(env: Env = process.env): number {
  const raw = env.DATABASE_POOL_MAX?.trim();
  if (raw) {
    const value = /^\d{1,3}$/.test(raw) ? Number(raw) : Number.NaN;
    if (!(value >= 1 && value <= MAX_POOL_SIZE)) {
      throw new Error(`DATABASE_POOL_MAX must be a whole number from 1 to ${MAX_POOL_SIZE}.`);
    }
    return value;
  }
  return env.NETLIFY || env.AWS_LAMBDA_FUNCTION_NAME ? 1 : 10;
}

// Only this explicit setting turns TLS off. URL parameters such as
// ?sslmode=disable are stripped, so a leaked or edited connection string
// cannot downgrade a hosted connection. Leaving the variable unset returns
// undefined so local hosts keep their plaintext default, while setting
// verify-full explicitly enforces TLS even on local hosts such as "postgres".
export function sslModeFromEnv(env: Env = process.env): DatabaseSslMode | undefined {
  const raw = env.DATABASE_SSL_MODE?.trim().toLowerCase();
  if (!raw) return undefined;
  if (raw === "verify-full") return "verify-full";
  if (raw === "disable") return "disable";
  throw new Error('DATABASE_SSL_MODE must be "verify-full" or "disable".');
}

export function connectionOptionsFromEnv(env: Env = process.env): ConnectionOptions {
  return {
    sslCa: env.DATABASE_SSL_CA || undefined,
    sslMode: sslModeFromEnv(env),
    max: poolMaxFromEnv(env),
  };
}

export function createConnection(connectionString: string, options: ConnectionOptions = {}) {
  const url = new URL(connectionString);
  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new Error("DATABASE_URL must be a Postgres connection string.");
  }
  const local = LOCAL_HOSTS.has(url.hostname);
  url.searchParams.delete("sslmode");
  url.searchParams.delete("ssl");
  // An explicitly chosen sslMode always wins; local hosts default to plaintext only when unset.
  const plaintext = options.sslMode === "disable" || (options.sslMode === undefined && local);
  return postgres(url.toString(), {
    max: options.max ?? 1,
    prepare: false,
    ssl: plaintext ? false : { rejectUnauthorized: true, ...(options.sslCa ? { ca: options.sslCa } : {}) },
    idle_timeout: 20,
    connect_timeout: 10,
    onnotice: () => {},
  });
}
