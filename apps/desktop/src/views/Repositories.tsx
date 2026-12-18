// Repositories: every git forge the server registers (GitHub, GitLab, Bitbucket, ...). Connect opens the connector's form; the token is sent once and the API seals it.
// A forge with a sign-in (GitHub through a GitHub App) offers it first: the person types a code at GitHub and approves the App, and the
// server keeps a token that lasts eight hours and renews it (src/connectors/github/sign-in.ts). No key is pasted, and none is in this app.

import { useEffect, useRef, useState, type FormEvent } from "react";
import { z } from "zod";
import { api } from "../api/index.ts";
import { seg } from "../api/client.ts";
import { useLoad } from "../hooks.ts";
import { Connection, ConnectionSaved, Connections, Connectors, SignInPoll, SignInStarted, type Connector } from "../schemas.ts";
import { Button, Dialog, Logo, Notice, Status } from "../components/ui.tsx";
import { openExternal } from "../tauri.ts";
import { signInPageOk } from "../signIn.ts";

export function RepositoriesView() {
  const connectors = useLoad(() => api.call("GET", "/connectors", Connectors), []);
  const connections = useLoad(() => api.call("GET", "/connections", Connections), []);
  const [form, setForm] = useState<string | null>(null);
  const [error, setError] = useState<string | undefined>();
  const repos = (connectors.data ?? []).filter((c) => c.git);

  async function disconnect(connection: Connection) {
    setError(undefined);
    try {
      await api.call("DELETE", `/connections/${seg(connection.id)}`, z.null());
      connections.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <>
      {connectors.error && <Notice tone="error">{connectors.error}</Notice>}
      {connections.error && <Notice tone="error">{connections.error}</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
      <ul className="list">
        {repos.map((c) => {
          const mine = connections.data?.find((x) => x.connector === c.name);
          return (
            <li key={c.name} className="item static">
              <Logo name={c.name} />
              <span className="name" title={mine?.broken ?? mine?.signed_in_as ?? (mine?.account || undefined)}>
                {c.name}
                {(mine?.signed_in_as ?? mine?.account) && <span className="muted"> · {mine?.signed_in_as ?? mine?.account}</span>}
                {mine?.broken && <span className="muted"> · {mine.broken}</span>}
              </span>
              {mine ? (
                <>
                  <Status tone={mine.broken ? "bad" : "ok"} />
                  {mine.broken && <Button onClick={() => setForm(c.name)}>Connect again</Button>}
                  <Button onClick={() => disconnect(mine)}>Disconnect</Button>
                </>
              ) : (
                <Button onClick={() => setForm(form === c.name ? null : c.name)}>Connect</Button>
              )}
            </li>
          );
        })}
      </ul>
      {repos.map((c) =>
        form === c.name ? (
          <Dialog key={c.name} title={`Connect ${c.name}`} onClose={() => setForm(null)}>
            <ConnectChoice connector={c} onSaved={() => { setForm(null); connections.reload(); }} />
          </Dialog>
        ) : null,
      )}
    </>
  );
}

/** A forge with a sign-in offers it first, and a pasted token as the other way; any other forge takes a token. */
function ConnectChoice({ connector, onSaved }: { connector: Connector; onSaved: () => void }) {
  const [token, setToken] = useState(false);
  if (!connector.sign_in || token) return <ConnectForm connector={connector} onSaved={onSaved} />;
  return <SignInForm connector={connector} onSaved={onSaved} onToken={() => setToken(true)} />;
}

/**
 * GitHub's device flow: Start asks the server for a code, the person opens GitHub, types it and approves the App, and this form asks the
 * server at the interval GitHub set until they did. Closing the window stops the asking.
 */
function SignInForm({ connector, onSaved, onToken }: { connector: Connector; onSaved: () => void; onToken: () => void }) {
  const [error, setError] = useState<string | undefined>();
  const [started, setStarted] = useState<(SignInStarted & { base?: string }) | null>(null);
  const [copied, setCopied] = useState(false);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const needsClientId = connector.sign_in?.app_client_id === null;
  const baseField = (connector.fields ?? []).find((f) => f.name === "base_url");

  async function start(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(undefined);
    const data = new FormData(e.currentTarget);
    const clientId = String(data.get("client_id") ?? "").trim();
    const base = String(data.get("base_url") ?? "").trim();
    try {
      const body = { ...(clientId ? { client_id: clientId } : {}), ...(base ? { base_url: base } : {}) };
      const made = await api.call("POST", `/connections/${seg(connector.name)}/sign-in`, SignInStarted, body);
      if (!signInPageOk(made.verification_uri, base || undefined)) throw new Error(`the sign-in page ${made.verification_uri} is not on the GitHub you named`);
      setStarted({ ...made, base: base || undefined });
      void poll(made.flow, made.interval);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function poll(flow: string, interval: number) {
    await new Promise((resolve) => setTimeout(resolve, interval * 1000));
    if (!alive.current) return;
    try {
      const answer = await api.call("POST", `/connections/sign-ins/${seg(flow)}`, SignInPoll);
      if (!alive.current) return;
      if (answer.state === "connected") return onSaved();
      if (answer.state === "pending") return void poll(flow, answer.interval);
      setStarted(null);
      setError(answer.state === "denied" ? "The sign-in was declined at GitHub." : "The code expired before it was approved. Start again.");
    } catch (err) {
      if (!alive.current) return;
      setStarted(null);
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function copy(code: string) {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  if (started) {
    return (
      <div className="form sign-in">
        <p>Open GitHub, type this code, and approve the App. This window finishes by itself.</p>
        <code className="sign-in-code">{started.user_code}</code>
        <div className="actions wrap">
          <Button onClick={() => copy(started.user_code)}>{copied ? "Copied" : "Copy code"}</Button>
          <Button variant="solid" onClick={() => openExternal(started.verification_uri).catch((err) => setError(String(err)))}>Open GitHub</Button>
        </div>
        <p className="muted">Waiting for GitHub…</p>
        {error && <Notice tone="error">{error}</Notice>}
      </div>
    );
  }
  return (
    <form onSubmit={start} className="form" autoComplete="off">
      <p className="muted">Sign in with your GitHub App. Sessions get a token that lasts eight hours and renews itself, and only for the repositories the App is installed on.</p>
      {needsClientId && <input name="client_id" required placeholder="GitHub App Client ID" className="input" autoComplete="off" />}
      {baseField && <input name="base_url" placeholder={baseField.label} className="input" autoComplete="off" />}
      <div className="actions wrap">
        <Button type="submit" variant="solid">Sign in with GitHub</Button>
        <Button onClick={onToken}>Use a token instead</Button>
      </div>
      {error && <Notice tone="error">{error}</Notice>}
    </form>
  );
}

/** Fields the connect form shows: for a secret connector, any optional extras plus the token; for upstream, the connector's own fields. */
function formFields(connector: Connector): { name: string; label: string; secret: boolean; required: boolean }[] {
  const listed = connector.fields ?? [];
  if (connector.connect === "secret") {
    return [
      ...listed.map((f) => ({ ...f, required: f.secret })),
      { name: "key", label: "Access token", secret: true, required: true },
    ];
  }
  if (listed.length === 0) return [{ name: "key", label: "Access token", secret: true, required: true }];
  return listed.map((f) => ({ ...f, required: true }));
}

function ConnectForm({ connector, onSaved }: { connector: Connector; onSaved: () => void }) {
  const [error, setError] = useState<string | undefined>();
  const fields = formFields(connector);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    // Empty optional fields are dropped so the API can apply its defaults (GitLab's base URL, for example).
    const body = Object.fromEntries(
      fields.map((f) => [f.name, String(data.get(f.name) ?? "").trim()]).filter(([, value]) => value !== ""),
    );
    form.reset();
    try {
      await api.call("POST", "/connections", ConnectionSaved, { connector: connector.name, ...body });
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }
  return (
    <form onSubmit={submit} className="form" autoComplete="off">
      {fields.map((f) => (
        <input
          key={f.name}
          name={f.name}
          required={f.required}
          type={f.secret ? "password" : "text"}
          placeholder={f.label}
          autoComplete={f.secret ? "new-password" : "off"}
          className="input"
        />
      ))}
      <div className="actions"><Button type="submit" variant="solid">Connect</Button></div>
      {error && <Notice tone="error">{error}</Notice>}
    </form>
  );
}
