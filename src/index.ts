// The package's library entry: `import { createServer } from "agentbase"`. The `agentbase` command is dist/cli/bin.js, not this file.
// These are the parts a host that embeds the server uses today, re-exported under their own names. Two names clash across modules,
// so they are renamed here: the store's open is openStore and its init is initStore, and the vault's open is unseal.
// Each module is also its own entry point (package.json "exports"), with its original names: agentbase/server, agentbase/serve,
// agentbase/config, agentbase/runtime, agentbase/store and agentbase/vault.
// Importing this file starts nothing: serve() starts the local server, and createServer() builds one without listening.

export { serve } from "./api/serve.ts";
export { createServer } from "./api/server.ts";
export { DeviceHub } from "./api/device.ts";
export { RelayHub } from "./ades/t3/relay/index.ts";
export { Config, loadConfig } from "./config.ts";
export { runtimeConfig, setRuntimeConfig } from "./runtime.ts";
export { open as openStore, migrate, init as initStore, NotFoundError, ConflictError, type Db, type SqlValue } from "./storage/store.ts";
export { VaultKey, seal, open as unseal } from "./credentials/vault.ts";
export { sdkRouter } from "./composio/sdk.ts";
export type { ToolRouter } from "./composio/port.ts";
export { sandboxAdapters } from "./sandbox/index.ts";
export type { Adapters, SandboxAdapter } from "./ports.ts";
