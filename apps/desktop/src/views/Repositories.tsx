// Repositories: every git forge the server registers (GitHub, GitLab, Bitbucket, ...). Connect opens the connector's form; the token is sent once and the API seals it.
// A forge with a sign-in (GitHub through a GitHub App) offers it first: the person types a code at GitHub and approves the App, and the
// server keeps a token that lasts eight hours and renews it (src/connectors/github/sign-in.ts). No key is pasted, and none is in this app.

import { useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "../api/index.ts";
import { useLoad } from "../hooks.ts";
import type { Connection, Connector, SignInStarted } from "../../../../src/contract/connections.ts";
import { Button, Dialog, Logo, Notice, Status } from "../components/ui.tsx";
import { openExternal } from "../tauri.ts";
import { signInPageOk } from "../signIn.ts";

export function RepositoriesView() {
  const connectors = useLoad(() => api.call("GET /connectors"), []);
  const connections = useLoad(() => api.call("GET /connections"), []);
  const [form, setForm] = useState<string | null>(null);
  const [error, setError] = useState<string | undefined>();
  const repos = (connectors.data ?? []).filter((c) => c.git);

  async function disconnect(connection: Connection) {
    setError(undefined);
    try {
      await api.call("DELETE /connections/:id", { params: { id: connection.id } });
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

/** A forge with a sign-in signs in with its GitHub App only; any other forge takes a token. */
function ConnectChoice({ connector, onSaved }: { connector: Connector; onSaved: () => void }) {
  if (!connector.sign_in) return <ConnectForm connector={connector} onSaved={onSaved} />;
  return <SignInForm connector={connector} onSaved={onSaved} />;
}

/**
 * GitHub's device flow: Start asks the server for a code, the person opens GitHub, types it and approves the App, and this form asks the
 * server at the interval GitHub set until they did. Closing the window stops the asking.
 */
function SignInForm({ connector, onSaved }: { connector: Connector; onSaved: () => void }) {
  const [error, setError] = useState<string | undefined>();
  const [started, setStarted] = useState<SignInStarted | null>(null);
  const [copied, setCopied] = useState(false);
  const [waiting, setWaiting] = useState(false);
  // The install page was opened and the server cannot tell whether the App is installed: the next press authorizes.
  const [installOpened, setInstallOpened] = useState(false);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const needsClientId = connector.sign_in?.app_client_id === null;
  const installUrl = connector.sign_in?.install_url ?? null;

  // The accounts the App is installed on, as the server reads them; undefined when the server cannot read them.
  async function installedOn(): Promise<string[] | undefined> {
    const list = await api.call("GET /connectors");
    return list.find((c) => c.name === connector.name)?.sign_in?.installed_on;
  }

  // Waits, polling the server, until the App shows as installed. False when it does not within about ten minutes or the window closed.
  async function waitForInstall(): Promise<boolean> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      if (!alive.current) return false;
      try {
        const accounts = await installedOn();
        if (accounts && accounts.length > 0) return true;
      } catch {
        // A failed poll waits for the next tick.
      }
    }
    return false;
  }

  // One button, install first then authorize. If the server can read the installs, an App with none waits for the install to appear.
  // If it cannot (a local install holds no App key), the first press opens the install page and the second starts the device sign-in.
  async function connect(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(undefined);
    const data = new FormData(e.currentTarget);
    const clientId = String(data.get("client_id") ?? "").trim();
    try {
      if (installUrl) {
        const accounts = await installedOn();
        if (accounts !== undefined && accounts.length === 0) {
          setWaiting(true);
          await openExternal(installUrl);
          const installed = await waitForInstall();
          setWaiting(false);
          if (!installed) throw new Error("The GitHub App was not installed. Press Connect again after installing it on GitHub.");
        } else if (accounts === undefined && !installOpened) {
          await openExternal(installUrl);
          setInstallOpened(true);
          return;
        }
      }
      await beginSignIn(clientId);
    } catch (err) {
      setWaiting(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function beginSignIn(clientId: string) {
    const body = clientId ? { client_id: clientId } : {};
    const made = await api.call("POST /connections/:id/sign-in", { params: { id: connector.name }, body });
    if (!signInPageOk(made.verification_uri)) throw new Error(`the sign-in page ${made.verification_uri} is not on github.com`);
    setStarted(made);
    void poll(made.flow, made.interval);
    // GitHub opens by itself: the code is the only thing this window shows.
    openExternal(made.verification_uri).catch((err) => setError(String(err)));
  }

  async function poll(flow: string, interval: number) {
    await new Promise((resolve) => setTimeout(resolve, interval * 1000));
    if (!alive.current) return;
    try {
      const answer = await api.call("POST /connections/sign-ins/:id", { params: { id: flow } });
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
        <p>GitHub opened in your browser. Type this code there and approve the App. This window finishes by itself.</p>
        <code className="sign-in-code">{started.user_code}</code>
        <div className="actions wrap">
          <Button onClick={() => copy(started.user_code)}>{copied ? "Copied" : "Copy code"}</Button>
        </div>
        <p className="muted">Waiting for GitHub…</p>
        {error && <Notice tone="error">{error}</Notice>}
      </div>
    );
  }
  return (
    <form onSubmit={connect} className="form" autoComplete="off">
      <p className="muted">Sessions get a token that lasts eight hours and renews itself, and only for the repositories the GitHub App is installed on.</p>
      {needsClientId && <input name="client_id" required placeholder="GitHub App Client ID" className="input" autoComplete="off" />}
      <div className="actions wrap">
        <Button type="submit" variant="solid" disabled={waiting}>
          {waiting ? "Waiting for the install…" : installOpened ? "Continue to sign in" : "Connect GitHub"}
        </Button>
        {waiting && <span className="muted">Approve the App on GitHub, picking your account and repositories. This window continues by itself.</span>}
        {installOpened && !waiting && <span className="muted">Install the App on GitHub (choose your account and repositories), then press Continue to sign in.</span>}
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
      await api.call("POST /connections", { body: { connector: connector.name, ...body } });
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
