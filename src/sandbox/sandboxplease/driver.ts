// SandboxPlease, pinned to InstaBox. A sandbox is started on InstaBox through SandboxPlease's API and billed per second from prepaid
// credits, so no InstaBox subscription is needed. Routing is pinned to InstaBox with fallbacks off, so a sandbox never starts on
// another provider. SandboxPlease keeps no tag, so the machine tag is kept in the database (labels.ts).
//
// InstaBox cannot snapshot through SandboxPlease, so no image is saved. A sandbox boots from the InstaBox base (or the template the
// caller named), and the recipe's steps are run in it once it is created (prepare).

import type { Config } from "../../config.ts";
import type { SandboxRecord } from "../record.ts";
import { TAG, type Driver, type ListedState } from "../adapter.ts";
import { PortAddress } from "../port.ts";
import { runSteps } from "../provision.ts";
import { instabox } from "../instabox/index.ts";
import { ExecReply, PortReply, SandboxListReply, SandboxObject, SandboxPleaseError, spCall } from "./client.ts";
import { dropLabel, labelsOf, setLabel } from "./labels.ts";

/** The InstaBox sizes SandboxPlease offers, by vCPU, as a sandbox's `sandbox` field names them (catalog: `GET /v1/catalog`). */
const SIZE_NAME: Record<number, string> = { 1: "small", 2: "standard", 8: "large" };
/** The routing that keeps a sandbox on InstaBox. */
const PINNED = { only: [instabox.name], allow_fallbacks: false };
const MAX_LIFETIME_S = 86_400;

const sizeName = (cpu: number): string => {
  const name = SIZE_NAME[cpu];
  if (!name) throw new Error(`InstaBox has no size with ${cpu} vCPU`);
  return name;
};

const lifetime = (minutes: number) => Math.min(minutes * 60, MAX_LIFETIME_S);

/** every call takes the key the server opened for it; nothing is read from the environment. */
export function sandboxPleaseDriver(cfg: Config, apiKey: string): Driver {
  const callMs = cfg.timeouts.providerCallSeconds * 1000;
  const call = (method: string, path: string, body?: unknown, timeoutMs = callMs) => spCall(apiKey, method, path, { body, timeoutMs });

  /** A command in a sandbox, through SandboxPlease's exec. A non-zero exit throws, with the end of its output. */
  const run = async (id: string, command: string, timeoutS: number): Promise<string> => {
    const reply = ExecReply.parse(await call("POST", `/v1/sandboxes/${id}/exec`, { cmd: command, timeout: timeoutS }, (timeoutS + 30) * 1000));
    if (reply.exit_code !== 0) {
      throw new Error(`the command in sandbox ${id} exited ${reply.exit_code}: ${(reply.stderr || reply.stdout).trim().slice(-2000)}`);
    }
    return reply.stdout;
  };

  return {
    async create(spec: SandboxRecord, tag: string) {
      // The provider's own timer is the safety net, as on the other providers: the machine's idle time pauses it (idle.ts), and is
      // not a lifetime. The spec does not carry it anyway, since newSandbox passes only the size and image.
      const timeout = lifetime(cfg.timeouts.safetyNetMinutes);
      const sandbox = spec.cpu !== null ? `${instabox.name}/${sizeName(spec.cpu)}` : instabox.name;
      // A template the caller named boots in its place; otherwise the sandbox is the InstaBox base at the spec's size.
      const body = spec.image !== null ? { sandbox, provider: PINNED, template: spec.image, timeout } : { sandbox, provider: PINNED, timeout };
      const made = SandboxObject.parse(await call("POST", "/v1/sandboxes", body));
      setLabel("sandbox", made.id, tag);
      return made.id;
    },
    async prepare(id: string, steps: string[], log: (line: string) => void) {
      await runSteps((command) => run(id, command, cfg.timeouts.imageStepMinutes * 60), steps, log);
    },
    async list() {
      const tags = labelsOf("sandbox");
      return SandboxListReply.parse(await call("GET", "/v1/sandboxes")).data.flatMap((s) => {
        if (s.status === "killed") return [];
        const state: ListedState | undefined = s.status === "running" ? "running" : s.status === "paused" ? "paused" : undefined;
        const label = tags.get(s.id);
        const sandboxTags: Record<string, string> = label ? { [TAG]: label } : {};
        return [{ id: s.id, tags: sandboxTags, ...(state && { state }) }];
      });
    },
    async publishPort(id: string, port: number) {
      // A public URL for a port the sandbox listens on (GET /v1/sandboxes/:id/ports/:port).
      return PortAddress.parse({ url: PortReply.parse(await call("GET", `/v1/sandboxes/${id}/ports/${port}`)).url, port });
    },
    isGone: (err: unknown) => err instanceof SandboxPleaseError && err.status === 404,
    exec: (id: string, command: string) => run(id, command, cfg.timeouts.providerCallSeconds),
    async suspend(id: string) {
      await call("POST", `/v1/sandboxes/${id}/pause`);
    },
    async resume(id: string) {
      await call("POST", `/v1/sandboxes/${id}/resume`);
    },
    async destroy(id: string) {
      try {
        await call("DELETE", `/v1/sandboxes/${id}`);
      } catch (err) {
        // Gone already: its tag has nothing left to find. Any other failure keeps the tag, since the sandbox may still run.
        if (err instanceof SandboxPleaseError && err.status === 404) dropLabel("sandbox", id);
        throw err;
      }
      dropLabel("sandbox", id);
    },
    dropsProcesses: true,
  };
}
