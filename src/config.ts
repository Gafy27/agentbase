// The one config. Every default value in the app lives in this schema; code reads values from a parsed Config and never from
// a literal. The file is config.json in the data directory, written by `init` with mode 0600. The one environment variable read is
// AGENTBASE_HOME, which moves the data directory (default ~/.agentbase); everything else is in the file.

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const Positive = z.number().int().positive();

/** Bytes of the random local token and of the sealing key that `init` writes. */
export const RANDOM_BYTES = 32;

/** The highest TCP port. */
export const MAX_PORT = 65535;

/**
 * Fixed values of the ACP adapter: JSON-RPC error codes, the HTTP status it checks, the server route it calls, and the scheme a
 * git origin is written in. They are protocol constants, not settings, and are written once, here.
 */
export const Protocol = {
  // -32000 is ACP's authentication-required code, so no error here uses it: clients read it as a failed sign-in.
  rpc: { parse: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, internal: -32603 },
  unauthorized: 401,
  /** The server refused an input it cannot run, such as a model its agent does not run. */
  unprocessable: 422,
  /** Files whose names are secrets by convention. They are never sent to the sandbox, even when they have uncommitted changes. */
  secretFiles: [".env*", "*.pem", "id_*", "*.key", "credentials*"],
  /** The largest patch of uncommitted changes that is sent. A bigger one is left out, and the client is told why. */
  maxPatchBytes: 1024 * 1024,
  routes: { sessions: "/agent-sessions" },
  httpsBase: "https://",
  /** GitHub's rules for an App's JWT (src/connectors/github/app.ts): the longest it may last, and how far back its issue time is set. */
  githubAppJwt: { maxSeconds: 600, skewSeconds: 60 },
} as const;

/** The connector settings, named as the connector definitions name them (src/connectors/*\/definition.ts). */
const Connectors = z.object({
  AGENTBASE_BITBUCKET_API: z.url().default("https://api.bitbucket.org/2.0"),
});

/**
 * Composio (src/composio/): the tools a box gets through one MCP entry. The control plane's key is COMPOSIO_API_KEY, in its env only,
 * never in this file.
 */
const ComposioSettings = z.object({
  /** The Composio API. A session's MCP endpoint must share its origin, or Composio issues no credential (the SDK refuses). */
  baseUrl: z.url().default("https://backend.composio.dev"),
  /**
   * How long a session credential is taken to last. The Composio SDK reports no expiry, so this is the estimate the renewal uses.
   * Verify it against the live service before relying on it (docs/composio.md).
   */
  sessionLifetimeSeconds: Positive.default(3600),
  /** A session this close to its estimated end is replaced before a launch uses it. */
  renewMarginSeconds: Positive.default(300),
  /** The name of a box's one MCP server entry, in the agent's config. */
  serverName: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/).default("composio"),
  /** `meta`: Composio's search and execute tools, a fixed small schema. `direct_tools`: each tool of the enabled toolkits, with its own schema. */
  sessionPreset: z.enum(["meta", "direct_tools"]).default("meta"),
  /**
   * How often the server looks at the running machines with a paired ADE, to sync their tool entry when a sync is due (src/composio/sweep.ts).
   * A sync is due on a change to the enabled or connected tools, or when the session is within renewMarginSeconds of its end. Keep it well under that margin.
   */
  syncSweepSeconds: Positive.default(60),
  /** The wait after a failed sync of a machine before the next try. Each failure in a row doubles it, up to syncBackoffMaxSeconds. */
  syncBackoffSeconds: Positive.default(30),
  syncBackoffMaxSeconds: Positive.default(900),
  /**
   * The mode of an agent's MCP config file on a service ADE's sandbox (src/ades/mcp.ts). The file holds the box's credential, so it is never
   * looser than 0600.
   */
  homeFileMode: z.string().regex(/^[0-7]{3}$/).refine((mode) => (Number.parseInt(mode, 8) & ~0o600) === 0, "no looser than 600").default("600"),
  /** How long the desktop's tool catalog is kept before Composio is asked again. */
  catalogTtlSeconds: Positive.default(600),
  /** How many toolkits the catalog asks Composio for in one page: the most the Tools tab can list. */
  catalogLimit: Positive.default(1000),
}).prefault({});

/** One service ADE's settings: where it lives on the sandbox, its unit and port, the releases it is downloaded from, and its pairing label. */
export const ServiceAde = z.object({
  prefix: z.string().min(1).default("/opt/t3"),
  bin: z.string().min(1).default("/usr/local/bin/t3"),
  /** The systemd unit name. Unset: agentbase-<ade name>. A unit an older build installed under another name is moved (ServiceAdeDef.legacy). */
  unit: z.string().min(1).optional(),
  port: Positive.max(65535).default(3774),
  /** The project directory the server runs in. Made by the launcher. A shell word: `$HOME` is expanded on the sandbox. */
  workdir: z.string().min(1).default("$HOME/workspace"),
  /** Where the idle probe is installed. Unset: the provider's own activity directory when it has one (InstaBox), else agentbase's. */
  probeDir: z.string().min(1).optional(),
  releases: z.url().default("https://github.com/pingdotgg/t3code/releases/download"),
  pairLabel: z.string().min(1).default("agentbase"),
  /** How long a `--version` may take before it counts as not answering. */
  versionSeconds: Positive.default(5),
  /** How long the setup waits for the server to answer after its unit starts. */
  startSeconds: Positive.default(60),
});
export type ServiceAdeSettings = z.infer<typeof ServiceAde>;
/** One service ADE's settings with the unit and the probe directory chosen (src/ades/core.ts serviceSettings). */
export type ServiceAde = ServiceAdeSettings & { unit: string; probeDir: string };

/**
 * T3's relay (src/ades/t3/relay): a server on 127.0.0.1 that T3 Code pairs with instead of the sandbox's published port. It holds the
 * connection to the sandbox only while the user is active, so the sandbox can pause.
 */
const RelaySettings = z
  .object({
    /** true: the relay serves the desktop versions in `testedVersions`. "any": every version. false: no relay. */
    enabled: z.union([z.boolean(), z.literal("any")]).default(true),
    /** The first port a sandbox's relay may take. Each sandbox keeps its own, and no port is given to another sandbox, even after the sandbox is deleted. */
    portBase: Positive.max(MAX_PORT).default(37800),
    /** The desktop app versions the relay is used with, unless `enabled` is "any". */
    testedVersions: z.array(z.string().regex(/^\d+\.\d+\.\d+$/)).min(1).default(["0.1.13"]),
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
  .refine((relay) => relay.silenceMs > relay.pingMs, "silenceMs must be longer than pingMs")
  .prefault({});
export type RelaySettings = z.output<typeof RelaySettings>;

/** A provider's allowed sizes, as config.json overrides them: pairs of vCPU and GiB, or a range for each. */
const SizesOverride = z.union([
  z.strictObject({ pairs: z.array(z.tuple([Positive, Positive])).min(1) }),
  z.strictObject({ cpu: z.tuple([Positive, Positive]), memory: z.tuple([Positive, Positive]) }),
]);
/** The size a record gets when it names none. null keeps the image's own size. */
const DefaultSizeOverride = z.strictObject({ cpu: Positive.nullable(), memory_gib: Positive.nullable() });
/** One model an agent runs, as its CLI names it. */
const ModelOverride = z.strictObject({ id: z.string().min(1), name: z.string().min(1) });

export const Config = z
  .object({
    /** Where config.json, the database and per-machine state live: AGENTBASE_HOME when set, else ~/.agentbase. */
    dataDir: z.string().min(1).default(() => process.env.AGENTBASE_HOME || join(homedir(), ".agentbase")),
    dbFile: z.string().min(1).optional(),
    host: z.string().min(1).default("127.0.0.1"),
    port: z.number().int().min(1).max(65535).default(3000),
    /** The local token the CLI sends. `init` generates it. */
    token: z.string().min(1).optional(),
    /** The key that seals stored secrets. `init` generates it. */
    sealKey: z.string().min(1).optional(),
    connectors: Connectors.prefault({}),
    composio: ComposioSettings,
    /** Settings every sandbox provider shares (src/sandbox/adapter.ts). */
    sandbox: z
      .object({
        /**
         * The most bytes of a turn's log one poll reads. Providers cap the output of one command (Agent37 at 512 KB a stream), and the
         * chunk travels as base64, a third larger, so the default stays well under the smallest cap. A longer log is read over more polls.
         */
        pollChunkBytes: Positive.default(256 * 1024),
        /** How long a sandbox runs with nothing attached before it pauses, when its machine names no --timeout-minutes. */
        idleMinutes: Positive.default(10),
        /**
         * How long a sign of work that never changes still counts (src/session/idle.ts): an attached terminal with no output, or an ADE whose
         * probe says busy while its event counter stands still. Past it the sandbox counts as idle, so a forgotten terminal or a run an ADE
         * left marked active does not keep it up. A long command that prints nothing for this long is taken for idle too, so keep it generous.
         */
        busyStaleMinutes: Positive.default(60),
        /** Allowed sizes per provider, replacing the provider's own list (src/sandbox/<name>/index.ts). Keys are provider names. */
        sizes: z.record(z.string(), SizesOverride).default({}),
        /** The size per provider a machine gets when it names none, replacing the provider's own default. */
        defaultSizes: z.record(z.string(), DefaultSizeOverride).default({}),
      })
      .prefault({}),
    /** The InstaBox template a base snapshot is built on. It must provide Node 22 and apt. */
    instabox: z
      .object({
        template: z.string().min(1).default("universal"),
        /** The directory InstaBox's guest agent reads activity probes from, to decide whether a sandbox is idle. */
        activityProbeDir: z.string().startsWith("/").default("/usr/local/lib/instabox/activity.d"),
      })
      .prefault({}),
    /** Freestyle (src/sandbox/freestyle/): the VM user that system steps run as (the base snapshot's build, an ADE's install). */
    freestyle: z.object({ rootUser: z.string().min(1).default("root") }).prefault({}),
    /** Agent37 (src/sandbox/agent37/): its control plane, its command endpoint, and what a new instance is made of. */
    agent37: z
      .object({
        api: z.url().default("https://api.agent37.com/v1"),
        exec: z.url().default("https://sandbox.agent37.app/v1"),
        /** The template a base snapshot is built on. It must provide apt and a shell. */
        template: z.string().min(1).default("agent37-base"),
        /** The instance type. eu and ap-south serve only the vm and performance types. */
        type: z.enum(["default", "performance", "vm", "burstable"]).default("default"),
        region: z.enum(["us", "eu", "ap-south"]).default("us"),
        /** Sends of a request after the first, while Agent37 answers that it can be sent again (no capacity, a waking instance). */
        retries: z.number().int().min(0).default(3),
      })
      .prefault({}),
    /** boxd (src/sandbox/boxd/): its API, its region (the account's own when unset) and the image a base snapshot is built on (boxd's own when unset). */
    boxd: z
      .object({
        api: z.url().default("https://boxd.sh:9443"),
        region: z.string().min(1).optional(),
        image: z.string().min(1).optional(),
      })
      .prefault({}),
    /** Boat (src/sandbox/boat/): its API. */
    boat: z
      .object({
        api: z.url().default("https://boat.dev/api/v1"),
        /** The longest command timeout Boat accepts (it answers 400 invalid_timeout above it). */
        maxCommandSeconds: Positive.default(600),
      })
      .prefault({}),
    /**
     * Vercel Sandbox (src/sandbox/vercel/): the image a base snapshot is built on (an Ubuntu image with Node and apt), the CPU it runs on
     * (the recipe's downloads are amd64), the region (the project's own when unset), and how long one session may run before Vercel stops
     * it. A stopped sandbox keeps its disk and starts again on the next call. 45 minutes is the Hobby plan's most; Pro allows 1440.
     */
    vercel: z
      .object({
        image: z.string().min(1).default("vercel/sandbox/universal"),
        architecture: z.enum(["amd64", "arm64"]).default("amd64"),
        region: z.string().min(1).optional(),
        sessionMinutes: Positive.max(1440).default(45),
      })
      .prefault({}),
    /**
     * Service ADEs (src/ades/core.ts): an app installed under `prefix` at a pinned version, linked onto PATH, run as a systemd unit on
     * `port`, and paired from the desktop app. One block per ADE; the ADE's own code and files are in its folder (src/ades/<name>/).
     */
    ades: z.object({ t3: ServiceAde.extend({ relay: RelaySettings }).prefault({}) }).prefault({}),
    /** Per agent (src/agents/<name>/index.ts): the models it offers, replacing the agent's own list. The first is the default. */
    agents: z.record(z.string(), z.strictObject({ models: z.array(ModelOverride).min(1).optional() })).default({}),
    /**
     * The base image (image/Dockerfile): values for its ARGs, replacing the defaults written there, such as a newer agent CLI version.
     * A changed value is a new image name, so each provider account builds it once.
     */
    image: z.object({ args: z.record(z.string().regex(/^[A-Z][A-Z0-9_]*$/), z.string().regex(/^[A-Za-z0-9._-]+$/)).default({}) }).prefault({}),
    timeouts: z
      .object({
        safetyNetMinutes: Positive.default(60),
        imageBuildMinutes: Positive.default(30),
        imageStepMinutes: Positive.default(10),
        imagePollSeconds: Positive.default(15),
        providerCallSeconds: Positive.default(120),
        /** How often a driver looks again at a sandbox it waits on to start or wake (src/sandbox/wait.ts). */
        sandboxPollMs: Positive.default(1000),
        /** How long the one-hour SSH certificate the CLI asks for lasts (the session's length, not more). */
        sshCertificateSeconds: Positive.default(3600),
        /** How long a device daemon's poll waits for a command before it is answered with none (src/api/device.ts). */
        devicePollSeconds: Positive.default(25),
        /** How long a command sent to a device may take before the caller gives up on it. */
        deviceCommandSeconds: Positive.default(600),
        /** How long a device daemon waits after a failed request before it asks again. */
        deviceRetrySeconds: Positive.default(5),
        /** How long a machine list keeps the states it read from the providers before it asks them again. */
        machineSyncSeconds: Positive.default(10),
        /** How often the server looks at each running sandbox to pause the idle ones (src/session/idle.ts). */
        idleCheckSeconds: Positive.default(60),
        /** How long the CLI waits before it reattaches to a session whose connection dropped. */
        reattachSeconds: Positive.default(3),
        /** The turn pump (src/agent/turns.ts): its first wait after a poll that read nothing, the longest wait, and the factor each wait grows by. */
        turnPollMs: Positive.default(250),
        turnPollMaxMs: Positive.default(5000),
        turnPollGrowth: Positive.default(2),
        /** Failed polls in a row before the stream reports the provider as unreachable. The turn keeps going either way. */
        turnProviderRetries: Positive.default(3),
        /** How often an open event stream looks for events stored since its last one. */
        eventStreamMs: Positive.default(250),
        /** How long a tool call waits for an answer from the client before the hook denies it. */
        approvalSeconds: Positive.default(600),
        /** The agent's own hook timeout is this much longer than the hook's deadline, so the hook's deny always comes first. */
        approvalGraceSeconds: Positive.default(10),
        /**
         * The ACP adapter's reconnect when its event stream drops, as when the server restarts (src/acp/core/adapter.ts): the first wait, the
         * longest, the factor each grows by, and the failed reconnects in a row before the client is told the server is down.
         */
        streamReconnectMs: Positive.default(250),
        streamReconnectMaxMs: Positive.default(5000),
        streamReconnectGrowth: Positive.default(2),
        streamReconnectAttempts: Positive.default(30),
      })
      .prefault({}),
    limits: z
      .object({
        retryAfterSeconds: Positive.default(1),
        /** How long a stored agent login stays usable. Its access token expires sooner; the refresh token keeps it current. */
        loginDays: Positive.default(365),
      })
      .prefault({}),
    /** The agent a session runs when it names none. Unset: the first agent in the registry (src/agents/registry.ts). */
    defaultAgent: z.string().min(1).optional(),
  })
  .transform((c) => ({
    ...c,
    dbFile: c.dbFile ?? join(c.dataDir, "agentbase.db"),
  }));
export type Config = z.output<typeof Config>;

/** Reads config.json. It refuses a file readable or writable by anyone but its owner (mode looser than 0600), then parses it. */
export function loadConfig(path: string): Config {
  const mode = statSync(path).mode & 0o777;
  if (mode & ~0o600) throw new Error(`${path} has mode ${mode.toString(8)}; it must be 0600 or stricter`);
  return Config.parse(JSON.parse(readFileSync(path, "utf8")));
}
