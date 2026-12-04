// Shared types for the file screen.

import type { useStrap } from "@/components/strap/strap-provider";
import type { AccentKey, SectionLoading, StrapSection } from "@/lib/strap-data";

export type FileRevealTarget =
  { type: "section"; id: string } | { type: "proposal"; id: string };

export type GitHubVersionStatus = {
  connected: boolean;
  configured: boolean;
  syncStatus:
    | "not-configured"
    | "unknown"
    | "up-to-date"
    | "local-ahead"
    | "remote-ahead"
    | "diverged";
  remoteSha?: string | null;
  remoteMessage?: string | null;
  remoteCommittedAt?: string | null;
  remoteContentHash?: string | null;
};

export type GitHubPullPreview = {
  path: string;
  syncStatus:
    | "not-configured"
    | "unknown"
    | "up-to-date"
    | "local-ahead"
    | "remote-ahead"
    | "diverged";
  remoteSha?: string | null;
  remoteMessage?: string | null;
  remoteCommittedAt?: string | null;
  remoteContentHash?: string | null;
  warnings: string[];
  sections: StrapSection[];
};

// The Strap context's actions and state, as the file screen pieces take them.
export type StrapActions = ReturnType<typeof useStrap>;

export type SectionNameTarget = { id: string; name: string };

export type PushPreview = { sections: StrapSection[]; warnings: string[] };

// The stable dispatch table SectionCardBound routes through (see FileScreen).
export type SectionCardHandlers = {
  reopenConsumed: () => void;
  submitProposal: (
    sectionId: string,
    content: string,
  ) => Promise<boolean> | boolean | void;
  toggleLock: (sectionId: string) => void;
  acceptProposal: (proposalId: string) => void;
  rejectProposal: (proposalId: string) => void;
  withdrawProposal: (proposalId: string) => void;
  changeRichText: (sectionId: string, content: string) => void;
  rename: (sectionId: string, name: string) => void;
  history: (sectionId: string, name: string) => void;
  copy: (section: StrapSection) => void;
  setAccent: (sectionId: string, accent: AccentKey) => void;
  setLoading: (sectionId: string, loading: SectionLoading) => void;
  requestDelete: (sectionId: string, name: string) => void;
  archive: (sectionId: string, name: string) => void;
  addSectionAfter: (sectionId: string) => void;
  dragActiveChange: (active: boolean) => void;
};
