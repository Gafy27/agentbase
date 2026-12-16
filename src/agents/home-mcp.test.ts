import { test } from "node:test";
import assert from "node:assert/strict";
import { parse as parseJsonc } from "jsonc-parser";
import { claudeCode } from "./claude-code/index.ts";
import { codex } from "./codex/index.ts";
import { entryHash, entryIn, HomeFileError, withEntry } from "./home-mcp.ts";
import type { HomeMcp, HomeMcpServer } from "./agent.ts";

const server = (token: string): HomeMcpServer => ({ url: "https://mcp.test/session", headers: { Authorization: `Bearer ${token}` } });
const claude: HomeMcp = claudeCode.homeMcp!;
const toml: HomeMcp = codex.homeMcp!;
const entryOf = (spec: HomeMcp, token: string) => spec.entry(server(token));
/** The credential an entry carries, in either shape: a JSON `headers` object, or a TOML `http_headers` table. */
const tokenIn = (spec: HomeMcp, text: string | null) => {
  const entry = entryIn(spec, text, "composio") as { headers?: Record<string, string>; http_headers?: Record<string, string> } | undefined;
  return (entry?.headers ?? entry?.http_headers)?.Authorization;
};

test("JSON: a missing or blank file gets the one entry under the agent's key path", () => {
  for (const text of [null, "", "  \n"]) {
    const out = withEntry(claude, text, "composio", entryOf(claude, "a"));
    assert.deepEqual(JSON.parse(out), { mcpServers: { composio: { type: "http", url: "https://mcp.test/session", headers: { Authorization: "Bearer a" } } } });
  }
});

test("JSON: other servers, keys and comments are kept byte for byte; only the composio entry changes", () => {
  const original = `{\n  // the person's own settings\n  "theme": "dark",\n  "mcpServers": {\n    "local": { "type": "stdio", "command": "node" }\n  }\n}\n`;
  const added = withEntry(claude, original, "composio", entryOf(claude, "a"));
  assert.match(added, /"local": \{ "type": "stdio", "command": "node" \}/, "the foreign server's text is kept");
  assert.match(added, /\/\/ the person's own settings/, "a comment is kept");
  assert.equal(tokenIn(claude, added), "Bearer a");
  assert.deepEqual((parseJsonc(added) as { mcpServers: Record<string, unknown> }).mcpServers.local, { type: "stdio", command: "node" });
  // a removal gives back the file the person had: the same bytes
  assert.equal(withEntry(claude, added, "composio", null), original);
});

test("JSON: an existing composio entry is replaced in place, and the same entry is a no-op", () => {
  const first = withEntry(claude, `{"mcpServers":{"local":{"command":"x"}},"theme":"light"}`, "composio", entryOf(claude, "a"));
  const second = withEntry(claude, first, "composio", entryOf(claude, "b"));
  assert.equal(tokenIn(claude, second), "Bearer b");
  assert.equal(JSON.parse(second).theme, "light");
  assert.deepEqual(JSON.parse(second).mcpServers.local, { command: "x" });
  assert.equal(entryHash(entryIn(claude, second, "composio")), entryHash(entryOf(claude, "b")));
});

test("JSON: removing the only entry leaves the agent's file otherwise intact", () => {
  const only = withEntry(claude, `{"theme":"dark"}`, "composio", entryOf(claude, "a"));
  const removed = JSON.parse(withEntry(claude, only, "composio", null));
  assert.equal(removed.theme, "dark");
  assert.equal(entryIn(claude, JSON.stringify(removed), "composio"), undefined);
});

test("JSON: a file that does not parse is refused, and nothing is written", () => {
  assert.throws(() => withEntry(claude, "{ not json", "composio", entryOf(claude, "a")), HomeFileError);
  assert.throws(() => withEntry(claude, "[1, 2]", "composio", entryOf(claude, "a")), HomeFileError, "a file that is not an object is refused");
  assert.throws(() => entryIn(claude, "{ broken", "composio"), HomeFileError);
});

test("TOML: foreign tables and comments are kept; the managed table is added at the end", () => {
  const original = `# my codex config\nmodel = "gpt-x"\n\n[mcp_servers.local]\n# keep me\ncommand = "node"\n\n[profile.fast]\nmodel = "y"\n`;
  const added = withEntry(toml, original, "composio", entryOf(toml, "a"));
  assert.match(added, /# my codex config/);
  assert.match(added, /# keep me/);
  assert.match(added, /\[mcp_servers\.composio\]\nurl = "https:\/\/mcp\.test\/session"\nhttp_headers = \{ Authorization = "Bearer a" \}/);
  assert.equal(tokenIn(toml, added), "Bearer a");
  assert.equal(withEntry(toml, added, "composio", null), original, "a removal gives back the file the person had");
});

test("TOML: an existing composio table is replaced with the new credential", () => {
  const first = withEntry(toml, `model = "x"\n`, "composio", entryOf(toml, "a"));
  const second = withEntry(toml, first, "composio", entryOf(toml, "b"));
  assert.equal(tokenIn(toml, second), "Bearer b");
  assert.equal(second.match(/\[mcp_servers\.composio\]/g)?.length, 1, "one table, not two");
  assert.match(second, /^model = "x"$/m);
});

test("TOML: a table's subtables belong to it, and are removed with it", () => {
  const text = `[mcp_servers.composio]\nurl = "https://old"\n\n[mcp_servers.composio.tools]\nenabled = true\n\n[mcp_servers.other]\nurl = "https://keep"\n`;
  const removed = withEntry(toml, text, "composio", null);
  assert.equal(removed, `[mcp_servers.other]\nurl = "https://keep"\n`);
});

test("TOML: a file that does not parse, or an entry written in a form agentbase does not edit, is refused", () => {
  assert.throws(() => withEntry(toml, "model = ", "composio", entryOf(toml, "a")), HomeFileError);
  assert.throws(
    () => withEntry(toml, `mcp_servers = { composio = { url = "https://old" } }\n`, "composio", entryOf(toml, "a")),
    (err: unknown) => err instanceof HomeFileError && /not as its own table/.test(err.message),
  );
});

test("TOML: a multi-line string that looks like a table header is not taken for one", () => {
  const text = `notes = """\n[mcp_servers.composio]\nnot a table\n"""\n`;
  const added = withEntry(toml, text, "composio", entryOf(toml, "a"));
  assert.match(added, /notes = """\n\[mcp_servers\.composio\]\nnot a table\n"""/, "the string is kept as it was");
  assert.equal(tokenIn(toml, added), "Bearer a");
});
