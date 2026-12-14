// P19.4 custody: one 0600 store file, read by the agentbase process when a run starts. A secret leaves this file only in
// memory, for the caller that needs it. Nothing here prints one (C3): `status` returns names, kinds and times.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ModelProvider } from "../credentials/credentials.ts";
import { AGENTS } from "./registry.ts";
import { CredentialKind } from "./agent.ts";
import type { Credential } from "./proxy.ts";

/** D1: the providers a sandbox can be paired with. */
export const PAIRABLE_PROVIDERS = ["e2b", "daytona", "instabox"] as const;
export type PairableProvider = (typeof PAIRABLE_PROVIDERS)[number];

const AddedAt = z.iso.datetime();
const ModelItem = z.object({
  type: z.literal("model"),
  provider: ModelProvider,
  kind: CredentialKind,
  secret: z.string().min(1),
  added_at: AddedAt,
});
const ProviderItem = z.object({
  type: z.literal("provider"),
  name: z.enum(PAIRABLE_PROVIDERS),
  secret: z.string().min(1),
  added_at: AddedAt,
});
/** D3: a machine is a name, the provider it lives on and that provider's sandbox id. No secret. */
const MachineItem = z.object({
  type: z.literal("machine"),
  name: z.string().regex(/^[a-z0-9-]+$/),
  provider: z.enum(PAIRABLE_PROVIDERS),
  sandbox_id: z.string().min(1),
  /** The relay version last uploaded to this sandbox. Absent until the first upload; a run uploads again when it differs. */
  relay_version: z.string().optional(),
  added_at: AddedAt,
});
const Item = z.union([ModelItem, ProviderItem, MachineItem]);
export type Item = z.infer<typeof Item>;
const Store = z.array(Item);

/** The message `logout` prints (P19.4 D4). */
export const LOGOUT_MESSAGE = "Removed from this computer. This does not revoke it at the provider: to do that, sign out at the provider.";

/** The prompts `login` and `pair` use. The real implementation reads one line with echo off. */
export interface Ask {
  confirm(text: string): Promise<boolean>;
  secret(question: string): Promise<string>;
}

/** The store's path, beside the CLI's settings: `$XDG_CONFIG_HOME/agentbase/store.json`, or `~/.config/agentbase/store.json` (P19.4). */
export const storePath = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "agentbase", "store.json");

/** One key per slot: one model credential per provider, one per provider, one per machine name. A new item replaces the old one. */
const slot = (item: Item) => (item.type === "model" ? `model:${item.provider}` : item.type === "machine" ? `machine:${item.name}` : `provider:${item.name}`);

export function readStore(): Item[] {
  const path = storePath();
  return existsSync(path) ? Store.parse(JSON.parse(readFileSync(path, "utf8"))) : [];
}

function writeStore(items: Item[]): void {
  const path = storePath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(items, null, 2), { mode: 0o600 });
  chmodSync(tmp, 0o600); // the mode applies only when the file is created, so set it again
  renameSync(tmp, path);
}

const Secret = z.string().trim().min(1);

function put(item: Item): void {
  writeStore([...readStore().filter((i) => slot(i) !== slot(item)), item]);
}

/**
 * D2: stores the token or API key that is pasted. The agent is the one whose login takes the secret (its prefix); its terms are shown,
 * and must be accepted, before anything is stored.
 */
export async function login(ask: Ask): Promise<{ agent: string; kind: CredentialKind }> {
  const secret = Secret.parse(await ask.secret("token or API key: "));
  const agent = Object.values(AGENTS).find((a) => a.login.kindOf(secret) !== null);
  if (!agent) throw new Error("this is not a login any agent takes; nothing was stored");
  const kind = agent.login.kindOf(secret)!;
  if (agent.login.terms && !(await ask.confirm(agent.login.terms))) throw new Error("login cancelled; nothing was stored");
  put({ type: "model", provider: agent.login.provider, kind, secret, added_at: new Date().toISOString() });
  return { agent: agent.name, kind };
}

/** D3: stores a provider's key. */
export async function pair(name: PairableProvider, ask: Ask): Promise<void> {
  const secret = Secret.parse(await ask.secret(`${name} API key: `));
  put({ type: "provider", name, secret, added_at: new Date().toISOString() });
}

/** D4: deletes every model credential from this computer. It does not revoke them at the provider. */
export function logout(): string {
  writeStore(readStore().filter((i) => i.type !== "model"));
  return LOGOUT_MESSAGE;
}

/** The model credential for one login provider, for the run that needs it. */
export function modelCredential(provider: ModelProvider): Credential | undefined {
  const item = readStore().find((i) => i.type === "model" && i.provider === provider);
  return item?.type === "model" ? { kind: item.kind, secret: item.secret } : undefined;
}

/** The secret of one provider's key, for the run that needs it. */
export function providerKey(name: PairableProvider): string | undefined {
  const item = readStore().find((i) => i.type === "provider" && i.name === name);
  return item && "secret" in item ? item.secret : undefined;
}

/** The providers paired in the store, in the order they were paired. A new machine is created on one of these. */
export const pairedProviders = (): PairableProvider[] => readStore().flatMap((i) => (i.type === "provider" ? [i.name] : []));

/** D3: the machines the store knows, by name. */
export const machines = () => readStore().filter((i): i is z.infer<typeof MachineItem> => i.type === "machine");

export const machineOf = (name: string) => machines().find((m) => m.name === name);

/** D3: records a machine's sandbox id. Written as soon as the sandbox exists, so a later run can find it. */
export function putMachine(name: string, provider: PairableProvider, sandboxId: string): void {
  put({ type: "machine", name, provider, sandbox_id: sandboxId, added_at: new Date().toISOString() });
}

/** Records the relay version that was uploaded to a machine's sandbox, so a later run can skip the upload. */
export function setRelayVersion(name: string, relayVersion: string): void {
  const machine = machineOf(name);
  if (!machine) throw new Error(`no machine named ${name}`);
  put({ ...machine, relay_version: relayVersion });
}

/** D3: forgets a machine. Called only after its sandbox is destroyed. */
export function removeMachine(name: string): void {
  writeStore(readStore().filter((i) => slot(i) !== `machine:${name}`));
}

/** C3: what is stored, by name, kind and time. Never a secret. */
export function status(): Record<string, unknown>[] {
  return readStore().map((item) => {
    const meta: Record<string, unknown> = { ...item };
    delete meta.secret;
    return meta;
  });
}
