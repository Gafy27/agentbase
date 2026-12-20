// The Worker's only log path. Every line passes through the control plane's scanner (src/credentials/secret-scan.ts) before it
// is written, so a provider key in a message or a field is stored as a marker that names its kind, never as the value.
import { redact } from "../../src/credentials/secret-scan";

export type Level = "info" | "warn" | "error";

/** Scrubs one serialised line. Exported so the rule is testable on its own. */
export function scrub(line: string): string {
  return redact(line);
}

/** Writes one JSON line. The whole line is scrubbed, so nothing the caller passes in can carry a secret out. */
export function log(level: Level, message: string, fields: Record<string, unknown> = {}): void {
  const line = scrub(JSON.stringify({ level, message, ...fields }));
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}
