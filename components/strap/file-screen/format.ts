// Labels, colors and time formatting for activity, proposals and sections.

import type { AccentKey, ActivityStatus, StrapSection } from "@/lib/strap-data";

export const activityStatuses: Array<{
  label: string;
  value: "all" | ActivityStatus;
}> = [
  { label: "All", value: "all" },
  { label: "Direct", value: "direct" },
  { label: "Accepted", value: "accepted" },
  { label: "Rejected", value: "rejected" },
];

export const activityStatusLabelMap: Record<ActivityStatus, string> = {
  pending: "Pending",
  accepted: "Accepted",
  direct: "Direct",
  rejected: "Rejected",
  stale: "Stale",
};

export function getProposalStatusStyles(status: ActivityStatus) {
  if (status === "pending") {
    return "bg-[var(--strap-context-tint)] text-[var(--strap-context)]";
  }

  if (status === "direct") {
    return "bg-[var(--strap-agents-tint)] text-[var(--strap-caution)]";
  }

  if (status === "accepted") {
    return "bg-[var(--strap-environments-tint)] text-[var(--strap-success)]";
  }

  if (status === "stale") {
    return "bg-[var(--strap-secrets-tint)] text-[var(--strap-secrets-text)]";
  }

  return "bg-[var(--strap-warning-tint)] text-[var(--strap-danger)]";
}

export function formatRelativeTime(timestamp?: string, fallbackLabel?: string) {
  if (!timestamp) {
    return fallbackLabel ?? "just now";
  }

  const deltaMs = Math.max(Date.now() - new Date(timestamp).getTime(), 0);
  const minutes = Math.round(deltaMs / 60000);

  if (minutes < 1) {
    return "just now";
  }

  if (minutes < 60) {
    return `${minutes}m`;
  }

  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return `${hours}h`;
  }

  const days = Math.round(hours / 24);
  if (days === 1) {
    return "1d";
  }

  if (days < 7) {
    return `${days}d`;
  }

  const weeks = Math.round(days / 7);
  if (weeks === 1) {
    return "1w";
  }

  return `${weeks}w`;
}

export function formatDayLabel(timestamp?: string, fallbackLabel?: string) {
  if (!timestamp) {
    return fallbackLabel ?? "Today";
  }

  const deltaMs = Math.max(Date.now() - new Date(timestamp).getTime(), 0);
  const days = Math.floor(deltaMs / 86_400_000);

  if (days <= 0) {
    return "Today";
  }

  if (days === 1) {
    return "Yesterday";
  }

  return "Earlier";
}

export function uniqueAgentNames(names: Array<string | undefined | null>) {
  const seen = new Set<string>();

  return names.filter((name): name is string => {
    const normalized = name?.trim();
    if (!normalized || normalized.toLowerCase() === "you") {
      return false;
    }

    const key = normalized.toLowerCase();
    if (seen.has(key)) {
      return false;
    }

    seen.add(key);
    return true;
  });
}

export function resolveSectionAccent(
  summarySection: { id: string; name: string; accent: AccentKey },
  sections: StrapSection[],
) {
  const byId = sections.find((section) => section.id === summarySection.id);
  if (byId) {
    return byId.accent;
  }

  const normalizedName = summarySection.name.trim().toLowerCase();
  const byName = sections.find(
    (section) => section.name.trim().toLowerCase() === normalizedName,
  );
  if (byName) {
    return byName.accent;
  }

  return summarySection.accent;
}
