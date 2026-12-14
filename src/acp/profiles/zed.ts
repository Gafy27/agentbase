// Zed (design 5.2): one `agent_servers` entry per machine, added through Agent Settings → External Agents → Add Custom Agent.

import { z } from "zod";
import { PermissionMode } from "../../agent/approvals.ts";
import { SandboxId } from "../../sandbox/record.ts";
import { acpArgs, COMMAND, keepCwd, type ClientProfile } from "./profile.ts";

export const zed: ClientProfile = { id: "zed", defaults: { permissions: PermissionMode.enum.ask }, normalizeCwd: keepCwd };

const Entry = z.object({ machine: SandboxId, permissions: PermissionMode.optional() });

/** One Zed entry per machine. The key is the name Zed shows (design 5.2). */
export const zedAgentServers = (entries: z.input<typeof Entry>[]) => ({
  agent_servers: Object.fromEntries(
    z.array(Entry).parse(entries).map(({ machine, permissions }) => [
      `agentbase-${machine}`,
      { type: "custom", command: COMMAND, args: acpArgs(machine, permissions) },
    ]),
  ),
});
