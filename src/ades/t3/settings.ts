// T3 Code's settings, in its own folder: the defaults its paired app starts from (src/ades/core.ts settingsOf), and the relay's block
// (`ades.t3.relay`). A person's `ades.t3` block in config overrides them. Config names no ADE; this file does.

import { z } from "zod";
import { MAX_PORT } from "../../sandbox/port.ts";
import type { Config } from "../../config.ts";

const Positive = z.number().int().positive();

/** Where T3 Code is installed on the sandbox and where its releases come from. */
export const T3_DEFAULTS = {
  prefix: "/opt/t3",
  bin: "/usr/local/bin/t3",
  port: 3774,
  releases: "https://github.com/pingdotgg/t3code/releases/download",
} as const;

/** The relay's settings: how long it holds a sandbox awake, its ports and its tokens. */
const RelaySettingsSchema = z
  .object({
    /** "any": the relay serves every desktop version (the default). true: only the versions in `testedVersions`. false: no relay. */
    enabled: z.union([z.boolean(), z.literal("any")]).default("any"),
    /** The first port a sandbox's relay may take. Each sandbox keeps its own, and no port is given to another sandbox, even after the sandbox is deleted. */
    portBase: Positive.max(MAX_PORT).default(37800),
    /** The desktop app versions the relay is used with, unless `enabled` is "any". */
    testedVersions: z.array(z.string().regex(/^\d+\.\d+\.\d+$/)).min(1).default(["0.1.13", "0.1.16"]),
    /** The relay holds the sandbox this long after the last user action or orchestration state change, then releases it unless an agent works. */
    idleMs: Positive.default(90000),
    /** While an agent works, the relay checks again this long after the last check found one, before it releases the sandbox. */
    busyRecheckMs: Positive.default(30000),
    /** How often a held upstream socket is pinged, and how often the relay checks whether to release. */
    pingMs: Positive.default(10000),
    /** Silence from a held upstream socket for this long means it is dead. Must be longer than pingMs. */
    silenceMs: Positive.default(30000),
    /** A DPoP token is renewed once it has this much time left. */
    renewBeforeMs: Positive.default(600000),
    /** How long the pairing credential the relay asks T3 for lasts, and how long the code it gives T3 Code lasts, in minutes. */
    pairingTtlMinutes: Positive.default(5),
    /** After a wake, a resynced socket is closed once its in-flight calls finish, or after this long. */
    drainMs: Positive.default(10000),
    /** How long a token the relay gives T3 Code lasts, in seconds. */
    clientTokenSeconds: Positive.default(31536000),
    /** How long a WebSocket ticket lasts, in seconds. */
    ticketSeconds: Positive.default(300),
  })
  .refine((relay) => relay.silenceMs > relay.pingMs, "silenceMs must be longer than pingMs");
export type RelaySettings = z.output<typeof RelaySettingsSchema>;

/** T3 Code's relay settings from the config: its block, with the defaults for what it leaves out. Throws when a value is not valid. */
export const t3Relay = (cfg: Config): RelaySettings => RelaySettingsSchema.parse(cfg.ades.t3?.relay ?? {});
