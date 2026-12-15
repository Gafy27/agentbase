// Repositories: GitHub, GitLab and Bitbucket. Connect opens the connector's form; the token is sent once and the API seals it.

import { useState, type FormEvent } from "react";
import { z } from "zod";
import { api } from "../api/index.ts";
import { seg } from "../api/client.ts";
import { REPO_CONNECTORS } from "../constants.ts";
import { useLoad } from "../hooks.ts";
import { Connection, ConnectionSaved, Connections, Connectors, type Connector } from "../schemas.ts";
import { Button, Dialog, Logo, Notice, Status } from "../components/ui.tsx";

export function RepositoriesView() {
  const connectors = useLoad(() => api.call("GET", "/connectors", Connectors), []);
  const connections = useLoad(() => api.call("GET", "/connections", Connections), []);
  const [form, setForm] = useState<string | null>(null);
  const [error, setError] = useState<string | undefined>();
  const repos = (connectors.data ?? []).filter((c) => (REPO_CONNECTORS as readonly string[]).includes(c.name));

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
              <span className="name">
                {c.name}
                {mine?.account && <span className="muted"> · {mine.account}</span>}
              </span>
              {mine ? (
                <>
                  <Status tone={mine.broken ? "bad" : "ok"} />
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
            <ConnectForm connector={c} onSaved={() => { setForm(null); connections.reload(); }} />
          </Dialog>
        ) : null,
      )}
    </>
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
