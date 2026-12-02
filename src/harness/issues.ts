import type { SpecIssue } from "../agent-spec/index.ts";
import type { HarnessSpec } from "./spec.ts";

/** Apply-time errors for what a harness cannot express (P3.2 D4, B-11): Codex has no verified mapping for tool rules. */
export const harnessIssues = ({ run, permissions }: HarnessSpec): SpecIssue[] =>
  run.harness === "codex" && permissions.allow.length + permissions.deny.length > 0
    ? [{ path: "permissions", message: "codex cannot express tool allow and deny rules yet (P3.2 B-11)" }]
    : [];
