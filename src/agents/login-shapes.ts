// The host-free pieces of each agent's login that the login sync needs (src/ades/login-sync.ts): the agent's name, the home its login is kept
// in, and the login's provider, file, parse and token. Each agent's index.ts takes these values from here, so each is written once. The
// Worker imports this file, so it imports nothing node-only: the agents' login-file.ts modules hold the parts that need nothing but zod.

import type { ModelProvider } from "../credentials/credentials.ts";
import * as claudeCode from "./claude-code/login-file.ts";
import * as codex from "./codex/login-file.ts";
import * as grok from "./grok/login-file.ts";

/** What the login sync reads of an agent. An AgentProvider (src/agents/agent.ts) has all of it. */
export interface LoginShape {
  name: string;
  home: { dir: string };
  login: {
    provider: ModelProvider;
    file: string;
    parse(text: string): unknown;
    tokenOf(text: string): string;
  };
}

export const CLAUDE_CODE: LoginShape = {
  name: "claude-code",
  home: { dir: ".claude" },
  login: { provider: "anthropic", file: claudeCode.CREDENTIALS_FILE, parse: claudeCode.parseCredentials, tokenOf: claudeCode.tokenOf },
};

export const CODEX: LoginShape = {
  name: "codex",
  home: { dir: ".codex" },
  login: { provider: "openai", file: codex.AUTH_FILE, parse: codex.parseAuth, tokenOf: codex.tokenOf },
};

export const GROK: LoginShape = {
  name: "grok",
  home: { dir: ".grok" },
  login: { provider: "xai", file: grok.AUTH_FILE, parse: grok.parseAuth, tokenOf: grok.tokenOf },
};

/** The ADE agents whose logins are synced, in the order the sync runs them. The Worker passes this list to the sync. */
export const LOGIN_AGENTS: readonly LoginShape[] = [CLAUDE_CODE, CODEX, GROK];
