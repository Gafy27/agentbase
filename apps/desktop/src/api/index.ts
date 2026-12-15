// The app's API client: the shell's transport, and the one client every view uses.

import { createApi } from "./client.ts";
import { shellTransport } from "../tauri.ts";

export const api = createApi(shellTransport);
