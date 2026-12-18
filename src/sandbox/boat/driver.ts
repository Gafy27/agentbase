// Boat (https://boat.dev). A sandbox is an Ubuntu VM with systemd, whose default user has passwordless sudo. Stop archives it: its disk is
// kept and its processes are not, as Daytona's stop. The image is a saved snapshot, built from the recipe the first time a connection needs
// it (provision.ts), in a builder sandbox of its own. A sandbox's size is its type, named when it is created; with none it is the snapshot's.

import { BoatApi, Configuration, execCommand, ResponseError, type CommandResponse, type Sandbox, type SandboxStateEnum } from "@boatdev/sdk";
import type { Config } from "../../config.ts";
import { imageName, TAG, type Driver, type ListedState } from "../adapter.ts";
import { PortAddress } from "../port.ts";
import { runSteps } from "../provision.ts";
import { waitFor } from "../wait.ts";
import { boatSshCredentials } from "./ssh.ts";
import { typeOf } from "./sizes.ts";

/** The states a listing reports. A sandbox between states (provisioning, archiving, ...) reports none: the next sync reads it again. */
const STATES: Partial<Record<SandboxStateEnum, ListedState>> = { ready: "running", idle: "running", running: "running", archived: "paused" };

const isMissing = (err: unknown) => err instanceof ResponseError && err.response.status === 404;

/** the client is built with the key the server opened for it; nothing is read from the environment. */
export function boatDriver(cfg: Config, apiKey: string, base: string): Driver {
  const api = new BoatApi(new Configuration({ basePath: cfg.boat.api, accessToken: apiKey }));
  const callSeconds = Math.min(cfg.timeouts.providerCallSeconds, cfg.boat.maxCommandSeconds);
  // Not the SDK's waitUntilReady, which fails on a sandbox still archived the moment after a resume was asked for.
  const ready = (id: string) =>
    waitFor(`boat sandbox ${id} to be ready`, async () => {
      const { sandbox } = await api.get({ sandboxId: id });
      if (sandbox.state === "error" || sandbox.state === "cancelled") throw new Error(`boat sandbox ${id} is ${sandbox.state}: ${sandbox.error ?? ""}`);
      return STATES[sandbox.state] === "running" ? true : undefined;
    }, { timeoutMs: cfg.timeouts.providerCallSeconds * 1000, pollMs: cfg.timeouts.sandboxPollMs });
  /** One command run to completion, as the sandbox's own user. execCommand resends one that a waking sandbox refused before running it. */
  const run = async (id: string, command: string, seconds: number) => {
    const result = await execCommand(api, id, command, undefined, Math.min(seconds, cfg.boat.maxCommandSeconds));
    if (!("stdout" in result)) throw new Error(`boat started the command in sandbox ${id} in the background`);
    const { stdout, stderr, exitCode, timedOut, stdoutTruncated, stderrTruncated } = result as CommandResponse;
    if (timedOut) throw new Error(`the command in sandbox ${id} ran past ${seconds}s`);
    if (exitCode !== 0) throw new Error(`exit ${exitCode}: ${stderr}`);
    // A cut output would read as a whole one, so it is an error: the turn's log is read in chunks well under boat's cap (sandbox.pollChunkBytes).
    if (stdoutTruncated || stderrTruncated) throw new Error(`boat cut the output of the command in sandbox ${id}`);
    return stdout;
  };
  const snapshotStatus = async (name: string) => {
    try {
      return (await api.getSavedSnapshot({ name })).snapshot;
    } catch (err) {
      if (isMissing(err)) return undefined;
      throw err;
    }
  };
  return {
    async create(spec, tag) {
      const type = spec.cpu !== null && spec.memory_gib !== null ? typeOf(spec.cpu, spec.memory_gib) : undefined;
      const { sandbox } = await api.create({ createSandboxRequest: { from: imageName(spec, base), labels: { [TAG]: tag }, ...(type && { type }) } });
      await ready(sandbox.id);
      return sandbox.id;
    },
    async hasImage(name) {
      return (await snapshotStatus(name))?.status === "ready";
    },
    async buildImage(name, steps, log) {
      // ttlSeconds archives a builder whose worker died, so it is not left running for good; the finally deletes it in any other case.
      const { sandbox } = await api.create({ createSandboxRequest: { ttlSeconds: cfg.timeouts.imageBuildMinutes * 60 } });
      try {
        await ready(sandbox.id);
        await runSteps((command) => run(sandbox.id, command, cfg.timeouts.imageStepMinutes * 60), steps, log);
        if ((await snapshotStatus(name))?.status === "ready") return;
        try {
          await api.saveSavedSnapshot({ savedSnapshotSaveRequest: { sandboxId: sandbox.id, name } });
        } catch (err) {
          // The reason Boat refused the save is in the response body; log it before the error is rethrown as a generic 500.
          if (err instanceof ResponseError) console.error(`boat saveSavedSnapshot ${name}: HTTP ${err.response.status}: ${await err.response.text().catch(() => "<unreadable body>")}`);
          throw err;
        }
        await waitFor(`the boat snapshot ${name}`, async () => {
          const snapshot = await snapshotStatus(name);
          if (snapshot?.status === "failed") throw new Error(`the boat snapshot ${name} failed: ${snapshot.error ?? ""}`);
          return snapshot?.status === "ready" ? true : undefined;
        }, { timeoutMs: cfg.timeouts.imageBuildMinutes * 60_000, pollMs: cfg.timeouts.imagePollSeconds * 1000 });
      } finally {
        await api.deleteSandbox({ sandboxId: sandbox.id, xAsciiConfirmDelete: sandbox.id }); // saved, or the build failed: not needed any more
      }
    },
    async list() {
      const all: Sandbox[] = [];
      for (let cursor: string | null | undefined; ; ) {
        const page = await api.sandboxes({ ...(cursor && { cursor }) });
        all.push(...page.sandboxes);
        cursor = page.pageInfo?.nextCursor;
        if (!page.pageInfo?.hasMore || !cursor) break;
      }
      return all.map((s) => {
        const state = STATES[s.state];
        return { id: s.id, tags: s.labels ?? {}, ...(state && { state }) };
      });
    },
    isGone: isMissing,
    exec: (id, command) => run(id, command, callSeconds),
    async sshCredentials(id, publicKey) {
      // The ssh category: Boat authorizes the CLI's key on the running sandbox (sshKey), so the CLI connects with it and no certificate.
      const reply = await api.sshKey({ sandboxId: id, sshKeyRequest: { key: publicKey } });
      return boatSshCredentials(reply);
    },
    async publishPort(id, port) {
      // Public, as the other providers publish a port: the port's own protocol (T3 Code's DPoP, for one) is what checks a caller.
      const { url } = await api.hostPort({ sandboxId: id, hostPortRequest: { port, _public: true } });
      return PortAddress.parse({ url, port });
    },
    async suspend(id) {
      await api.stop({ sandboxId: id });
    },
    async resume(id) {
      const { sandbox } = await api.get({ sandboxId: id });
      if (sandbox.state === "archived" || sandbox.state === "archiving") await api.resume({ sandboxId: id });
      await ready(id);
    },
    async destroy(id) {
      await api.deleteSandbox({ sandboxId: id, xAsciiConfirmDelete: id });
    },
  };
}

