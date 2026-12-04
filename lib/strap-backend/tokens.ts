// Legacy per-user HTTP tokens: reading, upgrading, encrypting and verifying
// them by hash.

import * as tables from "@/db/schema/application";
import { authorizeValues } from "@/lib/authz/policies";
import type { DatabaseContext } from "@/lib/db/context";
import { conflictSet, exactlyOne, maybeOne, query } from "@/lib/db/query";
import { serviceContext } from "@/lib/db/service";
import { encryptSecret, hashSecret } from "@/lib/secret-crypto";
import { and, eq } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import type { TokenRow } from "./types";
import { assertNoError, resolveSecret, wait } from "./helpers";
import "server-only";

async function readTokenRow(client: DatabaseContext, userId: string) {
  const { data, error } = await query(client, tables.creed_tokens, "select", (database, scope) => database.select().from(tables.creed_tokens).where(and(scope, eq(tables.creed_tokens.user_id, userId)))).then(maybeOne);

  assertNoError(error, "Could not load Strap tokens.");
  const row = (data as TokenRow | null) ?? null;
  return row ? resolveTokenRow(row) : null;
}

function generateToken(prefix: "xt_read" | "xt_proposal" | "xt_direct") {
  return `${prefix}_${randomBytes(18).toString("hex")}`;
}

function tokenFields(token: string) {
  return {
    token,
    hash: hashSecret(token),
    encrypted: encryptSecret(token),
  };
}

export function resolveTokenRow(row: TokenRow) {
  return {
    ...row,
    read_token: resolveSecret(row.encrypted_read_token, "read token"),
    proposal_token: resolveSecret(
      row.encrypted_proposal_token,
      "proposal token",
    ),
    direct_edit_token: resolveSecret(
      row.encrypted_direct_edit_token,
      "direct edit token",
    ),
  };
}

// `current` is the already-read row (null when there is none); omit it to read.
export async function ensureTokenRow(client: DatabaseContext, userId: string, current?: TokenRow | null) {
  const db = client;
  const data = current === undefined ? await readTokenRow(db, userId) : current;

  if (data) {
    // Trigger upgrade when the row is legacy (any hash / ciphertext
    // column missing) OR when a resolved token is empty - the latter
    // means `resolveSecret` couldn't decrypt the stored ciphertext,
    // typically because `CREED_ENCRYPTION_SECRET` was rotated. Either
    // way, regenerate fresh tokens with the current key.
    if (
      !data.read_token ||
      !data.proposal_token ||
      !data.direct_edit_token ||
      !data.read_token_hash ||
      !data.proposal_token_hash ||
      !data.direct_edit_token_hash ||
      !data.encrypted_read_token ||
      !data.encrypted_proposal_token ||
      !data.encrypted_direct_edit_token
    ) {
      const read = tokenFields(data.read_token || generateToken("xt_read"));
      const proposal = tokenFields(
        data.proposal_token || generateToken("xt_proposal"),
      );
      const directEdit = tokenFields(
        data.direct_edit_token || generateToken("xt_direct"),
      );
      const { data: upgradedRow, error: upgradeError } = await query(db, tables.creed_tokens, "update", async (database, scope) => {
    const values = {
          // Mirror the encrypted blob into the legacy plaintext columns so
          // we satisfy any lingering NOT NULL / UNIQUE constraints in
          // databases that haven't applied 20260502130000. The blob is
          // ciphertext, never decoded - `resolveSecret` only reads
          // `encrypted_*`, so nothing readable lives in this slot.
          read_token: read.encrypted,
          proposal_token: proposal.encrypted,
          direct_edit_token: directEdit.encrypted,
          read_token_hash: read.hash,
          proposal_token_hash: proposal.hash,
          direct_edit_token_hash: directEdit.hash,
          encrypted_read_token: read.encrypted,
          encrypted_proposal_token: proposal.encrypted,
          encrypted_direct_edit_token: directEdit.encrypted,
          updated_at: new Date().toISOString(),
        } as Partial<typeof tables.creed_tokens.$inferInsert>;
    await authorizeValues(db, tables.creed_tokens, "update", values);
    return database.update(tables.creed_tokens).set(values).where(and(scope, eq(tables.creed_tokens.user_id, userId))).returning();
  }).then(exactlyOne);

      assertNoError(upgradeError, "Could not upgrade Strap tokens.");
      return resolveTokenRow(upgradedRow as TokenRow);
    }

    return data;
  }

  const now = new Date().toISOString();
  const read = tokenFields(generateToken("xt_read"));
  const proposal = tokenFields(generateToken("xt_proposal"));
  const directEdit = tokenFields(generateToken("xt_direct"));
  const nextRow: TokenRow = {
    user_id: userId,
    // Mirror the encrypted blob into the legacy plaintext columns for
    // backwards-compat with schemas that haven't dropped the NOT NULL.
    // resolveSecret reads only encrypted_*, so this slot holds ciphertext
    // and is never decoded - no security regression vs writing null.
    read_token: read.encrypted,
    proposal_token: proposal.encrypted,
    direct_edit_token: directEdit.encrypted,
    read_token_hash: read.hash,
    proposal_token_hash: proposal.hash,
    direct_edit_token_hash: directEdit.hash,
    encrypted_read_token: read.encrypted,
    encrypted_proposal_token: proposal.encrypted,
    encrypted_direct_edit_token: directEdit.encrypted,
    require_approval: true,
    created_at: now,
    updated_at: now,
  };

  const { error: upsertError } = await query(db, tables.creed_tokens, "insert", async (database, _scope) => {
    const values = nextRow as typeof tables.creed_tokens.$inferInsert;
    await authorizeValues(db, tables.creed_tokens, "insert", values);
    return database.insert(tables.creed_tokens).values(values).onConflictDoNothing({ target: [tables.creed_tokens.user_id] });
  });

  assertNoError(upsertError, "Could not create Strap tokens.");

  for (const delayMs of [0, 30]) {
    if (delayMs > 0) {
      await wait(delayMs);
    }

    const existingAfterWrite = await readTokenRow(db, userId);
    if (existingAfterWrite) {
      return existingAfterWrite;
    }
  }

  try {
    const admin = serviceContext("lib/strap-backend.ts");
    const adminExisting = await readTokenRow(admin, userId);
    if (adminExisting) {
      return adminExisting;
    }

    const adminRow: TokenRow = {
      ...nextRow,
      updated_at: new Date().toISOString(),
    };
    const { data: createdRow, error: adminError } = await query(admin, tables.creed_tokens, "insert", async (database, scope) => {
    const values = adminRow as typeof tables.creed_tokens.$inferInsert;
    await authorizeValues(admin, tables.creed_tokens, "insert", values);
    return database.insert(tables.creed_tokens).values(values).onConflictDoUpdate({ target: [tables.creed_tokens.user_id], set: conflictSet(tables.creed_tokens, values), setWhere: scope }).returning();
  }).then(exactlyOne);

    assertNoError(
      adminError,
      "Could not create Strap tokens with admin client.",
    );
    return createdRow as TokenRow;
  } catch (error) {
    if (
      error instanceof Error &&
      /Database is not configured/i.test(error.message)
    ) {
      throw new Error("Could not load Strap tokens after creation.");
    }

    throw error;
  }
}

async function findUserIdByTokenHash(db: DatabaseContext, _table: "creed_tokens", hashColumn: "read_token_hash" | "proposal_token_hash" | "direct_edit_token_hash", token: string, errorMessage: string): Promise<string | null> {
  const { data, error } = await query(db, tables.creed_tokens, "select", (database, scope) => database.select({ user_id: tables.creed_tokens.user_id }).from(tables.creed_tokens)
    .where(and(scope, eq(tables.creed_tokens[hashColumn], hashSecret(token))))).then(maybeOne);
  assertNoError(error, errorMessage);
  return data?.user_id ?? null;
}

export async function findUserIdByReadToken(client: DatabaseContext, token: string) {
  return findUserIdByTokenHash(
    client,
    "creed_tokens",
    "read_token_hash",
    token,
    "Could not verify read token.",
  );
}

export async function findUserIdByProposalToken(
  client: DatabaseContext,
  token: string,
) {
  return findUserIdByTokenHash(
    client,
    "creed_tokens",
    "proposal_token_hash",
    token,
    "Could not verify proposal token.",
  );
}

export async function findUserIdByDirectEditToken(
  client: DatabaseContext,
  token: string,
) {
  return findUserIdByTokenHash(
    client,
    "creed_tokens",
    "direct_edit_token_hash",
    token,
    "Could not verify direct edit token.",
  );
}
