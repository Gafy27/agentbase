// The one config (P20.2). Every default value in the app lives in this schema; code reads values from a parsed Config and never from
// a literal. The file is config.json in dataDir, written by `init` with mode 0600. No environment variable is read (Q6).

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const Positive = z.number().int().positive();

/** Bytes of the random local token and of the sealing key that `init` writes. */
export const RANDOM_BYTES = 32;

/**
 * The connector settings, named as the connector definitions name them (src/connectors/*\/definition.ts). A host left unset turns its
 * connector off, except firecrawl and mcp, whose hosts default to the gateway. GitHub needs its App's keys before its host is set.
 */
const Connectors = z.object({
  AGENTBASE_FIRECRAWL_URL: z.url().optional(),
  AGENTBASE_FIRECRAWL_UPSTREAM: z.url().default("https://api.firecrawl.dev"),
  AGENTBASE_MCP_URL: z.url().optional(),
  AGENTBASE_GITHUB_URL: z.url().optional(),
  AGENTBASE_GITHUB_UPSTREAM: z.url().default("https://github.com"),
  AGENTBASE_GITHUB_API_UPSTREAM: z.url().default("https://api.github.com"),
  AGENTBASE_GITHUB_BRANCH_PREFIX: z.string().regex(/^[^\s]+\/$/).default("agentbase/"),
  AGENTBASE_GITHUB_APP_ID: z.string().min(1).optional(),
  AGENTBASE_GITHUB_APP_KEY: z.string().min(1).optional(),
  AGENTBASE_GITHUB_APP_SLUG: z.string().min(1).optional(),
  AGENTBASE_GITHUB_BOT_ID: z.coerce.number().int().positive().optional(),
  AGENTBASE_GITHUB_CLIENT_ID: z.string().min(1).optional(),
});

export const Config = z
  .object({
    dataDir: z.string().min(1).default(join(homedir(), ".agentbase")),
    dbFile: z.string().min(1).optional(),
    host: z.string().min(1).default("127.0.0.1"),
    port: z.number().int().min(1).max(65535).default(3000),
    /** The gateway (connector proxy) listens here, in the same process as the API. */
    gatewayPort: z.number().int().min(1).max(65535).default(3001),
    /** The local token the CLI sends. `init` generates it. */
    token: z.string().min(1).optional(),
    /** The key that seals stored secrets. `init` generates it (Q6). */
    sealKey: z.string().min(1).optional(),
    connectors: Connectors.prefault({}),
    /** The InstaBox template a base snapshot is built on. It must provide Node 22 and apt. */
    instabox: z.object({ template: z.string().min(1).default("universal") }).prefault({}),
    ssrf: z
      .object({
        names: z.array(z.string().min(1)).default(["localhost", "metadata", "metadata.google.internal"]),
        suffixes: z.array(z.string().startsWith(".")).default([".localhost", ".internal"]),
      })
      .prefault({}),
    timeouts: z
      .object({
        safetyNetMinutes: Positive.default(60),
        imageBuildMinutes: Positive.default(30),
        imageStepMinutes: Positive.default(10),
        imagePollSeconds: Positive.default(15),
        providerCallSeconds: Positive.default(120),
        proxyRequestMs: Positive.default(600_000),
        /** How long the one-hour SSH certificate the CLI asks for lasts (the session's length, not more). */
        sshCertificateSeconds: Positive.default(3600),
      })
      .prefault({}),
    limits: z.object({ inFlight: Positive.default(8), retryAfterSeconds: Positive.default(1) }).prefault({}),
    models: z.array(z.string().min(1)).default(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]),
  })
  .transform((c) => ({
    ...c,
    dbFile: c.dbFile ?? join(c.dataDir, "agentbase.db"),
    connectors: {
      ...c.connectors,
      AGENTBASE_FIRECRAWL_URL: c.connectors.AGENTBASE_FIRECRAWL_URL ?? `http://firecrawl.localhost:${c.gatewayPort}`,
      AGENTBASE_MCP_URL: c.connectors.AGENTBASE_MCP_URL ?? `http://mcp.localhost:${c.gatewayPort}`,
    },
  }));
export type Config = z.output<typeof Config>;

/** Reads config.json. It refuses a file readable or writable by anyone but its owner (mode looser than 0600), then parses it. */
export function loadConfig(path: string): Config {
  const mode = statSync(path).mode & 0o777;
  if (mode & ~0o600) throw new Error(`${path} has mode ${mode.toString(8)}; it must be 0600 or stricter`);
  return Config.parse(JSON.parse(readFileSync(path, "utf8")));
}
