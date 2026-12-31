// The app's API client: the shell's transport, and the one client every view uses.

import { createApi } from "./client.ts";
import { createTokensApi } from "./tokens.ts";
import { localTransport, shellTransport } from "../tauri.ts";

export const api = createApi(shellTransport);
/** The local server, even when the app is in use with the cloud: it knows the desktop versions on this computer. */
export const localApi = createApi(localTransport);
/** The API tokens of the cloud server in use. */
export const tokensApi = createTokensApi(shellTransport);
