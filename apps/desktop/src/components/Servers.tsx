// The server picker in the header. A menu lists the local server and each added one, marks the one in use, and ends with
// "Connect a server…", which adds a named server the way `agentbase server add` does. The shell does the switch and the save.

import { useState } from "react";
import type { ConnectionState } from "../schemas.ts";
import { connectionAdd, connectionUse } from "../tauri.ts";
import { Button } from "./ui.tsx";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function ServerPicker({ connection, onError }: { connection: ConnectionState | undefined; onError: (text: string) => void }) {
  const [open, setOpen] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  if (!connection) return null;

  const current = connection.servers.find((s) => s.name === connection.current);
  const label = current ? (current.local ? "this computer" : current.name) : connection.current;

  const use = (server: string) => {
    setOpen(false);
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
      <button type="button" className="server-button" aria-haspopup="menu" aria-expanded={open} disabled={connection.pending} onClick={() => setOpen(!open)}>
        {label} <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="server-menu" role="menu">
          {connection.servers.map((s) => (
            <button key={s.name} type="button" role="menuitem" className="server-item" onClick={() => use(s.name)}>
              <span className="server-check" aria-hidden="true">{s.name === connection.current ? "✓" : ""}</span>
              {s.local ? "This computer" : s.name}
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
