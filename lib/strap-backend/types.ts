// Row shapes read from the Strap tables.

import type {
  AccentKey,
  ActivityEntry,
  ActorType,
  ConnectionItem,
  GitHubSyncStatus,
  Proposal,
  StrapState,
} from "@/lib/strap-data";
import "server-only";

export type SectionRow = {
  user_id: string;
  section_id: string;
  position: number;
  // The DB has legacy kinds (chips, rules, decisions, focus) on older rows;
  // hydrateSection migrates them all to "rich-text" for the in-memory model.
  kind: string;
  name: string;
  accent: AccentKey;
  payload: Record<string, unknown>;
  agent_permission?: string | null;
  archived_at?: string | null;
  last_edited_by: string;
  last_edited_type: ActorType;
  last_edited_at: string;
  revision: number;
  created_at: string;
  updated_at: string;
};

export type ProposalRow = {
  id: string;
  user_id: string;
  section_id: Proposal["sectionId"];
  section_name: string;
  accent: AccentKey;
  agent_name: string;
  change_type: Proposal["changeType"];
  reason: string;
  impact: Proposal["impact"];
  confidence: Proposal["confidence"];
  draft: Proposal["draft"];
  status: Proposal["status"];
  base_revision: number | null;
  created_at: string;
  updated_at: string;
  // Company only: set to the member's id for a manual (human-typed) proposal;
  // null for agent proposals. The sole signal that distinguishes the two.
  author_user_id?: string | null;
};

export type ActivityRow = {
  id: string;
  user_id: string;
  proposal_id: string | null;
  section_id: ActivityEntry["sectionId"];
  section_name: string;
  accent: AccentKey;
  actor: string;
  actor_type: ActorType;
  summary: string;
  status: ActivityEntry["status"];
  change_type: ActivityEntry["changeType"];
  reason: string;
  impact: ActivityEntry["impact"];
  confidence: ActivityEntry["confidence"];
  before_text: string | null;
  after_text: string | null;
  created_at: string;
  // Company only: the actor's user id (for avatar lookup) + the event kind
  // (content edits/proposals vs admin config events, which the sidebar hides).
  actor_user_id?: string | null;
  event_kind?: string | null;
};

export type ConnectionRow = {
  user_id: string;
  connection_id: string;
  status: ConnectionItem["status"];
  last_seen_at: string | null;
  last_agent_name: string | null;
  observed_via: "read" | "proposal" | null;
  created_at: string;
  updated_at: string;
};

export type TokenRow = {
  user_id: string;
  read_token: string | null;
  proposal_token: string | null;
  direct_edit_token?: string | null;
  read_token_hash?: string | null;
  proposal_token_hash?: string | null;
  direct_edit_token_hash?: string | null;
  encrypted_read_token?: string | null;
  encrypted_proposal_token?: string | null;
  encrypted_direct_edit_token?: string | null;
  require_approval: boolean;
  created_at: string;
  updated_at: string;
};

export type McpClientRow = {
  user_id: string;
  client_id: string;
  client_name: string;
  last_seen_at: string | null;
  created_at: string;
  updated_at: string;
};

export type IntegrationRow = {
  user_id: string;
  provider: "github";
  status: "connected" | "not-connected" | "disconnected";
  provider_account_id: string | null;
  provider_login: string | null;
  access_token: string | null;
  refresh_token: string | null;
  encrypted_access_token?: string | null;
  encrypted_refresh_token?: string | null;
  token_expires_at: string | null;
  created_at: string;
  updated_at: string;
};

export type VersionControlRow = {
  provider: "github";
  repo_owner: string | null;
  repo_name: string | null;
  branch: string | null;
  path: string;
  last_remote_sha: string | null;
  last_remote_message: string | null;
  last_remote_committed_at: string | null;
  last_synced_content_hash: string | null;
  sync_status: GitHubSyncStatus;
  created_at: string;
  updated_at: string;
};

export type PersistResult = {
  state: StrapState;
  hasPersistedCreed: boolean;
};
