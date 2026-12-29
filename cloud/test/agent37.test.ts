// The Agent37 driver against a fake of its API (fetchMock): what the Worker sends, how it reads each answer, and which errors it sends again.
// Nothing here reaches Agent37. The live run (npm run test:live -- agent37) is the proof that it answers as the fake does.
import { fetchMock } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseRecipe } from "../../src/sandbox/image";
import { agent37, Agent37Error } from "../src/agent37";
import DOCKERFILE from "../src/image.generated";

const API = "https://api.agent37.com";
const EXEC = "https://sandbox.agent37.app";
const KEY = "sk_live_NOTAREALKEY_0123456789";
const agentbase = parseRecipe(DOCKERFILE).image;

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(() => {
  fetchMock.deactivate();
});

const api = () => fetchMock.get(API);
const commands = () => fetchMock.get(EXEC);
const instances = (method: string, path: string) => api().intercept({ path, method });
const ok = { exit_code: 0, stdout: "", stderr: "", truncated: false };

describe("agent37 is headless", () => {
  it("has no terminal and no ssh, so the Worker fails a terminal for it at once", () => {
    expect(agent37.openPty).toBeUndefined();
    expect(agent37.sshCredentials).toBeUndefined();
  });
});

describe("agent37 check", () => {
  it("a listing that answers is ok; a refused key is refused; a failed call or an answer that is not Agent37's is unavailable", async () => {
    instances("GET", "/v1/instances").reply(200, { data: [] });
    expect(await agent37.check(KEY)).toBe("ok");
    instances("GET", "/v1/instances").reply(401, { error: "unauthorized" });
    expect(await agent37.check(KEY)).toBe("refused");
    instances("GET", "/v1/instances").reply(500, "boom");
    expect(await agent37.check(KEY)).toBe("unavailable");
    instances("GET", "/v1/instances").reply(200, { data: "a captive portal" });
    expect(await agent37.check(KEY)).toBe("unavailable");
  });

  it("an instance in a status the driver does not know does not refuse the key", async () => {
    instances("GET", "/v1/instances").reply(200, { data: [{ id: "a", status: "hibernating" }] });
    expect(await agent37.check(KEY)).toBe("ok");
  });
});

describe("agent37 create", () => {
  it("an explicit image is the template the instance starts from, with the settings' type and region", async () => {
    instances("POST", "/v1/instances").reply(
      201,
      (req) => {
        const body = JSON.parse(String(req.body));
        return body.template === "mine" && body.type === "default" && body.region === "us" && body.metadata.agentbase_machine === "m1"
          ? { id: "inst-1", status: "running" }
          : { error: "wrong body" };
      },
    );
    expect(await agent37.create(KEY, { image: "mine", size: { cpu: null, memory_gib: null }, timeoutMinutes: 30, metadata: { agentbase_machine: "m1" } })).toBe("inst-1");
  });

  it("with no image, the agentbase template is built first in a builder, which is deleted; the instance starts from it", async () => {
    // Not built yet: two checks before the build (ensureImage's), then ready once the snapshot is saved.
    instances("GET", `/v1/templates/${agentbase}`).reply(404, { error: "not_found" }).times(2);
    instances("GET", `/v1/templates/${agentbase}`).reply(200, { name: agentbase, status: "ready" });
    instances("POST", "/v1/instances").reply(201, (req) => (JSON.parse(String(req.body)).template === "agent37-base" ? { id: "builder-1", status: "running" } : {}));
    commands()
      .intercept({ path: "/v1/instances/builder-1/exec", method: "POST", body: (raw) => JSON.parse(raw).user === "root" })
      .reply(200, ok)
      .persist();
    instances("POST", "/v1/instances/builder-1/snapshot").reply(202, { name: agentbase, status: "saving" });
    instances("DELETE", "/v1/instances/builder-1").reply(204, "");
    instances("POST", "/v1/instances").reply(201, (req) => (JSON.parse(String(req.body)).template === agentbase ? { id: "inst-2", status: "running" } : {}));

    expect(await agent37.create(KEY, { size: { cpu: null, memory_gib: null }, timeoutMinutes: 30, metadata: { agentbase_machine: "m2" } })).toBe("inst-2");
  });
});

describe("agent37 commands", () => {
  it("run returns the command's stdout", async () => {
    commands().intercept({ path: "/v1/instances/inst-1/exec", method: "POST", headers: { "x-agent37-key": KEY } }).reply(200, { ...ok, stdout: "hi\n" });
    expect(await agent37.run(KEY, "inst-1", "echo hi", 30)).toBe("hi\n");
  });

  it("a non-zero exit throws with its stderr, and so does output Agent37 cut short", async () => {
    commands().intercept({ path: "/v1/instances/inst-1/exec", method: "POST" }).reply(200, { exit_code: 2, stdout: "", stderr: "no such file", truncated: false });
    await expect(agent37.run(KEY, "inst-1", "cat nope", 30)).rejects.toThrow("exit 2: no such file");
    commands().intercept({ path: "/v1/instances/inst-1/exec", method: "POST" }).reply(200, { ...ok, stdout: "partial", truncated: true });
    await expect(agent37.run(KEY, "inst-1", "cat big", 30)).rejects.toThrow("cut the output");
  });

  it("start runs the command detached with setsid and returns the pid the shell printed", async () => {
    commands()
      .intercept({
        path: "/v1/instances/inst-1/exec",
        method: "POST",
        body: (raw) => JSON.parse(raw).command.startsWith("setsid sh -c ") && JSON.parse(raw).command.endsWith("& echo $!"),
      })
      .reply(200, { ...ok, stdout: "4242\n" });
    expect(await agent37.start(KEY, "inst-1", "claude -p hi", 30)).toBe(4242);
  });

  it("a command that answers after a 503 with a retryable code is sent again with the same name", async () => {
    // The reply callback runs only for the request an interceptor answers, so it sees each send once.
    const names: string[] = [];
    commands()
      .intercept({ path: "/v1/instances/inst-1/exec", method: "POST" })
      .reply(503, (req) => {
        names.push(JSON.parse(String(req.body)).name);
        return { error: { code: "try_again", message: "waking" } };
      });
    commands()
      .intercept({ path: "/v1/instances/inst-1/exec", method: "POST" })
      .reply(200, (req) => {
        names.push(JSON.parse(String(req.body)).name);
        return ok;
      });
    expect(await agent37.run(KEY, "inst-1", "true", 30)).toBe("");
    expect(names).toHaveLength(2);
    expect(names[0]).toBe(names[1]);
  });
});

describe("agent37 list", () => {
  it("running and waking are running; sleeping and stopping are paused; a deleted instance is left out; string metadata is kept", async () => {
    instances("GET", "/v1/instances").reply(200, {
      data: [
        { id: "a", status: "running", metadata: { agentbase_machine: "m1", n: 3 } },
        { id: "b", status: "sleeping" },
        { id: "c", status: "waking" },
        { id: "d", status: "stopping" },
        { id: "e", status: "deleted" },
      ],
    });
    expect(await agent37.list(KEY)).toEqual([
      { id: "a", state: "running", metadata: { agentbase_machine: "m1" } },
      { id: "b", state: "paused", metadata: {} },
      { id: "c", state: "running", metadata: {} },
      { id: "d", state: "paused", metadata: {} },
    ]);
  });

  it("a status Agent37 does not name fails the whole listing, so no machine is marked destroyed by mistake", async () => {
    instances("GET", "/v1/instances").reply(200, { data: [{ id: "a", status: "hibernating" }] });
    await expect(agent37.list(KEY)).rejects.toThrow();
  });
});

describe("agent37 lifecycle", () => {
  it("pause sleeps; resume starts a sleeping instance and waits for it to run; resume of a running one does nothing", async () => {
    instances("POST", "/v1/instances/a/sleep").reply(200, "");
    await agent37.pause(KEY, "a");

    instances("GET", "/v1/instances/a").reply(200, { id: "a", status: "sleeping" });
    instances("POST", "/v1/instances/a/start").reply(202, "");
    instances("GET", "/v1/instances/a").reply(200, { id: "a", status: "running" });
    await agent37.resume(KEY, "a", 30);

    instances("GET", "/v1/instances/a").reply(200, { id: "a", status: "running" });
    await agent37.resume(KEY, "a", 30);
  });

  it("resume of a deleted instance is gone, which the Worker reports as a 409", async () => {
    instances("GET", "/v1/instances/a").reply(200, { id: "a", status: "deleted" });
    const err = await agent37.resume(KEY, "a", 30).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Agent37Error);
    expect(agent37.isGone(err)).toBe(true);
  });

  it("destroy of an instance that is already gone counts as destroyed; another failure is thrown", async () => {
    instances("DELETE", "/v1/instances/x").reply(404, { error: "not_found" });
    await agent37.destroy(KEY, "x");
    instances("DELETE", "/v1/instances/y").reply(500, "boom");
    await expect(agent37.destroy(KEY, "y")).rejects.toThrow("Agent37 500");
  });

  it("the timeout has no upper limit", () => {
    expect(agent37.timeout).toEqual({ min: 1, max: null });
  });
});

describe("agent37 publishPort", () => {
  it("publishes the port and returns its URL", async () => {
    instances("POST", "/v1/instances/a/public-ports").reply(201, { port: 3000, url: "https://p.example.app" });
    expect(await agent37.publishPort?.(KEY, "a", 3000, 30)).toBe("https://p.example.app");
  });

  it("a port published before returns the URL the instance already has", async () => {
    instances("POST", "/v1/instances/a/public-ports").reply(409, { error: { code: "public_port_exists", message: "exists" } });
    instances("GET", "/v1/instances/a").reply(200, { id: "a", status: "running", public_ports: [{ port: 3000, url: "https://q.example.app" }] });
    expect(await agent37.publishPort?.(KEY, "a", 3000, 30)).toBe("https://q.example.app");
  });
});
