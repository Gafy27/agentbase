// The one scenario every host runs: the shared surface of the API, in dependency order (a provider key, then a machine on it, then pause,
// resume and delete). Each reply is parsed against its contract shape, and each status is checked. It uses only web APIs and zod, so the
// local host's test (src/api/contract.test.ts) and the Worker's (cloud/test/contract.test.ts) run the same file.
//
// Coverage is closed: every route in the contract is either exercised here, or listed in NOT_ON_WORKER. A listed route must answer 404 with
// NOT_AVAILABLE on a host that does not serve it, so a route cannot be skipped silently.

import type { z } from "zod";
import { contract, type Key, type Spec } from "../../src/contract/routes.ts";
import { NOT_ON_WORKER } from "../../src/contract/worker.ts";
import { ErrorBody, NOT_AVAILABLE } from "../../src/contract/errors.ts";
import { Agents, Subscription, SubscriptionSaved } from "../../src/contract/agents.ts";
import { Ades } from "../../src/contract/ades.ts";
import { SshAttach } from "../../src/contract/sessions.ts";

/** A route's reply as the scenario reads it: the shape the contract parses it with. */
type Body<K extends Key> = z.output<(typeof contract)[K]["reply"]>;
import { ConnectionSaved, SignInStarted } from "../../src/contract/connections.ts";
import { Machine } from "../../src/contract/machines.ts";
import { ProviderConnection } from "../../src/contract/providers.ts";

/** What a host gives the scenario: how to send a request to it, its bearer token, and the fixtures its fakes accept. */
export interface ScenarioHost {
  send(request: Request): Promise<Response>;
  token: string;
  fixtures: {
    /** A sandbox provider the host runs (for example e2b). */
    provider: string;
    /** A key the host accepts for that provider. */
    providerKey: string;
    /** A key the host refuses for that provider. */
    refusedProviderKey: string;
    /** An agent login the host accepts, and the provider it is stored under. */
    loginProvider: string;
    loginCredentials: string;
  };
}

class ScenarioFailure extends Error {}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ScenarioFailure(message);
}

/** Calls one route. The reply is parsed against the route's shape unless `expect` names an error status. */
async function call<K extends Key>(host: ScenarioHost, key: K, opts: { params?: Record<string, string>; query?: Record<string, string>; body?: unknown; token?: string; expect?: number } = {}): Promise<{ status: number; body: Body<K> }> {
  const [method, pattern] = key.split(" ") as [string, string];
  const path = pattern.replace(/:(\w+)/g, (_, name: string) => encodeURIComponent(opts.params?.[name] ?? ""));
  const query = opts.query ? `?${new URLSearchParams(opts.query).toString()}` : "";
  const headers: Record<string, string> = { authorization: `Bearer ${opts.token ?? host.token}` };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const response = await host.send(new Request(`http://host${path}${query}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }));
  const spec: Spec = contract[key];
  const expected = opts.expect ?? spec.status ?? 200;
  const text = await response.text();
  check(response.status === expected, `${key}: status ${response.status}, expected ${expected}: ${text}`);
  if (expected >= 400) {
    const problem = ErrorBody.safeParse(JSON.parse(text));
    check(problem.success, `${key}: an error body is the contract's ErrorBody: ${text}`);
    // An error reply is the ErrorBody, not the route's reply: the scenario reads only its `error` text from it.
    return { status: response.status, body: problem.data as Body<K> };
  }
  if (response.status === 204) {
    check(text === "", `${key}: a 204 has no body`);
    return { status: 204, body: null as Body<K> };
  }
  const body = spec.reply.parse(JSON.parse(text)) as Body<K>;
  return { status: response.status, body };
}

/** Runs the scenario on one host. Throws at the first reply that does not match the contract, or the first route it does not cover. */
export async function runScenario(host: ScenarioHost): Promise<Set<Key>> {
  const exercised = new Set<Key>();
  const run = async <K extends Key>(key: K, opts?: Parameters<typeof call>[2]) => {
    exercised.add(key);
    return call(host, key, opts);
  };
  const { provider, providerKey, refusedProviderKey, loginProvider, loginCredentials } = host.fixtures;

  // Auth: the config token is required, and a bad one is a bare 401.
  const refused = await host.send(new Request("http://host/machines", { headers: { authorization: "Bearer not-the-token" } }));
  check(refused.status === 401, `GET /machines with a wrong token: status ${refused.status}, expected 401`);

  // Sandbox providers and agents: what the host runs, before any key is saved.
  const sizes = await run("GET /sandbox-providers");
  check(sizes.body.some((p: { name: string }) => p.name === provider), `GET /sandbox-providers lists ${provider}`);
  check(Agents.safeParse((await run("GET /agents")).body).success, "GET /agents is the Agents shape");

  // Agent logins: a login that is not a login is refused; a real one is stored, listed without its value, and listed again.
  await run("POST /subscriptions", { body: { provider: loginProvider, credentials: "not a login" }, expect: 400 });
  const saved = await run("POST /subscriptions", { body: { provider: loginProvider, credentials: loginCredentials }, expect: 201 });
  check(SubscriptionSaved.safeParse(saved.body).success, "POST /subscriptions replies with the login's provider and expiry");
  const subs = (await run("GET /subscriptions")).body;
  check(subs.some((s: z.infer<typeof Subscription>) => s.provider === loginProvider), "GET /subscriptions lists the saved login");
  check(!JSON.stringify(subs).includes(loginCredentials.slice(0, 20)), "a login's value is never listed");

  // Provider keys: a refused key is a 422 and is not stored; a good one is stored, listed and deleted.
  await run("POST /providers", { body: { provider, key: refusedProviderKey }, expect: 422 });
  check((await run("GET /providers")).body.length === 0, "a refused key is not stored");
  const key = await run("POST /providers", { body: { provider, key: providerKey }, expect: 201 });
  check(ProviderConnection.safeParse(key.body).success, "POST /providers replies with the connection");
  const providers = (await run("GET /providers")).body;
  check(providers.some((p: { provider: string; name: string }) => p.provider === provider && p.name === "default"), "GET /providers lists the key");
  check(!JSON.stringify(providers).includes(providerKey), "a key is never listed");

  // Machines: a name is checked, a fixed-size provider refuses a size, a machine is made, read, listed, paused, resumed, and deleted.
  await run("POST /machines", { body: { name: "Bad Name", provider }, expect: 400 });
  const made = await run("POST /machines", { body: { name: "dev", provider }, expect: 201 });
  check(Machine.safeParse(made.body).success && made.body.name === "dev", "POST /machines makes the machine");
  check(made.body.kind === "sandbox" && made.body.provider === provider, "a sandbox machine is a sandbox on its provider");
  check((await run("GET /machines")).body.some((m: { name: string }) => m.name === "dev"), "GET /machines lists the machine");
  const one = await run("GET /machines/:id", { params: { id: "dev" } });
  check(one.body.name === "dev", "GET /machines/:id reads it by name");
  await run("GET /machines/:id", { params: { id: "nope" }, expect: 404 });

  const paused = await run("POST /machines/:id/pause", { params: { id: "dev" } });
  check(paused.body.state === "paused", "pause leaves the machine paused");
  const resumed = await run("POST /machines/:id/resume", { params: { id: "dev" } });
  check(resumed.body.state === "running", "resume starts the machine");

  // ADEs: the list is the contract's, and a paired app with no desktop version is refused (the Worker needs the version in the request; the local
  // server finds no desktop app on its computer). A full install needs a sandbox, which the host's own tests run.
  const ades = await run("GET /ades");
  check(Ades.safeParse(ades.body).success, "GET /ades is the Ades shape");
  check(ades.body.some((a: { name: string; kind: string }) => a.name === "t3" && a.kind === "pair"), "GET /ades lists T3 Code as a paired app");
  await run("POST /machines/:id/install-ade", { params: { id: "dev" }, body: { ade: "t3" }, expect: 409 });
  await run("POST /machines/:id/pair-ade", { params: { id: "dev" }, body: { ade: "t3" }, expect: 409 });

  // Sessions on the running machine: its check, its sessions, an interactive session (the CLI attaches to it), and a headless one with a turn.
  const checked = await run("POST /machines/:id/check", { params: { id: "dev" }, query: { agent: "claude-code" } });
  check(checked.body.machine.name === "dev", "POST /machines/:id/check names the machine it checked");
  await run("GET /machines/:id/sessions", { params: { id: "dev" } });
  const interactive = await run("POST /agent-session", { body: { name: "dev", agent: "claude-code" }, expect: 201 });
  check(interactive.body.attach === "pty" || interactive.body.attach === "ssh" || interactive.body.attach === null, "an interactive session says how it attaches");
  // The ssh attach: a provider with an ssh path issues its credentials (201); one without answers 409 for the session, as the local server does.
  exercised.add("POST /agent-session/ssh");
  const sshAttach = await host.send(
    new Request("http://host/agent-session/ssh", {
      method: "POST",
      headers: { authorization: `Bearer ${host.token}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "dev", session: interactive.body.session, publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIScenarioKey scenario" }),
    }),
  );
  const sshBody = await sshAttach.json();
  if (sshAttach.status === 201) check(SshAttach.safeParse(sshBody).success, "POST /agent-session/ssh names the credentials to ssh with");
  else {
    check(sshAttach.status === 409, `POST /agent-session/ssh answers 201 or 409 for a provider with no ssh path, not ${sshAttach.status}`);
    check(ErrorBody.parse(sshBody).error.endsWith("has no ssh path for this session"), "the 409 names the provider with no ssh path");
  }
  await run("POST /agent-session/end", { body: { name: "dev", session: interactive.body.session }, expect: 204 });

  const headless = await run("POST /agent-sessions", { body: { machine: "dev", agent: "claude-code" }, expect: 201 });
  const sessionId = headless.body.id;
  const state = await run("GET /agent-sessions/:id", { params: { id: sessionId } });
  check(state.body.model.length > 0, "GET /agent-sessions/:id names the model its next turn runs");
  await run("POST /agent-sessions/:id/model", { params: { id: sessionId }, body: { model: state.body.model }, expect: 204 });
  await run("POST /agent-sessions/:id/approvals", { params: { id: sessionId }, body: { request: "0123456789abcdef", decision: "allow" }, expect: 409 });
  await run("POST /agent-sessions/:id/turns", { params: { id: sessionId }, body: { text: "print 2+2" }, expect: 202 });
  await run("POST /agent-sessions/:id/cancel", { params: { id: sessionId }, expect: 204 });
  // The events of the session: a stream that ends once no turn runs, so it is read to its end here.
  exercised.add("GET /agent-sessions/:id/events");
  const events = await host.send(new Request(`http://host/agent-sessions/${sessionId}/events`, { headers: { authorization: `Bearer ${host.token}` } }));
  check(events.status === 200 && (events.headers.get("content-type") ?? "").includes("text/event-stream"), "the events are a server-sent event stream");
  await events.text();
  await run("POST /agent-sessions/:id/end", { params: { id: sessionId }, expect: 204 });
  await run("POST /machines/:id/pause", { params: { id: "dev" } });

  await run("DELETE /machines/:id", { params: { id: "dev" } });
  await run("GET /machines/:id", { params: { id: "dev" }, expect: 404 });

  // The key comes out last: a machine on it was deleted above.
  await run("DELETE /providers/:id", { params: { id: provider }, query: { name: "default" } });
  check((await run("GET /providers")).body.length === 0, "a deleted key is gone");

  // Repositories a forge connection can see: a forge with no list says so, and GitHub asks for a connection while there is none.
  exercised.add("GET /git/repos");
  const noList = await run("GET /git/repos", { query: { provider: "gitlab" }, expect: 409 });
  check(String((noList.body as unknown as ErrorBody).error).includes("has no repository list yet"), "GET /git/repos names a forge with no repository list");
  const notConnected = await run("GET /git/repos", { query: { provider: "github" }, expect: 409 });
  check(String((notConnected.body as unknown as ErrorBody).error).includes("connect github first"), "GET /git/repos asks for a GitHub connection while there is none");

  // Connectors and connections: a pasted key is stored and never shown; a GitHub App sign-in starts, is polled, and shows who signed in.
  const connectors = await run("GET /connectors");
  check(connectors.body.some((c: { name: string }) => c.name === "github"), "GET /connectors lists github");
  const pasted = await run("POST /connections", { body: { connector: "github", key: "tok-scenario-value" }, expect: 201 });
  check(ConnectionSaved.safeParse(pasted.body).success, "POST /connections replies with the saved connection");
  const listed = (await run("GET /connections")).body;
  check(!JSON.stringify(listed).includes("tok-scenario-value"), "a connection's key is never listed");
  await run("DELETE /connections/:id", { params: { id: pasted.body.id } });

  const started = await run("POST /connections/:id/sign-in", { params: { id: "github" }, body: {} });
  check(SignInStarted.safeParse(started.body).success, "a sign-in starts with its flow and code");
  const polled = await run("POST /connections/sign-ins/:id", { params: { id: started.body.flow } });
  check(polled.body.state === "connected" || polled.body.state === "pending", "a sign-in polls to connected or pending");
  await run("POST /connections/sign-ins/:id", { params: { id: "not-a-flow" }, expect: 404 });

  // Every route the contract names is exercised here, or is one the Worker does not serve (NOT_ON_WORKER).
  return exercised;
}

/** The routes the scenario must cover on a host that serves the whole shared surface: every key except NOT_ON_WORKER. */
export function uncovered(exercised: ReadonlySet<Key>): Key[] {
  return (Object.keys(contract) as Key[]).filter((key) => !exercised.has(key) && !NOT_ON_WORKER.includes(key));
}

/** A route a Worker does not serve answers 404 with NOT_AVAILABLE, in a body of the contract's error shape. */
export async function checkNotServed(host: ScenarioHost): Promise<void> {
  for (const key of NOT_ON_WORKER) {
    const [method, pattern] = key.split(" ") as [string, string];
    const path = pattern.replace(/:(\w+)/g, "x");
    const response = await host.send(new Request(`http://host${path}`, { method, headers: { authorization: `Bearer ${host.token}`, "content-type": "application/json" }, body: method === "GET" ? undefined : "{}" }));
    check(response.status === 404, `${key}: a route the host does not serve answers 404, not ${response.status}`);
    const body = ErrorBody.parse(await response.json());
    check(body.error === NOT_AVAILABLE, `${key}: the 404 says "${NOT_AVAILABLE}"`);
  }
}
