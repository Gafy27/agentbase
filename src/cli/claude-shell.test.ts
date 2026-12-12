import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { ClaudeSessionStart } from "../storage/entities.ts";
import { runSession, sshArgs } from "./claude-shell.ts";

test("the ssh arguments trust only the gateway certificate and offer only the one key", () => {
  const args = sshArgs(
    { host: "gw.example", port: 2222, username: "m_123" },
    { key: "/tmp/k/id", cert: "/tmp/k/id-cert.pub", knownHosts: "/tmp/k/known_hosts" },
    "exec claude",
  );
  assert.deepEqual(args, [
    "-t",
    "-p",
    "2222",
    "-i",
    "/tmp/k/id",
    "-o",
    "CertificateFile=/tmp/k/id-cert.pub",
    "-o",
    "UserKnownHostsFile=/tmp/k/known_hosts",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "IdentitiesOnly=yes",
    "m_123@gw.example",
    "exec claude",
  ]);
});

// A stand-in for the server's session routes: it records each request and answers with `endStatus` for the end.
async function fakeServer(endStatus: number) {
  const calls: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    calls.push(`${req.method} ${req.url}`);
    const status = req.url?.endsWith("/end") ? endStatus : 204;
    res.writeHead(status, { "content-type": "application/json" }).end(status === 204 ? undefined : JSON.stringify({ error: "gone" }));
  }).listen(0);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { calls, url, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** Captures what the CLI prints, so the test can check the command and placeholders never reach the terminal (D7). */
async function captured<T>(run: () => Promise<T>): Promise<{ result: T; printed: string[] }> {
  const printed: string[] = [];
  const log = console.error;
  console.error = (...args: unknown[]) => { printed.push(args.map(String).join(" ")); };
  try {
    return { result: await run(), printed };
  } finally {
    console.error = log;
  }
}

const COMMAND = "ANTHROPIC_BASE_URL='https://models.test' CLAUDE_CODE_OAUTH_TOKEN='placeholder-secret' claude -p --model 'm' -- 'hi'";
const start = (leaseSeconds = 30): ClaudeSessionStart => ({
  sessionId: "7c1d3a5e-0000-4000-8000-000000000001", messageId: "7c1d3a5e-0000-4000-8000-000000000002",
  command: COMMAND, leaseSeconds, notices: ["github: skipped, no connection"], sandboxId: "ib-1",
});

test("the CLI runs the command unmodified, renews while it runs, and ends the session once (P18.2 D8)", async () => {
  const fake = await fakeServer(204);
  process.env.AGENTBASE_URL = fake.url;
  try {
    let received = "";
    const { result, printed } = await captured(() => runSession(start(0.03), async (command) => {
      received = command;
      await sleep(60); // long enough for a renewal at a third of the lease
      return 0;
    }));
    assert.equal(result, 0);
    assert.equal(received, COMMAND);
    assert.ok(fake.calls.some((c) => c === `POST /claude-session/${start().messageId}/renew`), "the lease is renewed");
    assert.equal(fake.calls.filter((c) => c.endsWith("/end")).length, 1, "ended once");
    assert.ok(printed.every((line) => !line.includes("placeholder-secret") && !line.includes("ANTHROPIC_BASE_URL")), "the command is never printed");
  } finally {
    delete process.env.AGENTBASE_URL;
    await fake.close();
  }
});

test("a failed ssh still ends the session, and a refused end is one line that names no command (P18.2 D8)", async () => {
  const fake = await fakeServer(409);
  process.env.AGENTBASE_URL = fake.url;
  try {
    const { printed } = await captured(async () => {
      await assert.rejects(runSession(start(), async () => { throw new Error("ssh is gone"); }), /ssh is gone/);
    });
    assert.equal(fake.calls.filter((c) => c.endsWith("/end")).length, 1, "ended once on the error path");
    assert.equal(printed.length, 1);
    assert.match(printed[0]!, /could not end the session \(HTTP 409\)/);
    assert.ok(!printed[0]!.includes("placeholder-secret"));
  } finally {
    delete process.env.AGENTBASE_URL;
    await fake.close();
  }
});
