// Every value the webview reads from the API or the shell is checked here with zod before the app uses it. Only the fields the app shows
// are named; the API may send more, which is ignored.

import { z } from "zod";

/** GET /machines: a sandbox is running or paused (src/storage/entities.ts machineView). */
export const Machine = z.object({
  name: z.string().min(1),
  provider: z.string().min(1),
  cpu: z.number().nullish(),
  memory_gib: z.number().nullish(),
  state: z.enum(["running", "paused"]),
  kind: z.enum(["sandbox", "device"]),
  /** The service ADEs this machine's sandbox is paired with (their names, as GET /ades gives them). */
  paired_ades: z.array(z.string()),
  /** An ADE install or pairing running now, or the last one that failed, by ADE name. Absent for an older server. */
  ade_work: z.record(z.string(), z.object({ state: z.enum(["installing", "failed"]), error: z.string().optional(), since: z.string() })).optional(),
  /** The tool entry's last sync on this machine (src/composio/sweep.ts): when it synced, and what it could not do. Absent for an older server. */
  tool_sync: z.object({
    synced_at: z.string().nullable(), error: z.string().nullable(), note: z.string().nullable(), next_at: z.string().nullable(), failures: z.number(), due: z.boolean(),
  }).nullish(),
});
export type Machine = z.infer<typeof Machine>;

/**
 * GET /ades: an ADE the server runs, by its kind. A paired app is installed and paired from the desktop app: it names where it lists machines,
 * the scheme of its pairing link (the only link the app opens besides web links), where the link is pasted when the ADE does not open it,
 * and the version of its desktop app here (null when none).
 * A terminal ADE is opened in a terminal on this computer.
 */
export const Ade = z.discriminatedUnion("kind", [
  z.object({
    name: z.string().min(1), label: z.string().min(1), kind: z.literal("pair"),
    removeFrom: z.string().min(1), scheme: z.string().regex(/^[a-z][a-z0-9+.-]*$/), desktop: z.string().nullable(),
    // Where in the ADE the link is pasted, for one that does not open its own links (Orca); null: the link is opened.
    pasteInto: z.string().min(1).nullable().default(null),
  }),
  z.object({ name: z.string().min(1), label: z.string().min(1), kind: z.literal("terminal") }),
]);
export type Ade = z.infer<typeof Ade>;
export type PairAde = Extract<Ade, { kind: "pair" }>;
export type TerminalAde = Extract<Ade, { kind: "terminal" }>;
export const Ades = z.array(Ade);

/** POST install-ade and pair-ade: the pairing link, which the app opens once. It is never stored or logged. */
export const PairingLink = z.object({ link: z.string().min(1) });
export type PairingLink = z.infer<typeof PairingLink>;
export const Machines = z.array(Machine);

/** GET /providers: a sandbox provider's key is listed by its name, never its value. */
export const ProviderConnection = z.object({ provider: z.string().min(1), name: z.string(), updated_at: z.string() });
export type ProviderConnection = z.infer<typeof ProviderConnection>;
export const ProviderConnections = z.array(ProviderConnection);

/** GET /connectors: a connector's name, and the fields its form asks for. */
export const Connector = z.object({
  name: z.string(),
  connect: z.enum(["secret", "upstream"]),
  fields: z.array(z.object({ name: z.string(), label: z.string(), secret: z.boolean().default(false) })).optional(),
  /** Whether the connector is a git forge (src/connectors/git/registry.ts). The Repositories view lists these. */
  git: z.boolean().default(false),
  /**
   * A way to connect with no key pasted. `github-app`: GitHub's device flow through a GitHub App (src/connectors/github/sign-in.ts);
   * `app_client_id` is the App the server is set up with, or null when the form asks for one.
   */
  sign_in: z.object({ kind: z.literal("github-app"), app_client_id: z.string().nullable() }).optional(),
});
export type Connector = z.infer<typeof Connector>;
export const Connectors = z.array(Connector);

/** GET /connections: a saved connection, the account it signs in as, and whether it still works. */
export const Connection = z.object({
  id: z.string(),
  connector: z.string(),
  account: z.string().nullish(),
  access: z.string().nullish(),
  broken: z.string().nullish(),
  /** A sign-in's account at the forge (a GitHub App sign-in), and when its token ends; the server renews it before then. */
  signed_in_as: z.string().optional(),
  expires_at: z.string().nullish(),
});
export type Connection = z.infer<typeof Connection>;
export const Connections = z.array(Connection);

/** POST /connections: the saved connection. */
export const ConnectionSaved = z.object({ id: z.string(), connector: z.string() });

/** POST /connections/:connector/sign-in: the code the person types at GitHub's page, how long it lasts, and how often to ask. */
export const SignInStarted = z.object({
  flow: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.url({ protocol: /^https$/ }),
  expires_in: z.number().int().positive(),
  interval: z.number().int().positive(),
});
export type SignInStarted = z.infer<typeof SignInStarted>;

/** POST /connections/sign-ins/:flow: whether the person approved yet. */
export const SignInPoll = z.discriminatedUnion("state", [
  z.object({ state: z.literal("pending"), interval: z.number().int().positive() }),
  z.object({ state: z.literal("denied") }),
  z.object({ state: z.literal("expired") }),
  z.object({ state: z.literal("connected"), id: z.string(), connector: z.string(), login: z.string() }),
]);
export type SignInPoll = z.infer<typeof SignInPoll>;

/** GET /agents: an agent the server runs, the CLI binary its login command takes, and the provider its login is stored under. */
export const AgentEntry = z.object({ name: z.string().min(1), label: z.string().min(1), binary: z.string().min(1), provider: z.string().min(1) });
export type AgentEntry = z.infer<typeof AgentEntry>;
export const Agents = z.array(AgentEntry);

/** GET /subscriptions: an agent login still in date. Its value is never listed. */
export const Subscriptions = z.array(z.object({ provider: z.string(), expires_at: z.string() }));

/** A part of a key that has parts (Vercel's team, project and token): a secret part is typed hidden. */
export const KeyField = z.object({ name: z.string(), label: z.string(), secret: z.boolean() });
export type KeyField = z.infer<typeof KeyField>;

/**
 * GET /sandbox-providers: the sizes each provider allows (src/sandbox/sandbox.ts): cpu and memory as pairs, as ranges, or fixed; and, for a
 * provider whose key has parts, those parts, which the key form asks one by one.
 */
const Range = z.tuple([z.number(), z.number()]);
export const SandboxSizes = z.array(
  z.object({
    name: z.string(),
    sizes: z.union([z.object({ pairs: z.array(Range) }), z.object({ cpu: Range, memory: Range }), z.object({ fixed: z.literal(true) })]),
    keyFields: z.array(KeyField).optional(),
  }),
);
export type SandboxSizes = z.infer<typeof SandboxSizes>;

/** The `api_call` reply from the shell: the status, and the JSON body (null when there is none). */
export const ApiReply = z.object({ status: z.number().int(), body: z.unknown() });
export type ApiReply = z.infer<typeof ApiReply>;

/** The shell's `pty-data` and `pty-exit` events. */
/** The shell's `pty-data` event: a terminal's output, in standard base64. */
export const PtyData = z.object({ id: z.number().int(), data: z.string().base64() });
export const PtyExit = z.object({ id: z.number().int(), code: z.number().nullable() });

/** The shell's `select-machine` event: the tray menu picked this sandbox. */
export const SelectMachine = z.string().min(1);

/** The desktop.json file: where the agentbase source tree is, for the ADE terminals. */
export const DesktopSettings = z.object({ agentbaseRepo: z.string().min(1) });

/**
 * Cloud mode as the shell reports it (src-tauri/src/cloud.rs). `local` is this computer's server; `cloud` is the signed-in account. No token
 * is in it, and the shell never sends one. `configured` says a cloud block is in desktop.json; `pending` says a browser sign-in is waiting.
 */
export const CloudState = z.object({
  mode: z.enum(["local", "cloud"]),
  configured: z.boolean(),
  pending: z.boolean(),
  email: z.string().nullable(),
  error: z.string().nullable(),
});
export type CloudState = z.infer<typeof CloudState>;

/** A server's name, as `server use` and servers.json name it (src/cli/servers.ts, src-tauri/src/servers.rs). */
export const ServerName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "a server name: lowercase letters, digits and dashes");

/** One server the app can use. `local` is this computer's server, which needs no sign-in, so `signedIn` is true for it. */
export const ServerInfo = z.object({ name: ServerName, url: z.url(), local: z.boolean(), signedIn: z.boolean() });
export type ServerInfo = z.infer<typeof ServerInfo>;

/**
 * The servers as the shell reports them (src-tauri/src/servers.rs): the list, the one in use, whether a browser sign-in is waiting, and why
 * the last one failed. No token is in it.
 */
export const ConnectionState = z.object({
  current: ServerName,
  servers: z.array(ServerInfo).min(1),
  pending: z.boolean(),
  error: z.string().nullable(),
});
export type ConnectionState = z.infer<typeof ConnectionState>;

/** The sign-in providers the Supabase project is set up with. */
export const CloudProvider = z.enum(["github", "google"]);
export type CloudProvider = z.infer<typeof CloudProvider>;

/** A tool the person has enabled, or connected (GET /tools, GET /tools/connected): its Composio toolkit slug. */
export const ToolRows = z.array(z.object({ tool: z.string().min(1) }));
/** GET /tools/catalog: a toolkit Composio has, with its logo and a line about it when Composio gives them. */
export const CatalogToolkit = z.object({ slug: z.string().min(1), name: z.string().min(1), logo: z.string().nullable(), description: z.string().nullable() });
export type CatalogToolkit = z.infer<typeof CatalogToolkit>;
export const CatalogToolkits = z.array(CatalogToolkit);
/** The link that connects a tool, from Composio. */
export const ToolLink = z.object({ url: z.string().min(1) });
