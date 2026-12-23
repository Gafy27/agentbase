// The Worker's only log path. One JSON line per request and per error. Every line is scrubbed before it is written: provider keys
// and other credential shapes by src/credentials/secret-scan.ts, and emails here. Request and response bodies are never passed in.
import { redact } from "../../src/credentials/secret-scan";

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

/** Scrubs one serialised line. Exported so the rule is testable on its own. */
export function scrub(line: string): string {
  return redact(line).replace(EMAIL, "[redacted: email]");
}

/** Writes one line: ts, level, event, then the fields the caller names (request_id, user_id, route, status, ms, ...). */
export function log(level: "info" | "error", event: string, fields: Record<string, unknown> = {}): void {
  const line = scrub(JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields }));
  if (level === "error") console.error(line);
  else console.log(line);
}
