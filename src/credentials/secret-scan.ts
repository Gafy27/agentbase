// Credential detection for memory notes and anything a person pastes into a bot (P17.2 D7, L1). A connector adds the token shapes it
// issues (P15.2 D2). The scan reports the kind of match, never the value.
import { registry } from "../gateway/registry.ts";

// A connector's token shapes come first, so a specific kind is named rather than the generic bearer rule.
const PATTERNS: readonly { kind: string; re: RegExp }[] = [
  ...registry.flatMap((def) => def.secretPatterns),
  { kind: "Anthropic API key", re: /sk-ant-[A-Za-z0-9_-]{20,}/ },
  { kind: "OpenAI API key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/ },
  { kind: "AWS access key id", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: "Slack token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { kind: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: "private key block", re: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/ },
  { kind: "bearer token", re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}={0,2}/ },
];

/** Returns the kinds of credential-looking text found in `text`; empty when clean. */
export function findCredentialKinds(text: string): string[] {
  return PATTERNS.filter((p) => p.re.test(text)).map((p) => p.kind);
}

/** P17.2 D7: the text with each token-shaped match replaced by a marker that names its kind. The value is never kept. */
export function redact(text: string): string {
  return PATTERNS.reduce((out, p) => out.replace(new RegExp(p.re.source, "g"), `[redacted: ${p.kind}]`), text);
}
