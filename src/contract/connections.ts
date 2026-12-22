// Connections: the connectors a person connects (a git forge, an API key for a service), and the connections they hold. A connection never
// shows its key. A GitHub App sign-in is a device flow: the code is typed at GitHub, and the flow is polled until it is approved.

import { z } from "zod";
import { KeyField } from "./providers.ts";

/** A connector's name: a lowercase slug (src/storage/entities.ts ConnectorName). */
export const ConnectorName = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/);
export const ConnectorParams = z.object({ id: z.string().min(1) });
export const ConnectionParams = z.object({ id: z.string().min(1) });

/** GET /connectors: a connector, its form's fields, and how it connects. */
export const Connector = z.object({
  name: ConnectorName,
  connect: z.enum(["secret", "upstream"]),
  fields: z.array(KeyField).optional(),
  /** Whether the connector is a git forge: the Repositories view lists these. */
  git: z.boolean(),
  /** A way to connect with no key pasted. `app_client_id` is the App the host is set up with, or null when the form asks for one. `install_url` is the page that installs the App on an account, shown first. */
  sign_in: z.object({ kind: z.literal("github-app"), app_client_id: z.string().nullable(), install_url: z.string().nullable().optional(), installed_on: z.array(z.string()).optional() }).optional(),
});
export type Connector = z.infer<typeof Connector>;
export const Connectors = z.array(Connector);

/** GET /connections: a saved connection, the account it is for, and whether it still works. */
export const Connection = z.object({
  id: z.string().min(1),
  connector: ConnectorName,
  account: z.string().nullish(),
  access: z.string().nullish(),
  broken: z.string().nullish(),
  created_at: z.string().nullish(),
  /** A sign-in's account at the forge, and when its token ends; the host renews it before then. */
  signed_in_as: z.string().optional(),
  expires_at: z.string().nullish(),
});
export type Connection = z.infer<typeof Connection>;
export const Connections = z.array(Connection);

/** POST /connections: a secret connector takes its connector and its fields (a key, or a connector's own fields). Checked by the connector. */
export const ConnectionAdd = z.looseObject({ connector: ConnectorName });

/** POST /connections: the saved connection, with the account it is for when the connector names one. */
export const ConnectionSaved = z.object({ id: z.string().min(1), connector: ConnectorName, account: z.string().optional(), host: z.string().optional() });
export type ConnectionSaved = z.infer<typeof ConnectionSaved>;

/** POST /connections/:id/sign-in: where to start a GitHub App sign-in. Both fields are optional: the host's config gives the defaults. */
export const SignInStart = z.strictObject({
  client_id: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/).optional(),
  base_url: z.string().min(1).optional(),
});

/** POST /connections/:id/sign-in: the flow's id, and the code the person types at GitHub's page, how long it lasts, and how often to ask. */
export const SignInStarted = z.object({
  flow: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.url({ protocol: /^https$/ }),
  expires_in: z.number().int().positive(),
  interval: z.number().int().positive(),
});
export type SignInStarted = z.infer<typeof SignInStarted>;

/** POST /connections/sign-ins/:flow: whether the person approved yet. A connected answer names the saved connection. */
export const SignInPoll = z.discriminatedUnion("state", [
  z.object({ state: z.literal("pending"), interval: z.number().int().positive() }),
  z.object({ state: z.literal("denied") }),
  z.object({ state: z.literal("expired") }),
  z.object({ state: z.literal("connected"), id: z.string().min(1), connector: ConnectorName, login: z.string() }),
]);
export type SignInPoll = z.infer<typeof SignInPoll>;

/** GET /git/repos?provider=: a repository a forge connection can see. Its clone URL is what `--repo` takes. */
export const GitRepo = z.object({ full_name: z.string(), clone_url: z.string(), default_branch: z.string(), private: z.boolean() });
export const GitRepos = z.array(GitRepo);
export const GitReposQuery = z.object({ provider: ConnectorName.optional() });
