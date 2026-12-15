// Sign in to the agents. A subscription login is made by the agentbase CLI (`agentbase login <agent>`), which reads the login on this
// computer and sends it to the API. The terminal shows what it prints. Codex can also take an API key, which is sent to the API once.

import { useState, type FormEvent } from "react";
import { api } from "../api/index.ts";
import { AGENTS, CLI_COMMAND, type AgentEntry } from "../constants.ts";
import { SubscriptionSaved } from "../schemas.ts";
import { Button, Notice, PageTitle, Row, Section, Status } from "../components/ui.tsx";
import { Terminal } from "../components/Terminal.tsx";

/** The state of each login, as this window saw it. The API has no route that lists logins, so this is not read back from the server. */
type LoginState = { tone: "ok" | "bad"; text: string };

export function AgentsView() {
  const [states, setStates] = useState<Record<string, LoginState>>({});
  const [signing, setSigning] = useState<AgentEntry | null>(null);
  const record = (agent: AgentEntry, state: LoginState) => setStates((s) => ({ ...s, [agent.name]: state }));

  return (
    <>
      <PageTitle title="Agents" />
      <p className="lede">Each agent signs in once here. Logins are kept sealed by the agentbase API, and sandboxes get them from there.</p>
      <Section title="Sign in">
        {AGENTS.map((a) => {
          const state = states[a.name];
          return (
            <Row key={a.name} label={a.label} hint={state ? state.text : "Not signed in from this window"}>
              <span className="row-actions">
                {state?.tone === "ok" ? <Status tone="ok" /> : null}
                <Button onClick={() => setSigning(a)} disabled={signing?.name === a.name}>{state?.tone === "ok" ? "Sign in again" : "Sign in"}</Button>
              </span>
            </Row>
          );
        })}
      </Section>
      {signing && (
        <Section title={`${signing.label} sign-in`}>
          <Terminal
            program={CLI_COMMAND}
            args={["login", signing.binary]}
            onExit={(code) => {
              record(signing, code === 0 ? { tone: "ok", text: "Signed in from this window" } : { tone: "bad", text: `Sign-in stopped (exit ${code ?? "unknown"})` });
              setSigning(null);
            }}
          />
        </Section>
      )}
      {AGENTS.filter((a) => a.apiKey).map((a) => (
        <ApiKeyLogin key={a.name} agent={a} onSaved={(text) => record(a, { tone: "ok", text })} />
      ))}
    </>
  );
}

/**
 * Codex's login file for an API key: the same JSON src/agents/codex/login.ts writes. The key goes into the request once and the form is
 * cleared before the request is awaited.
 */
function ApiKeyLogin({ agent, onSaved }: { agent: AgentEntry; onSaved: (text: string) => void }) {
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const key = String(new FormData(form).get("key")).trim();
    form.reset();
    setBusy(true);
    setError(undefined);
    try {
      const saved = await api.call("POST", "/subscriptions", SubscriptionSaved, { provider: agent.provider, credentials: JSON.stringify({ OPENAI_API_KEY: key }) });
      onSaved(`Saved; expected to last until ${new Date(saved.expires_at).toLocaleDateString()}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Section title={`${agent.label} API key`}>
      <form onSubmit={submit} className="form" autoComplete="off">
        <Row label="API key" hint="Used instead of a subscription">
          <input name="key" type="password" required autoComplete="new-password" className="input" />
        </Row>
        <div className="form-actions"><Button type="submit" variant="solid" disabled={busy}>{busy ? "Saving…" : "Save key"}</Button></div>
      </form>
      {error && <Notice tone="error">{error}</Notice>}
    </Section>
  );
}
