// Child process for the cross-process refresh test: asks for a fresh access
// token once and prints it. STRAP_CONFIG_DIR comes from the parent.
import { CredentialSession } from "../../src/auth/session.js";

const serverUrl = process.argv[2];
if (!serverUrl) throw new Error("Usage: refresh-worker <server-url>");
const token = await new CredentialSession(serverUrl).accessToken();
process.stdout.write(`${token ?? ""}\n`);
