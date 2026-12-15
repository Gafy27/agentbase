// Sandbox providers. Connect opens a key form for a provider that has no key yet. The key is typed hidden, sent once, and cleared from the
// form before the request is awaited. Nothing here keeps it or shows it. A key with parts (the provider's keyFields, from GET
// /sandbox-providers) gets a box for each part, the secret ones hidden, and the service joins them.

import { useState, type FormEvent } from "react";
import { z } from "zod";
import { api } from "../api/index.ts";
import { seg } from "../api/client.ts";
import { useLoad } from "../hooks.ts";
import { ProviderConnection, ProviderConnections, SandboxSizes, type KeyField } from "../schemas.ts";
import { Button, Dialog, Logo, Notice, Status } from "../components/ui.tsx";

const CONNECTION_NAME = "default";

export function ProvidersView() {
  const providers = useLoad(() => api.call("GET", "/providers", ProviderConnections), []);
  const sandboxes = useLoad(() => api.call("GET", "/sandbox-providers", SandboxSizes), []);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | undefined>();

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
      {providers.error && <Notice tone="error">{providers.error}</Notice>}
      {sandboxes.error && <Notice tone="error">{sandboxes.error}</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
      <ul className="list">
        {(sandboxes.data ?? []).map(({ name: p }) => {
          const c = providers.data?.find((x) => x.provider === p);
          return (
            <li key={p} className="item static">
              {/* Freestyle's mark is set on a white square so its dark strokes read against the black list. */}
              <Logo name={p} tile={p === "freestyle"} />
              <span className="name">{p}</span>
              {c ? (
                <>
                  <Status tone="ok" />
                  <Button onClick={() => remove(c)}>Remove</Button>
                </>
              ) : (
                <Button onClick={() => setOpen(open === p ? null : p)}>Connect</Button>
              )}
            </li>
          );
        })}
      </ul>
      {open && (
        <Dialog title={`${open} key`} onClose={() => setOpen(null)}>
          <KeyForm provider={open} fields={sandboxes.data?.find((p) => p.name === open)?.keyFields} onSaved={() => { setOpen(null); providers.reload(); }} onError={setError} />
        </Dialog>
      )}
    </>
  );
}

function KeyForm({ provider, fields, onSaved, onError }: { provider: string; fields?: KeyField[]; onSaved: () => void; onError: (message: string) => void }) {
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    const secret = fields
      ? { fields: Object.fromEntries(fields.map((f) => [f.name, String(data.get(f.name) ?? "").trim()])) }
      : { key: String(data.get("key")) };
    form.reset();
    setBusy(true);
    try {
      await api.call("POST", "/providers", ProviderConnection, { provider, name: CONNECTION_NAME, ...secret });
      onSaved();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit} className="form" autoComplete="off">
      {fields ? (
        fields.map((f) => (
          <input
            key={f.name}
            name={f.name}
            type={f.secret ? "password" : "text"}
            required
            placeholder={f.label}
            aria-label={f.label}
            autoComplete={f.secret ? "new-password" : "off"}
            spellCheck={false}
            className="input"
          />
        ))
      ) : (
        <input name="key" type="password" required placeholder={`${provider} API key`} autoComplete="new-password" className="input" />
      )}
      <div className="actions"><Button type="submit" variant="solid" disabled={busy}>{busy ? "Saving…" : "Save key"}</Button></div>
    </form>
  );
}
