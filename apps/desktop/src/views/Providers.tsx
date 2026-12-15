// Sandbox provider keys: which providers are connected, add one, remove one. A key is typed hidden, sent once, and cleared from the
// form before the request is awaited. Nothing here keeps it or shows it.

import { useState, type FormEvent } from "react";
import { z } from "zod";
import { api } from "../api/index.ts";
import { seg } from "../api/client.ts";
import { SANDBOX_PROVIDERS } from "../constants.ts";
import { useLoad } from "../hooks.ts";
import { ProviderConnection, ProviderConnections } from "../schemas.ts";
import { Button, Notice, PageTitle, Row, Section, Status } from "../components/ui.tsx";

const DEFAULT_NAME = "default";

export function ProvidersView() {
  const providers = useLoad(() => api.call("GET", "/providers", ProviderConnections), []);
  const [error, setError] = useState<string | undefined>();
  const connected = (p: string): ProviderConnection | undefined => providers.data?.find((c) => c.provider === p);

  async function remove(c: ProviderConnection) {
    setError(undefined);
    try {
      await api.call("DELETE", `/providers/${seg(c.provider)}?name=${seg(c.name)}`, z.null());
      providers.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <>
      <PageTitle title="Providers" />
      <p className="lede">Keys for the sandbox providers. A key is sent to the agentbase API once, checked there, and sealed. The app does not keep it.</p>
      {providers.error && <Notice tone="error">{providers.error}</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
      <Section title="Connected">
        {SANDBOX_PROVIDERS.map((p) => {
          const c = connected(p);
          return (
            <Row key={p} label={p} hint={c ? `connection ${c.name}, updated ${new Date(c.updated_at).toLocaleDateString()}` : undefined}>
              {c ? (
                <span className="row-actions">
                  <Status tone="ok">Connected</Status>
                  <Button onClick={() => remove(c)}>Remove</Button>
                </span>
              ) : (
                <Status tone="idle" />
              )}
            </Row>
          );
        })}
      </Section>
      <AddProvider onAdded={providers.reload} onError={setError} />
    </>
  );
}

function AddProvider({ onAdded, onError }: { onAdded: () => void; onError: (message: string | undefined) => void }) {
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    const key = String(data.get("key"));
    form.reset();
    setBusy(true);
    onError(undefined);
    try {
      await api.call("POST", "/providers", ProviderConnection, {
        provider: String(data.get("provider")),
        name: String(data.get("name")).trim() || DEFAULT_NAME,
        key,
      });
      onAdded();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Section title="Add a key">
      <form onSubmit={submit} className="form" autoComplete="off">
        <Row label="Provider">
          <select name="provider" className="input" defaultValue={SANDBOX_PROVIDERS[0]}>
            {SANDBOX_PROVIDERS.map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
        </Row>
        <Row label="Connection name" hint={`Optional; ${DEFAULT_NAME} when empty`}>
          <input name="name" className="input" />
        </Row>
        <Row label="API key">
          <input name="key" type="password" required autoComplete="new-password" className="input" />
        </Row>
        <div className="form-actions"><Button type="submit" variant="solid" disabled={busy}>{busy ? "Saving…" : "Save key"}</Button></div>
      </form>
    </Section>
  );
}
