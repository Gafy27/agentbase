// Repository connections: GitHub and Bitbucket. Each connector's form is made from the fields the API lists for it, so a secret field is
// typed hidden and sent once. The account each connection signs in as is shown.

import { useState, type FormEvent } from "react";
import { z } from "zod";
import { api } from "../api/index.ts";
import { seg } from "../api/client.ts";
import { REPO_CONNECTORS } from "../constants.ts";
import { useLoad } from "../hooks.ts";
import { Connection, ConnectionSaved, Connections, Connectors, type Connector } from "../schemas.ts";
import { Button, Empty, Notice, PageTitle, Row, Section, Status } from "../components/ui.tsx";

export function RepositoriesView() {
  const connectors = useLoad(() => api.call("GET", "/connectors", Connectors), []);
  const connections = useLoad(() => api.call("GET", "/connections", Connections), []);
  const [error, setError] = useState<string | undefined>();

  const repoConnectors = (connectors.data ?? []).filter((c) => (REPO_CONNECTORS as readonly string[]).includes(c.name));

  async function disconnect(id: string) {
    setError(undefined);
    try {
      await api.call("DELETE", `/connections/${seg(id)}`, z.null());
      connections.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <>
      <PageTitle title="Repositories" />
      <p className="lede">Repositories a sandbox can clone. The token is sealed by the API; the app keeps no copy.</p>
      {connectors.error && <Notice tone="error">{connectors.error}</Notice>}
      {connections.error && <Notice tone="error">{connections.error}</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
      {repoConnectors.map((c) => {
        const mine = (connections.data ?? []).filter((x) => x.connector === c.name);
        return (
          <Section key={c.name} title={c.name}>
            {mine.length === 0 && <Row label="Not connected"><Status tone="idle" /></Row>}
            {mine.map((x) => (
              <ConnectionRow key={x.id} connection={x} onDisconnect={() => disconnect(x.id)} />
            ))}
          </Section>
        );
      })}
      {repoConnectors.map((c) => (
        <ConnectForm key={`form-${c.name}`} connector={c} onSaved={connections.reload} />
      ))}
      {connectors.data && repoConnectors.length === 0 && <Empty>The API lists no repository connectors.</Empty>}
    </>
  );
}

function ConnectionRow({ connection, onDisconnect }: { connection: Connection; onDisconnect: () => void }) {
  return (
    <Row label={connection.account || "Account"} hint={connection.broken ? `Broken: ${connection.broken}` : (connection.access ?? undefined)}>
      <span className="row-actions">
        <Status tone={connection.broken ? "bad" : "ok"} />
        <Button onClick={onDisconnect}>Disconnect</Button>
      </span>
    </Row>
  );
}

function ConnectForm({ connector, onSaved }: { connector: Connector; onSaved: () => void }) {
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  // A connector with no fields takes one key, which is what the GitHub and Bitbucket connectors name in the API.
  const fields = connector.fields ?? [{ name: "key", label: "Access token", secret: true }];

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    const body = Object.fromEntries(fields.map((f) => [f.name, String(data.get(f.name) ?? "").trim()]));
    form.reset();
    setBusy(true);
    setError(undefined);
    try {
      await api.call("POST", "/connections", ConnectionSaved, { connector: connector.name, ...body });
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section title={`Connect ${connector.name}`}>
      <form onSubmit={submit} className="form" autoComplete="off">
        {fields.map((f) => (
          <Row key={f.name} label={f.label}>
            <input name={f.name} required type={f.secret ? "password" : "text"} autoComplete={f.secret ? "new-password" : "off"} className="input" />
          </Row>
        ))}
        <div className="form-actions"><Button type="submit" variant="solid" disabled={busy}>{busy ? "Connecting…" : "Connect"}</Button></div>
      </form>
      {error && <Notice tone="error">{error}</Notice>}
    </Section>
  );
}
