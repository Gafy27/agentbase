// Git credentials for service ADEs. Agentbase Claude Code sessions get helpers from planLaunch; T3 starts its own agents and never
// sources that session env, so sealed forge tokens (GitHub, GitLab, Bitbucket) must be placed on the machine itself: helper + cache under
// /tmp/agentbase, a user gitconfig that points at the helper, and gh on $HOME/.local/bin (on T3's PATH). Same keep cadence as ADE model logins.

import { open } from "../credentials/vault.ts";
import { gitProvider, gitProviders } from "../connectors/git/registry.ts";
import { assembleGitSandbox, GIT_HELPER, HELPER_DIR, type GitBinding } from "../connectors/git/sandbox.ts";
import { quote } from "../sandbox/shell.ts";
import { placeFiles } from "../session/launch.ts";
import { pairedAdesOf, type MachineRow } from "../storage/entities.ts";
import { usableToolConnections, type Db } from "../storage/store.ts";
import { messageOf } from "../acp/core/protocol.ts";
import { renewGitHubSignIns } from "../connectors/github/sign-in.ts";

/** User-level gitconfig include that names the helper; T3's agents read this without any session env. */
const AGENTBASE_GITCONFIG = '"$HOME/.agentbase/gitconfig"';
const LOCAL_BIN_GH = '"$HOME/.local/bin/gh"';

/** Bindings for every usable git connection the user has (one per provider that is connected with a sealed key). */
export function gitBindingsFor(db: Db, secret: Buffer, user: string): GitBinding[] {
  const bindings: GitBinding[] = [];
  for (const provider of gitProviders) {
    const connection = usableToolConnections(db, user, provider.id).find((c) => c.sealed);
    if (!connection?.sealed) continue;
    bindings.push({ provider, token: open(secret, Buffer.from(connection.sealed)), details: connection.details });
  }
  return bindings;
}

/**
 * Shell that writes the user gitconfig (include target) and puts gh on $HOME/.local/bin. The helper and token files are already placed
 * by placeFiles. Idempotent.
 */
export function adeGitUserScript(bindings: GitBinding[]): string {
  if (bindings.length === 0) return "";
  const assembled = assembleGitSandbox(bindings);
  const config = assembled.systemFiles.find((f) => f.path.endsWith("gitconfig"))?.content
    ?? `# agentbase git\n`;
  const configB64 = Buffer.from(config, "utf8").toString("base64");
  const hasGh = bindings.some((b) => gitProvider(b.provider.id)?.cli);
  return [
    "set -eu",
    `mkdir -p "$HOME/.agentbase" "$HOME/.local/bin"`,
    `printf %s ${quote(configB64)} | base64 -d > ${AGENTBASE_GITCONFIG}`,
    `chmod 644 ${AGENTBASE_GITCONFIG}`,
    // Ensure ~/.gitconfig includes ours once (do not wipe the person's other settings).
    `if [ ! -f "$HOME/.gitconfig" ] || ! grep -q 'path = ~/.agentbase/gitconfig' "$HOME/.gitconfig" 2>/dev/null; then`,
    `  printf '%s\\n' '[include]' '	path = ~/.agentbase/gitconfig' >> "$HOME/.gitconfig"`,
    `fi`,
    ...(hasGh ? [
      `if [ -x ${quote(HELPER_DIR + "/gh")} ]; then cp -f ${quote(HELPER_DIR + "/gh")} ${LOCAL_BIN_GH} && chmod 755 ${LOCAL_BIN_GH}; fi`,
    ] : []),
    "true",
  ].join("\n");
}

/**
 * Places git helpers and tokens on the sandbox for ADE agents. `run` is the sandbox user; `runAsRoot` is best-effort for /etc and
 * /usr/local/bin. No-op when there is no git connection.
 */
export async function syncAdeGit(
  db: Db,
  secret: Buffer,
  user: string,
  run: (command: string) => Promise<string>,
  runAsRoot?: (command: string) => Promise<string>,
): Promise<{ placed: string[] }> {
  for (const notice of await renewGitHubSignIns(db, secret, user)) console.error(notice);
  const bindings = gitBindingsFor(db, secret, user);
  if (bindings.length === 0) return { placed: [] };
  const assembled = assembleGitSandbox(bindings);
  await run(placeFiles(assembled.files));
  const userScript = adeGitUserScript(bindings);
  if (userScript) await run(userScript);
  if (runAsRoot && assembled.systemFiles.length > 0) {
    await runAsRoot(placeFiles(assembled.systemFiles)).catch(() => undefined);
  }
  return { placed: bindings.map((b) => b.provider.id) };
}

/**
 * Syncs git credentials on a machine that has a paired service ADE. Never throws: pairing and sessions keep going; the next sync retries.
 */
export async function keepAdeGit(
  db: Db,
  secret: Buffer,
  user: string,
  machine: Pick<MachineRow, "name" | "paired_ades">,
  run: (command: string) => Promise<string>,
  runAsRoot?: (command: string) => Promise<string>,
): Promise<void> {
  if (pairedAdesOf(machine.paired_ades).length === 0) return;
  try {
    await syncAdeGit(db, secret, user, run, runAsRoot);
  } catch (err) {
    console.error(`machine ${machine.name}: ADE git credentials not synced: ${messageOf(err)}`);
  }
}

/** Exported for tests: the helper path the user gitconfig must name. */
export const ADE_GIT_HELPER = GIT_HELPER;
