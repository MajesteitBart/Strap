// Shared helpers: error checks, relative time labels, user display data and
// secret decryption.

import type { User } from "@/lib/auth/user";
import { log } from "@/lib/observability";
import { decryptSecret } from "@/lib/secret-crypto";
import type { StrapSwitcherItem } from "@/lib/strap-data";
import type { StrapSummary } from "@/lib/strap-membership";
import { getDisplayName } from "@/lib/user-name";
import "server-only";

export function assertNoError(error: { message: string } | null, fallback: string) {
  if (error) {
    throw new Error(error.message || fallback);
  }
}

export function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function toRelativeTime(timestamp?: string | null) {
  if (!timestamp) {
    return undefined;
  }

  const deltaMs = Date.now() - new Date(timestamp).getTime();
  const minutes = Math.max(Math.round(deltaMs / 60000), 0);

  if (minutes < 1) {
    return "just now";
  }

  if (minutes < 60) {
    return `${minutes} min ago`;
  }

  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }

  const days = Math.round(hours / 24);
  if (days === 1) {
    return "1 day ago";
  }

  return `${days} days ago`;
}

export function toDayLabel(timestamp?: string | null) {
  if (!timestamp) {
    return "Today";
  }

  const deltaMs = Date.now() - new Date(timestamp).getTime();
  const days = Math.floor(deltaMs / 86_400_000);

  if (days <= 0) {
    return "Today";
  }

  if (days === 1) {
    return "Yesterday";
  }

  return "Earlier";
}

export function getUserName(user: User) {
  return getDisplayName(user);
}

export function getAvatarUrl(user: User) {
  return user.avatarUrl?.trim() || user.image?.trim() || undefined;
}

export function getIdentityData(
  user: User,
  provider: "google" | "github",
): Record<string, unknown> {
  const identities =
    (
      user as User & {
        identities?: Array<{
          provider?: string;
          identity_data?: Record<string, unknown> | null;
        }>;
      }
    ).identities ?? [];

  return (
    identities.find((identity) => identity.provider === provider)
      ?.identity_data ?? {}
  );
}

export function getAvatarInitials(name: string) {
  const parts = name
    .split(/\s+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .slice(0, 2);

  if (parts.length === 0) {
    return "CR";
  }

  return parts.map((part) => part[0]?.toUpperCase() ?? "").join("");
}

export function enrichCreedSwitcherItems(
  creeds: StrapSummary[],
  user: User,
): StrapSwitcherItem[] {
  const userName = getUserName(user);
  const userAvatarUrl = getAvatarUrl(user);

  return creeds.map((creed) => {
    const label = creed.type === "personal" ? userName : creed.name;
    return {
      ...creed,
      avatarInitials: getAvatarInitials(label),
      avatarUrl: creed.type === "personal" ? userAvatarUrl : creed.avatarUrl,
    };
  });
}

// Decrypt-only. The earlier plaintext-column fallback was removed so a DB
// dump can never surface live tokens without the AES-256-GCM secret.
//
// Two failure modes both resolve to `""`, which the upgrade-on-read path
// in `ensureTokenRow` uses as the signal to regenerate fresh tokens:
//   1. `encrypted` column is null - legacy row never written by the
//      current code path.
//   2. `decryptSecret` throws - the ciphertext was written with a
//      different `CREED_ENCRYPTION_SECRET` than is currently set (i.e.
//      the key was rotated without clearing the column). Self-heal here
//      so a rotation doesn't crash every signed-in request.
export function resolveSecret(encrypted?: string | null, label = "secret") {
  if (!encrypted) return "";
  try {
    return decryptSecret(encrypted, label);
  } catch (error) {
    log.warn("secret_decrypt_failed", {
      label,
      message: error instanceof Error ? error.message : String(error),
    });
    return "";
  }
}
