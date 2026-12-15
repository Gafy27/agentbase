// The config this process runs with, for the code that is not handed one: the registries, which apply its overrides (provider sizes,
// agent models), and the schemas that fill defaults. The server sets it once at start (src/api/server.ts); until then, and in the CLI,
// it is the schema's defaults. config.ts imports nothing of the app, so every module may read this one.

import { Config } from "./config.ts";

let current: Config | undefined;

/** The running config: the one the server set, else the defaults. */
export const runtimeConfig = (): Config => (current ??= Config.parse({}));

/** Sets the running config. The server calls it before it serves, after it checked the names the config gives. */
export const setRuntimeConfig = (config: Config): void => {
  current = config;
};
