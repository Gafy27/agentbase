// Tools: Composio's toolkits, each with its logo, in Composio's own popularity order. The connected ones are listed first, under their own
// heading. Search narrows both lists by name or slug. Connect enables the toolkit and opens the
// Composio link that approves it; a toolkit with an active connection shows as connected. The catalog and the connections come from the
// server, which asks Composio. The list is read again when the app comes back to the front, since the approval happens in the browser.

import { useEffect, useMemo, useState } from "react";
import { z } from "zod";
import { api } from "../api/index.ts";
import { seg } from "../api/client.ts";
import { useLoad } from "../hooks.ts";
import { CatalogToolkits, ToolLink, ToolRows, type CatalogToolkit } from "../schemas.ts";
import { Button, Notice, Status } from "../components/ui.tsx";
import { openExternal } from "../tauri.ts";

/** Rows built at once. The search narrows the rest, so a catalog of a thousand toolkits never builds every row. */
const SHOWN = 200;

export function ToolsView() {
  const catalog = useLoad(() => api.call("GET", "/tools/catalog", CatalogToolkits), []);
  const connected = useLoad(() => api.call("GET", "/tools/connected", ToolRows), []);
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [link, setLink] = useState<{ tool: string; url: string } | null>(null);

  useEffect(() => {
    const onFocus = () => connected.reload();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [connected.reload]);

  const linked = useMemo(() => new Set((connected.data ?? []).map((t) => t.tool)), [connected.data]);

  // The catalog, then any connected toolkit the catalog does not list (the catalog is one page), so a connection is never hidden.
  const rows = useMemo((): CatalogToolkit[] => {
    const listed = catalog.data ?? [];
    const slugs = new Set(listed.map((t) => t.slug));
    const extra = [...linked].filter((slug) => !slugs.has(slug)).map((slug): CatalogToolkit => ({ slug, name: slug, logo: null, description: null }));
    return [...listed, ...extra];
  }, [catalog.data, linked]);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q === "" ? rows : rows.filter((t) => t.name.toLowerCase().includes(q) || t.slug.includes(q));
  }, [rows, query]);

  async function connect(tool: CatalogToolkit) {
    setError(undefined);
    setPending(tool.slug);
    try {
      await api.call("POST", `/tools/${seg(tool.slug)}/enable`, z.unknown());
      const made = await api.call("POST", `/tools/${seg(tool.slug)}/connect`, ToolLink);
      setLink({ tool: tool.name, url: made.url });
      // The browser opens on the person's machine; the link in the notice is the fallback if it does not.
      await openExternal(made.url);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(null);
    }
  }

  const connectedRows = matches.filter((t) => linked.has(t.slug));
  const otherRows = matches.filter((t) => !linked.has(t.slug));
  const loading = catalog.loading && catalog.data === undefined;

  // A row: the logo and name, then Connected when the person has the connection, else Connect.
  const row = (t: CatalogToolkit, isConnected: boolean) => (
    <li key={t.slug} className="item static">
      <ToolLogo tool={t} />
      <span className="name">
        {t.name}
        {t.name !== t.slug && <span className="muted"> · {t.slug}</span>}
      </span>
      {isConnected ? (
        <Status tone="connected" />
      ) : (
        <Button disabled={pending === t.slug} onClick={() => connect(t)}>
          {pending === t.slug ? "Opening…" : "Connect"}
        </Button>
      )}
    </li>
  );

  return (
    <>
      {catalog.error && <Notice tone="error">{catalog.error}</Notice>}
      {connected.error && <Notice tone="error">{connected.error}</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
      <input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search tools"
        aria-label="Search tools"
        autoComplete="off"
        spellCheck={false}
        className="input search"
      />
      {loading ? (
        <p className="count muted">Loading tools…</p>
      ) : (
        <p className="count muted">
          {matches.length > SHOWN ? `Showing ${SHOWN} of ${matches.length}. Search to narrow them.` : `${matches.length} tools`}
          {linked.size > 0 && ` · ${linked.size} connected`}
        </p>
      )}
      {connectedRows.length > 0 && (
        <>
          <h3 className="subhead">Connected · {connectedRows.length}</h3>
          <ul className="list">{connectedRows.map((t) => row(t, true))}</ul>
        </>
      )}
      {(connectedRows.length > 0 || otherRows.length > 0) && <h3 className="subhead">All tools</h3>}
      <ul className="list">{otherRows.slice(0, SHOWN).map((t) => row(t, false))}</ul>
      {link && (
        <Notice>
          Open <a href={link.url} target="_blank" rel="noreferrer">the Composio link for {link.tool}</a> and approve it. This list shows it as connected once Composio has the connection.
        </Notice>
      )}
    </>
  );
}

/** The toolkit's logo from Composio, or its first letter when Composio gives none. */
function ToolLogo({ tool }: { tool: CatalogToolkit }) {
  return tool.logo ? (
    <img src={tool.logo} alt="" width={22} height={22} className="tool-logo" loading="lazy" />
  ) : (
    <span className="tool-logo tool-logo-none" aria-hidden="true">{tool.name.slice(0, 1).toUpperCase()}</span>
  );
}
