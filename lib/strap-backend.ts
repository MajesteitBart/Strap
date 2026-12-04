// Server-side Strap persistence. This module is the public surface; the
// implementation lives in lib/strap-backend/.

import {
  createBlankCreedState,
  hasPersistedCreed,
  loadCreedState,
  loadActiveCreedState,
  loadCompanyCreedState,
} from "./strap-backend/state-load";
import { persistCreedState } from "./strap-backend/state-persist";
import { buildAgentPayloadForToken } from "./strap-backend/agent-payload";
import "server-only";

export { getUserName, getAvatarUrl, getAvatarInitials } from "./strap-backend/helpers";
export {
  findUserIdByReadToken,
  findUserIdByProposalToken,
  findUserIdByDirectEditToken,
} from "./strap-backend/tokens";
export {
  readGitHubIntegration,
  readVersionControlConfig,
  upsertGitHubIntegration,
  clearGitHubIntegration,
} from "./strap-backend/github-integration";
export { inferAgentIconKind, normalizeMcpClientId } from "./strap-backend/connections";
export {
  createBlankCreedState,
  hasPersistedCreed,
  loadCreedState,
  loadActiveCreedState,
  loadCompanyCreedState,
} from "./strap-backend/state-load";
export { persistCreedState } from "./strap-backend/state-persist";
export {
  recordConnectionUsage,
  recordMcpClientUsage,
  recordCliAgentUsage,
} from "./strap-backend/mcp-usage";
export { buildAgentPayloadForToken } from "./strap-backend/agent-payload";

// Strap-native API aliases. Keep the Creed-named exports above for installed
// callers while new internal code migrates to the canonical module vocabulary.
export const createBlankStrapState = createBlankCreedState;
export const hasPersistedStrap = hasPersistedCreed;
export const loadStrapState = loadCreedState;
export const loadActiveStrapState = loadActiveCreedState;
export const loadCompanyStrapState = loadCompanyCreedState;
export const persistStrapState = persistCreedState;
export const buildAgentPayloadForStrapToken = buildAgentPayloadForToken;
