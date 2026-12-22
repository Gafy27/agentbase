// The server picker in the header. A menu lists the local server and each added one, marks the one in use, and ends with
// "Connect a server…", which adds a named server the way `agentbase server add` does. The shell does the switch and the save.

import { useState } from "react";
import type { ConnectionState } from "../schemas.ts";
import { connectionAdd, connectionUse } from "../tauri.ts";
import { Button } from "./ui.tsx";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

// The server logo (two stacked units), drawn inline so it takes the text colour and needs no asset file. Used for every server.
function ServerIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <rect x="3" y="3" width="18" height="8" rx="2" />
      <rect x="3" y="13" width="18" height="8" rx="2" />
      <path d="M7 7h.01M7 17h.01" />
    </svg>
  );
}

export function ServerPicker({ connection, onError }: { connection: ConnectionState | undefined; onError: (text: string) => void }) {
  const [open, setOpen] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  if (!connection) return null;

  const current = connection.servers.find((s) => s.name === connection.current);
  const label = current ? current.label : connection.current;

  // Closing the menu returns it to its first state: the connect form is closed and its fields are cleared.
  const close = () => {
    setOpen(false);
    setConnecting(false);
    setName("");
    setUrl("");
  };

  const use = (server: string) => {
    close();
    connectionUse(server).catch((err: unknown) => onError(message(err)));
  };

  const add = async () => {
    try {
      await connectionAdd(name.trim(), url.trim());
      setConnecting(false);
      setName("");
      setUrl("");
      use(name.trim());
    } catch (err) {
      onError(message(err));
    }
  };

  return (
    <span className="server">
      <button type="button" className="server-button" aria-haspopup="menu" aria-expanded={open} aria-label={label} title={label} disabled={connection.pending} onClick={() => (open ? close() : setOpen(true))}>
        <ServerIcon size={18} />
      </button>
      {open && (
        <div className="server-menu" role="menu">
          {connection.servers.map((s) => (
            <button key={s.name} type="button" role="menuitem" className="server-item" onClick={() => use(s.name)}>
              <span className="server-check" aria-hidden="true">{s.name === connection.current ? "✓" : ""}</span>
              <ServerIcon />
              {s.label}
              {!s.local && !s.signedIn && <span className="server-note"> signed out</span>}
            </button>
          ))}
          {connecting ? (
            <div className="server-form">
              <input className="input" aria-label="Server name" placeholder="name" value={name} onChange={(e) => setName(e.target.value)} />
              <input className="input" aria-label="Server address" placeholder="https://…" value={url} onChange={(e) => setUrl(e.target.value)} />
              <Button variant="solid" onClick={() => void add()} disabled={!name.trim() || !url.trim()}>Connect</Button>
            </div>
          ) : (
            <button type="button" role="menuitem" className="server-item" onClick={() => setConnecting(true)}>
              <span className="server-check" aria-hidden="true">+</span>Connect a server…
            </button>
          )}
        </div>
      )}
    </span>
  );
}
