import { z } from 'zod';
import { ModelId } from '../agents/agent.ts';
import { PairableName } from '../sandbox/index.ts';

export { ModelId };

// Every default in P19.x lives here. Nothing else in the package names a host, port, model or limit.
// InstaBox carries the relay over SSH. E2B has no SSH to its sandboxes, so it carries the relay as a streamed command over its API
// connection (P19.3 S3). The providers a machine can run on are the registry's pairable ones (src/sandbox/index.ts), each with its own
// `local` in its folder.
export { PairableName as PROVIDERS };

/** A path inside the sandbox: absolute, or under `$HOME`. It goes into the sandbox's shell command, so only plain path characters. */
export const SandboxPath = z.string().regex(/^(\$HOME(\/[A-Za-z0-9._-]+)*|\/[A-Za-z0-9._/-]*)$/);

export const ConfigSchema = z.object({
  /** The model a run uses when it names none. Left out, the agent's first model. */
  AGENTBASE_MODEL: ModelId.optional(),
  /** D3: requests per minute the proxy allows one run. Open question Q2; this is a placeholder until it is measured. */
  AGENTBASE_PROXY_RPM: z.coerce.number().int().positive().default(60),
  /** D1a: the path allowlist. Left out, the agent's own paths (src/agents/agent.ts AgentProxy.paths); every other path gets 404. */
  AGENTBASE_PROXY_PATHS: z
    .string()
    .min(1)
    .optional()
    .transform((s) => s?.split(',').map((p) => p.trim())),
  /** The ssh binary the tunnel runs. */
  AGENTBASE_SSH: z.string().min(1).default('ssh'),
  /** The per-run agent that holds the ephemeral key in memory, and the tool that loads the key into it (D4). */
  AGENTBASE_SSH_AGENT: z.string().min(1).default('ssh-agent'),
  AGENTBASE_SSH_ADD: z.string().min(1).default('ssh-add'),
  /** P19.3 D3: ssh sends a keepalive every interval; with count misses in a row it exits, so a dead link fails within about 15 s. */
  AGENTBASE_SSH_ALIVE_SECONDS: z.coerce.number().int().positive().default(5),
  AGENTBASE_SSH_ALIVE_COUNT: z.coerce.number().int().positive().default(2),
  /** How long a run waits for the tunnel's forward to answer before it fails. */
  AGENTBASE_TUNNEL_READY_SECONDS: z.coerce.number().int().positive().default(30),
  /** How often the run probes the forward while it waits. */
  AGENTBASE_TUNNEL_POLL_MS: z.coerce.number().int().positive().default(500),
  /** The sandbox's loopback port the relay listens on for the model (the agent's base URL, src/agents/agent.ts). */
  AGENTBASE_TUNNEL_PORT: z.coerce.number().int().positive().default(8787),
  /** The sandbox directory the relay's files are uploaded to. It goes into the ssh command, so only plain path characters. */
  AGENTBASE_TUNNEL_RELAY_DIR: z.string().regex(/^\/[A-Za-z0-9._/-]+$/).default('/tmp/agentbase-relay'),
  /** The most payload bytes one relay frame carries. Longer data is split across frames. */
  AGENTBASE_TUNNEL_FRAME_BYTES: z.coerce.number().int().positive().default(65536),
  /** Every sandbox this tool creates is named with this prefix, so a listing can find it (P19.3 D1). */
  AGENTBASE_SANDBOX_PREFIX: z.string().regex(/^[a-z0-9-]+$/).default('agentbase-'),
  /** Where each session's HOME lives in the sandbox: `<this>/sessions/<session id>/home`. The agent works in `$HOME/work` of that HOME. */
  AGENTBASE_SANDBOX_STATEDIR: SandboxPath.default('$HOME/.agentbase'),
  /** The InstaBox template a sandbox starts from. */
  AGENTBASE_INSTABOX_TEMPLATE: z.string().min(1).default('universal'),
  /** The E2B template a sandbox starts from. It must have node (the relay and the agent run on it). */
  AGENTBASE_E2B_TEMPLATE: z.string().min(1).default('agentbase-node24'),
  /** How long an E2B sandbox runs before it auto-pauses, in minutes. Each connect renews it. */
  AGENTBASE_E2B_TIMEOUT_MINUTES: z.coerce.number().int().positive().default(60),
});
export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return ConfigSchema.parse(env);
}
