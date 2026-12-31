// The API tokens of the cloud server in use: list, create and revoke. A new token's value is shown once, until Done or until the person
// leaves this page. The app does not store or log it.

import { useState, type FormEvent } from "react";
import { tokensApi } from "../api/index.ts";
import { useLoad } from "../hooks.ts";
import { API_TOKEN_MAX_DAYS, TokenScope, type ApiToken, type CreatedApiToken } from "../../../../src/contract/tokens.ts";
import { Button, Dialog, Notice } from "../components/ui.tsx";

const SCOPE_TEXT: Record<TokenScope, string> = {
  "machines:read": "see machines and sessions",
  "machines:write": "create, pause and delete machines",
  "sessions:write": "run agent sessions and terminals",
  "providers:write": "manage provider keys",
  "connections:write": "manage repo connections",
  admin: "manage tokens, delete the account",
};
const DEFAULT_SCOPES: readonly TokenScope[] = ["machines:read", "machines:write", "sessions:write"];
/** The lifetimes offered, in days. 0 is no end. */
const EXPIRY_DAYS = [7, 30, 90, API_TOKEN_MAX_DAYS, 0];
const DEFAULT_EXPIRY_DAYS = 90;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const day = (iso: string) => new Date(iso).toLocaleDateString();

function dates(t: ApiToken): string {
  const end = t.expires_at === null ? "never expires" : `${new Date(t.expires_at) <= new Date() ? "expired" : "expires"} ${day(t.expires_at)}`;
  return `created ${day(t.created_at)} · ${t.last_used_at === null ? "never used" : `used ${day(t.last_used_at)}`} · ${end}`;
}

export function TokensView({ url }: { url: string }) {
  const tokens = useLoad(() => tokensApi.list(), []);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<CreatedApiToken | null>(null);
  const [copied, setCopied] = useState(false);
  // Revoking cannot be undone, so the first press only asks: this is the token waiting for the second.
  const [revoking, setRevoking] = useState<string | null>(null);
  const [error, setError] = useState<string | undefined>();

  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const days = Number(data.get("days"));
    const scopes = TokenScope.options.filter((s) => data.getAll("scope").includes(s));
    if (scopes.length === 0) {
      setError("Choose at least one scope.");
      return;
    }
    setError(undefined);
    setBusy(true);
    try {
      setMade(await tokensApi.create({ name: String(data.get("name")), scopes, ...(days > 0 ? { expires_in_days: days } : {}) }));
      setCopied(false);
      setCreating(false);
      tokens.reload();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    setError(undefined);
    setRevoking(null);
    try {
      await tokensApi.revoke(id);
      if (made?.id === id) setMade(null);
      tokens.reload();
    } catch (err) {
      setError(message(err));
    }
  }

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      setError("The token could not be copied. Select it and copy it by hand.");
    }
  }

  return (
    <>
      {tokens.error && <Notice tone="error">{tokens.error}</Notice>}
      {error && !creating && <Notice tone="error">{error}</Notice>}
      {made && (
        <section className="token-made" aria-label="New token">
          <p>Copy <strong>{made.name}</strong> now. It is not shown again.</p>
          <code>{made.token}</code>
          <p className="muted">Send it to {url} as “Authorization: Bearer &lt;token&gt;”.</p>
          <div className="actions">
            <Button onClick={() => setMade(null)}>Done</Button>
            <Button variant="solid" onClick={() => void copy(made.token)}>{copied ? "Copied" : "Copy token"}</Button>
          </div>
        </section>
      )}
      <div className="toolbar">
        <span className="muted">API tokens</span>
        <Button variant="solid" onClick={() => { setError(undefined); setCreating(true); }}>New token</Button>
      </div>
      <ul className="list">
        {tokens.data?.map((t) => (
          <li key={t.id} className="item static">
            <span className="token-info">
              <span className="name">{t.name}</span>
              <span className="muted">{t.scopes.join(", ")}</span>
              <span className="muted">{dates(t)}</span>
            </span>
            {revoking === t.id ? (
              <Button variant="danger" onClick={() => void revoke(t.id)} onBlur={() => setRevoking(null)} autoFocus>Confirm</Button>
            ) : (
              <Button onClick={() => setRevoking(t.id)}>Revoke</Button>
            )}
          </li>
        ))}
        {tokens.data?.length === 0 && <li className="item static muted">No API tokens yet.</li>}
      </ul>
      {creating && (
        <Dialog title="New API token" onClose={() => setCreating(false)}>
          {error && <Notice tone="error">{error}</Notice>}
          <form onSubmit={(e) => void create(e)} className="form" autoComplete="off">
            <input name="name" required maxLength={100} placeholder="name" aria-label="Token name" spellCheck={false} className="input" autoFocus />
            <fieldset className="scopes">
              <legend>Scopes</legend>
              {TokenScope.options.map((s) => (
                <label key={s}>
                  <input type="checkbox" name="scope" value={s} defaultChecked={DEFAULT_SCOPES.includes(s)} />
                  <span>{s} <span className="muted">· {SCOPE_TEXT[s]}</span></span>
                </label>
              ))}
            </fieldset>
            <label className="field">
              Expires
              <select name="days" className="input" defaultValue={DEFAULT_EXPIRY_DAYS}>
                {EXPIRY_DAYS.map((d) => <option key={d} value={d}>{d === 0 ? "Never" : `In ${d} days`}</option>)}
              </select>
            </label>
            <div className="actions"><Button type="submit" variant="solid" disabled={busy}>{busy ? "Creating…" : "Create token"}</Button></div>
          </form>
        </Dialog>
      )}
    </>
  );
}
