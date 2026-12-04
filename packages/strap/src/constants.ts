export const CLI_NAME = "Strap CLI";
export const CLI_VERSION = "0.4.1";
export const DEFAULT_SERVER_URL = "https://strap.bvdm.ai/mcp";
export const CALLBACK_PATH = "/oauth/callback";
export const CALLBACK_TIMEOUT_MS = 5 * 60_000;

/** Scopes the CLI requests. The approval screen can still narrow the grant. */
export const OAUTH_SCOPE = "read propose direct_edit";
export const DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
/** Refresh an access token this many seconds before it expires. */
export const TOKEN_REFRESH_SKEW_SECONDS = 60;
/** Upper bound for every OAuth discovery, registration, device, and token request. */
export const OAUTH_REQUEST_TIMEOUT_MS = 15_000;

export const NOT_SIGNED_IN_MESSAGE = "Not signed in to Strap. Run `strap login` or `strap login --device`.";
