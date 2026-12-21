// GitHub App sign-in: the device flow, the saved connection, and the renewal of its user token (src/connectors/github/sign-in.ts).

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { open, seal } from "../../credentials/vault.ts";
import {
  ConflictError, createMachine, listToolConnections, NotFoundError, saveToolConnection, setMachineRunning, usableToolConnections,
} from "../../storage/store.ts";
import { tempDb } from "../../test-db.ts";
import { cacheRefreshScript } from "../git/sandbox.ts";
import { githubGitProvider } from "../git/github.ts";
import { DeviceSignIns, onGitHubRenewal, renewGitHubSignIns, SignInRefusedError } from "./sign-in.ts";
import { githubKeeper } from "./keep.ts";

const KEY = randomBytes(32);
const HOUR = 3_600_000;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fake GitHub: each call is recorded with its form, and answered by `answer`. */
function fakeGitHub(answer: (url: string, form: URLSearchParams, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; form: URLSearchParams; init: RequestInit }[] = [];
  const fetch = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const form = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
    calls.push({ url: String(input), form, init: init ?? {} });
    return answer(String(input), form, init ?? {});
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const clock = (start = Date.parse("2026-12-18T12:00:00Z")) => {
  let now = start;
  return { now: () => now, advance: (ms: number) => { now += ms; } };
};

const DEVICE = { device_code: "dc-secret", user_code: "WDJB-MJHT", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 };
const GRANT = { access_token: "ghu_first", expires_in: 28800, refresh_token: "ghr_first", refresh_token_expires_in: 15897600, token_type: "bearer", scope: "" };

/** GitHub as the device flow sees it: the code, then the answers in `polls` in order, then the user. */
function deviceGitHub(polls: unknown[]) {
  return fakeGitHub((url) => {
    if (url === "https://github.com/login/device/code") return json(DEVICE);
    if (url === "https://github.com/login/oauth/access_token") return json(polls.shift());
    if (url === "https://api.github.com/user") return json({ login: "octocat", id: 1 });
    return json({ message: "Not Found" }, 404);
  });
}

test("a sign-in starts with the App's Client ID alone, and the device code stays on the server", async () => {
  const gh = deviceGitHub([]);
  const signIns = new DeviceSignIns({ fetch: gh.fetch });
  const started = await signIns.start("u1", { client_id: "Iv23liAbc" });
  assert.equal(gh.calls[0]!.url, "https://github.com/login/device/code");
  assert.deepEqual([...gh.calls[0]!.form], [["client_id", "Iv23liAbc"]], "no client secret, no private key");
  assert.equal((gh.calls[0]!.init.headers as Record<string, string>).accept, "application/json");
  assert.equal(started.user_code, "WDJB-MJHT");
  assert.equal(started.verification_uri, "https://github.com/login/device");
  assert.ok(!JSON.stringify(started).includes("dc-secret"));
});

test("a start without a Client ID uses the agentbase App's, and GitHub's refusals say what to fix", async () => {
  const none = fakeGitHub(() => json({}));
  await assert.rejects(new DeviceSignIns({ fetch: none.fetch }).start("u1", {}), SignInRefusedError);
  assert.match(String(none.calls[0]!.init.body), /client_id=Iv23liv6sHimEfVTA4Db/);
  const disabled = fakeGitHub(() => json({ error: "device_flow_disabled" }, 400));
  await assert.rejects(new DeviceSignIns({ fetch: disabled.fetch }).start("u1", { client_id: "Iv1.x" }), (err: Error) =>
    err instanceof SignInRefusedError && /Enable Device Flow/.test(err.message));
  const unknown = fakeGitHub(() => json({ error: "Not Found" }, 404));
  await assert.rejects(new DeviceSignIns({ fetch: unknown.fetch }).start("u1", { client_id: "Iv1.nope" }), /no App with Client ID Iv1\.nope/);
});

test("a GitHub Enterprise Server sign-in goes to that server, and its account is the host", async (t) => {
  const db = tempDb();
  t.after(db.close);
  const gh = fakeGitHub((url) => {
    if (url === "https://ghe.example.com/login/device/code") return json(DEVICE);
    if (url === "https://ghe.example.com/login/oauth/access_token") return json(GRANT);
    if (url === "https://ghe.example.com/api/v3/user") return json({ login: "mona" });
    return json({}, 404);
  });
  const signIns = new DeviceSignIns({ fetch: gh.fetch });
  const { flow } = await signIns.start(db.user, { client_id: "Iv1.x", base_url: "https://ghe.example.com/" });
  const answer = await signIns.poll(db, KEY, db.user, flow);
  assert.equal(answer.state, "connected");
  const [row] = usableToolConnections(db, db.user, "github");
  assert.equal(row!.account, "ghe.example.com");
  assert.deepEqual(row!.details, { provider: "github", base_url: "https://ghe.example.com", app: { client_id: "Iv1.x", login: "mona" } });
});

test("polling waits the interval GitHub set, slows down when told, and saves the sign-in once approved", async (t) => {
  const db = tempDb();
  t.after(db.close);
  saveToolConnection(db, db.user, { connector: "github", account: "", sealed: seal(KEY, "ghp_pasted") });
  const time = clock();
  const gh = deviceGitHub([{ error: "authorization_pending" }, { error: "slow_down", interval: 10 }, GRANT]);
  const signIns = new DeviceSignIns({ fetch: gh.fetch, now: time.now });
  const { flow } = await signIns.start(db.user, { client_id: "Iv1.x" });

  assert.deepEqual(await signIns.poll(db, KEY, db.user, flow), { state: "pending", interval: 5 });
  assert.deepEqual(await signIns.poll(db, KEY, db.user, flow), { state: "pending", interval: 5 }, "too soon: GitHub is not asked");
  assert.equal(gh.calls.filter((c) => c.url.endsWith("/access_token")).length, 1);
  const poll = gh.calls[1]!.form;
  assert.equal(poll.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");
  assert.equal(poll.get("device_code"), "dc-secret");

  time.advance(5_000);
  assert.deepEqual(await signIns.poll(db, KEY, db.user, flow), { state: "pending", interval: 10 }, "slow_down sets the new interval");
  time.advance(5_000);
  assert.equal((await signIns.poll(db, KEY, db.user, flow)).state, "pending", "the new interval is kept");
  time.advance(5_000);
  const done = await signIns.poll(db, KEY, db.user, flow);
  assert.equal(done.state, "connected");
  assert.equal(done.state === "connected" && done.login, "octocat");

  const rows = usableToolConnections(db, db.user, "github");
  assert.equal(rows.length, 1, "the sign-in replaces the pasted token");
  assert.equal(open(KEY, Buffer.from(rows[0]!.sealed!)), "ghu_first");
  const [view] = listToolConnections(db, db.user);
  assert.equal(view!.expires_at, new Date(time.now() + 28800_000).toISOString());
  assert.ok(!JSON.stringify(rows).includes("ghr_first"), "the refresh token is sealed");
  await assert.rejects(signIns.poll(db, KEY, db.user, flow), NotFoundError, "a finished sign-in is gone");
});

test("a sign-in the person denies, or lets expire, ends; another user's flow is not theirs", async (t) => {
  const db = tempDb();
  t.after(db.close);
  const time = clock();
  const gh = deviceGitHub([{ error: "access_denied" }]);
  const signIns = new DeviceSignIns({ fetch: gh.fetch, now: time.now });
  const denied = await signIns.start(db.user, { client_id: "Iv1.x" });
  await assert.rejects(signIns.poll(db, KEY, "someone-else", denied.flow), NotFoundError);
  assert.deepEqual(await signIns.poll(db, KEY, db.user, denied.flow), { state: "denied" });
  const late = await signIns.start(db.user, { client_id: "Iv1.x" });
  time.advance(900_000);
  await assert.rejects(signIns.poll(db, KEY, db.user, late.flow), NotFoundError, "an expired flow is dropped");
  assert.equal(usableToolConnections(db, db.user, "github").length, 0);
});

/** A saved sign-in whose token ends in `endsIn` ms. */
function signedIn(db: ReturnType<typeof tempDb>, now: number, endsIn: number, refresh = "ghr_first") {
  return saveToolConnection(db, db.user, {
    connector: "github", account: "", sealed: seal(KEY, "ghu_first"),
    details: { provider: "github", base_url: "https://github.com", app: { client_id: "Iv1.x", login: "octocat" } },
    expires_at: new Date(now + endsIn).toISOString(), renewal: seal(KEY, refresh),
  });
}

test("a token near its end is renewed with the refresh token, both are replaced, and the renewal is announced", async (t) => {
  const db = tempDb();
  t.after(db.close);
  const time = clock();
  const id = signedIn(db, time.now(), 30 * 60_000);
  const gh = fakeGitHub(() => json({ ...GRANT, access_token: "ghu_second", refresh_token: "ghr_second" }));
  const announced: string[] = [];
  const stop = onGitHubRenewal((_user, connection) => announced.push(connection));
  t.after(stop);
  assert.deepEqual(await renewGitHubSignIns(db, KEY, db.user, { fetch: gh.fetch, now: time.now }), []);
  assert.deepEqual(Object.fromEntries(gh.calls[0]!.form), { client_id: "Iv1.x", grant_type: "refresh_token", refresh_token: "ghr_first" });
  const [row] = usableToolConnections(db, db.user, "github");
  assert.equal(open(KEY, Buffer.from(row!.sealed!)), "ghu_second");
  assert.deepEqual(announced, [id]);

  // Renewed: the next call finds nothing near its end, and GitHub is not asked again.
  await renewGitHubSignIns(db, KEY, db.user, { fetch: gh.fetch, now: time.now });
  assert.equal(gh.calls.length, 1);
  // Seven and a half hours later it is near its end again, and the new refresh token is the one sent.
  time.advance(7.5 * HOUR);
  await renewGitHubSignIns(db, KEY, db.user, { fetch: gh.fetch, now: time.now });
  assert.equal(gh.calls[1]!.form.get("refresh_token"), "ghr_second");
});

test("a token with time left, or a pasted token, is not renewed", async (t) => {
  const db = tempDb();
  t.after(db.close);
  const time = clock();
  signedIn(db, time.now(), 3 * HOUR);
  saveToolConnection(db, db.user, { connector: "github", account: "ghe.example.com", sealed: seal(KEY, "ghp_pasted") });
  const gh = fakeGitHub(() => json(GRANT));
  await renewGitHubSignIns(db, KEY, db.user, { fetch: gh.fetch, now: time.now });
  assert.equal(gh.calls.length, 0);
});

test("a refresh token GitHub refuses breaks the connection; a failed call leaves it to be tried again", async (t) => {
  const db = tempDb();
  t.after(db.close);
  const time = clock();
  signedIn(db, time.now(), 10 * 60_000);
  const down = fakeGitHub(() => { throw new TypeError("fetch failed"); });
  const notices = await renewGitHubSignIns(db, KEY, db.user, { fetch: down.fetch, now: time.now });
  assert.match(notices[0]!, /not renewed \(fetch failed\); it is tried again/);
  assert.equal(usableToolConnections(db, db.user, "github").length, 1, "still usable while its token lasts");

  const refused = fakeGitHub(() => json({ error: "bad_refresh_token", error_description: "The refresh token passed is incorrect or expired." }));
  assert.match((await renewGitHubSignIns(db, KEY, db.user, { fetch: refused.fetch, now: time.now }))[0]!, /sign in to GitHub again/);
  assert.equal(usableToolConnections(db, db.user, "github").length, 0);
  assert.match(listToolConnections(db, db.user)[0]!.broken!, /sign in to GitHub again/);
});

test("two renewals at once make one call, and a sign-in made again meanwhile is not overwritten", async (t) => {
  const db = tempDb();
  t.after(db.close);
  const time = clock();
  signedIn(db, time.now(), 10 * 60_000);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const gh = fakeGitHub(async () => {
    await held;
    return json({ ...GRANT, access_token: "ghu_renewed" });
  });
  const both = Promise.all([
    renewGitHubSignIns(db, KEY, db.user, { fetch: gh.fetch, now: time.now }),
    renewGitHubSignIns(db, KEY, db.user, { fetch: gh.fetch, now: time.now }),
  ]);
  // While GitHub answers, the person signs in again: their new token wins.
  await new Promise((resolve) => setImmediate(resolve));
  saveToolConnection(db, db.user, { connector: "github", account: "", sealed: seal(KEY, "ghp_new_paste") });
  release();
  await both;
  assert.equal(gh.calls.length, 1);
  assert.equal(open(KEY, Buffer.from(usableToolConnections(db, db.user, "github")[0]!.sealed!)), "ghp_new_paste");
});

test("the refresh script rewrites only a token cache a launch placed, owner-only, and never in the clear", () => {
  const script = cacheRefreshScript([{ provider: githubGitProvider, token: "ghu_second" }]);
  assert.match(script, /^if \[ -f '\/tmp\/agentbase\/cache\/git\/github\.json' \]; then \(umask 077 && /);
  assert.match(script, /mv -f '\/tmp\/agentbase\/cache\/git\/github\.json\.next' '\/tmp\/agentbase\/cache\/git\/github\.json'; fi/);
  assert.ok(!script.includes("ghu_second"));
});

test("the keeper gives a renewed token to each running sandbox, and skips the paused ones", async (t) => {
  const db = tempDb();
  t.after(db.close);
  signedIn(db, Date.now(), 10 * 60_000);
  const ran: { machine: string; command: string }[] = [];
  const record = { provider: "e2b", cpu: 2, memory_gib: 4, timeout_minutes: 10, image: null, connection: null } as const;
  createMachine(db, db.user, "one", record);
  createMachine(db, db.user, "two", record);
  setMachineRunning(db, db.user, "one", "sb1");
  const gh = fakeGitHub(() => json({ ...GRANT, access_token: "ghu_pushed" }));
  const keeper = githubKeeper({
    db, secret: KEY, sweepSeconds: 300, calls: { fetch: gh.fetch }, log: () => undefined,
    runner: (_user, machine) => async (command) => { ran.push({ machine: machine.name, command }); return ""; },
  });
  keeper.start();
  t.after(keeper.stop);
  await keeper.run();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(gh.calls.length, 1);
  assert.deepEqual(ran.map((r) => r.machine), ["one"]);
  assert.ok(ran[0]!.command.includes(Buffer.from(JSON.stringify(githubGitProvider.cacheEntry("ghu_pushed"))).toString("base64")));
});
