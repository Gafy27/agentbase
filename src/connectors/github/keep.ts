// The GitHub sign-in keeper: the server's sweep that renews each GitHub App sign-in before its user token ends, and gives every renewed
// token to the person's running sandboxes (src/connectors/github/sign-in.ts). GitHub ends a user token as soon as it renews it, so a
// renewal made anywhere (this sweep, a launch, a repository list, an ADE sync) is followed here: the new token is written over the token
// cache in each running sandbox that has one (src/connectors/git/sandbox.ts cacheRefreshScript), and the session's git and gh read it at
// their next call. A sandbox that was never given a token is left alone, so the sweep does not wake or touch an idle one for nothing.
// Runs on config `github.renewSweepSeconds`; it never throws, and each failure is logged.

import { cacheRefreshScript } from "../git/sandbox.ts";
import { gitProvider } from "../git/registry.ts";
import { listMachines, usableToolConnections, usersWithRenewals, type Db } from "../../storage/store.ts";
import type { MachineRow } from "../../storage/entities.ts";
import { onGitHubRenewal, renewGitHubSignIns, type GitHubCalls } from "./sign-in.ts";
import { gitHubToken } from "./token.ts";

const CONNECTOR = "github";

export interface KeeperDeps {
  db: Db;
  secret: Buffer;
  /** How often the sweep runs, in seconds (config github.renewSweepSeconds). */
  sweepSeconds: number;
  /** The command runner for one machine's sandbox, as its user. Throws when the machine has no usable connection. */
  runner(user: string, machine: MachineRow): (command: string) => Promise<string>;
  calls?: GitHubCalls;
  log?: (line: string) => void;
}

export interface GitHubKeeper {
  /** One sweep now: renews what is near its end. Never throws. */
  run(): Promise<void>;
  /** Gives the user's current GitHub token to their running sandboxes. Never throws. */
  push(user: string): Promise<void>;
  start(): void;
  stop(): void;
}

export function githubKeeper(deps: KeeperDeps): GitHubKeeper {
  const log = deps.log ?? ((line: string) => console.error(line));
  let timer: NodeJS.Timeout | undefined;
  let unsubscribe: (() => void) | undefined;
  let sweeping: Promise<void> | null = null;

  async function push(user: string): Promise<void> {
    try {
      const provider = gitProvider(CONNECTOR)!;
      const connection = usableToolConnections(deps.db, user, CONNECTOR).find((c) => c.sealed);
      if (!connection) return;
      const current = await gitHubToken(deps.secret, connection);
      if (!current) return;
      const script = cacheRefreshScript([{ provider, token: current.token, details: connection.details }]);
      const machines = listMachines(deps.db, user).filter((m) => m.state === "running" && m.provider_sandbox_id !== null);
      await Promise.all(machines.map((m) => deps.runner(user, m)(script).catch((err) => {
        log(`machine ${m.name}: the renewed GitHub token was not placed: ${err instanceof Error ? err.message : String(err)}`);
      })));
    } catch (err) {
      log(`the renewed GitHub token was not placed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function sweep(): Promise<void> {
    for (const user of usersWithRenewals(deps.db, CONNECTOR)) {
      try {
        for (const notice of await renewGitHubSignIns(deps.db, deps.secret, user, deps.calls)) log(notice);
        // In app mode the sandboxes hold an App installation token, which is minted again near its end and given to them here.
        const connection = usableToolConnections(deps.db, user, CONNECTOR).find((c) => c.sealed);
        if (connection && (await gitHubToken(deps.secret, connection))?.minted) await push(user);
      } catch (err) {
        log(`GitHub sign-ins not renewed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // One sweep at a time: a slow GitHub does not stack passes.
  const run = () => (sweeping ??= sweep().finally(() => { sweeping = null; }));

  return {
    run,
    push,
    start() {
      if (timer) return;
      unsubscribe = onGitHubRenewal((user) => void push(user));
      timer = setInterval(() => void run(), deps.sweepSeconds * 1000);
      timer.unref();
      void run();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      unsubscribe?.();
      unsubscribe = undefined;
    },
  };
}
