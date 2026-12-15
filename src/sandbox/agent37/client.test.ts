// The Agent37 client against a stand-in for its API: what it sends, how it reads an error, and which answers it sends again.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Config } from "../../config.ts";
import { shellAdapter } from "../adapter.ts";
import { parseRecipe } from "../provision.ts";
import { SandboxGoneError } from "../../ports.ts";
import { Agent37Error, agent37Client } from "./client.ts";
import { agent37Driver } from "./driver.ts";

type Answer = { status: number; body?: unknown; headers?: Record<string, string> };
/** Replaces fetch for one test: each request gets the next answer, and is kept for the test to read. */
function fakeApi(t: { after(fn: () => void): void }, answers: Answer[]) {
  const sent: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, method: init.method ?? "GET", headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const answer = answers.shift();
    if (!answer) throw new Error(`no answer left for ${url}`);
    return new Response(answer.body === undefined ? "" : JSON.stringify(answer.body), { status: answer.status, headers: answer.headers });
  }) as typeof fetch;
  t.after(() => void (globalThis.fetch = real));
  return sent;
}

const endpoints = { api: "https://api.test/v1", exec: "https://exec.test/v1" };
const options = { requestMs: 5000, retries: 2, retryAfterMs: 1 };

test("the control plane takes a bearer key and commands take X-Agent37-Key; a command carries one idempotency name across its sends", async (t) => {
  const sent = fakeApi(t, [
    { status: 200, body: { data: [{ id: "abc", status: "running", metadata: { k: "v" } }] } },
    { status: 503, body: { error: { code: "try_again", message: "waking" } } },
    { status: 200, body: { exit_code: 0, stdout: "hi\n", stderr: "", truncated: false } },
  ]);
  const client = agent37Client(endpoints, "sk_live_x", options);
  assert.deepEqual(await client.list(), [{ id: "abc", status: "running", metadata: { k: "v" } }]);
  assert.equal(sent[0].headers.authorization, "Bearer sk_live_x");
  const result = await client.exec("abc", "echo hi");
  assert.equal(result.stdout, "hi\n");
  assert.equal(sent[1].url, "https://exec.test/v1/instances/abc/exec");
  assert.equal(sent[1].headers["x-agent37-key"], "sk_live_x");
  assert.equal((sent[1].body as { name: string }).name, (sent[2].body as { name: string }).name, "a resend is the same command");
});

test("both error shapes are read; a code that may have done something is not sent again", async (t) => {
  fakeApi(t, [{ status: 404, body: { error: "not_found" } }, { status: 402, body: { error: { code: "insufficient_balance", message: "top up" } } }]);
  const client = agent37Client(endpoints, "k", options);
  await assert.rejects(client.get("gone"), (err) => err instanceof Agent37Error && err.status === 404 && err.code === "not_found");
  await assert.rejects(client.create({ template: "t", type: "default", region: "us" }), (err) => err instanceof Agent37Error && err.code === "insufficient_balance");
});

test("a retryable answer is sent again only as many times as configured", async (t) => {
  const sent = fakeApi(t, [
    { status: 503, body: { error: { code: "no_capacity", message: "" } } },
    { status: 503, body: { error: { code: "no_capacity", message: "" } } },
    { status: 503, body: { error: { code: "no_capacity", message: "" } } },
  ]);
  await assert.rejects(agent37Client(endpoints, "k", options).create({ template: "t", type: "default", region: "us" }), /no_capacity/);
  assert.equal(sent.length, 3);
});

test("a port published before is read from the instance", async (t) => {
  fakeApi(t, [
    { status: 409, body: { error: { code: "public_port_exists", message: "" } } },
    { status: 200, body: { id: "abc", status: "running", public_ports: [{ port: 3774, url: "https://p.agent37.app" }] } },
  ]);
  assert.equal(await agent37Client(endpoints, "k", options).publishPort("abc", 3774), "https://p.agent37.app");
});

test("through the adapter: a deleted instance is SandboxGoneError, a cut output fails, and a listing reports state and tags", async (t) => {
  fakeApi(t, [
    { status: 404, body: { error: "not_found" } },
    { status: 200, body: { exit_code: 0, stdout: "x", stderr: "", truncated: true } },
    { status: 404, body: { error: "not_found" } },
    {
      status: 200,
      body: { data: [
        { id: "a", status: "sleeping", metadata: { agentbase_machine: "9b1d6c2e-3f4a-4b5c-8d6e-7f8091a2b3c4" } },
        { id: "b", status: "waking", metadata: { agentbase_machine: "9b1d6c2e-3f4a-4b5c-8d6e-7f8091a2b3c5", n: 1 } },
      ] },
    },
  ]);
  const cfg = Config.parse({ agent37: { api: endpoints.api, exec: endpoints.exec, retries: 0 } });
  const sandbox = shellAdapter(agent37Driver(cfg, "k", "base"), parseRecipe("FROM x\nRUN true\n"), cfg);
  await assert.rejects(sandbox.run("a", "true"), SandboxGoneError);
  await assert.rejects(sandbox.run("a", "true"), /cut the output/);
  await sandbox.destroy("a"); // already gone: done
  assert.deepEqual(await sandbox.list(), [
    { id: "a", tag: "9b1d6c2e-3f4a-4b5c-8d6e-7f8091a2b3c4", state: "paused" },
    { id: "b", tag: "9b1d6c2e-3f4a-4b5c-8d6e-7f8091a2b3c5" },
  ]);
});

test("through the adapter: a turn's command runs as the default user, and a root step names root in the request, with no sudo", async (t) => {
  const ok = { status: 200, body: { exit_code: 0, stdout: "", stderr: "", truncated: false } };
  const sent = fakeApi(t, [ok, ok]);
  const cfg = Config.parse({ agent37: { api: endpoints.api, exec: endpoints.exec, retries: 0 } });
  const sandbox = shellAdapter(agent37Driver(cfg, "k", "base"), parseRecipe("FROM x\nRUN true\n"), cfg);
  await sandbox.run("a", "echo turn");
  await sandbox.runAsRoot("a", "systemctl daemon-reload");
  const bodies = sent.map((s) => s.body as { command: string; user?: string });
  assert.equal(bodies[0].user, undefined, "a turn runs as the instance's own user");
  assert.deepEqual([bodies[1].user, bodies[1].command], ["root", "systemctl daemon-reload"]);
});
