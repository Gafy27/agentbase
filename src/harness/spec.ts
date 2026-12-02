// The part of an agent version a harness adapter reads (P3.2). The turn queue parses the stored spec with this schema,
// so an adapter never sees a field it does not use.

import { z } from "zod";
import { HARNESSES, type Harness } from "../agent-spec/index.ts";

const Rule = z.object({ tool: z.string(), match: z.string().nullable() });

export const HarnessSpec = z.object({
  run: z.object({ harness: z.enum(HARNESSES), model: z.object({ id: z.string() }) }),
  instructions: z.array(z.object({ content: z.object({ text: z.string() }) })),
  mcp_servers: z.array(z.object({ name: z.string(), url: z.string(), headers: z.record(z.string(), z.string()) })),
  permissions: z.object({ allow: z.array(Rule), deny: z.array(Rule) }),
});
export type HarnessSpec = z.infer<typeof HarnessSpec>;

/** Where a harness keeps its config and session files. Resume reads them, so they must outlive the process. */
export const harnessHome = (harness: Harness) => `"$HOME/.agentbase/${harness}"`;

export const instructionText = (spec: HarnessSpec) => spec.instructions.map((i) => i.content.text).join("\n\n");
