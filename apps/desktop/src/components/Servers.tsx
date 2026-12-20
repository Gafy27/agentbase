// The server picker in the header (P3.2). It lists the servers in servers.json with the local one first, and switches the one in use.
// The shell does the switch and the sign-in; the webview only names the server it picked.

import type { ConnectionState } from "../schemas.ts";
import { connectionUse } from "../tauri.ts";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function ServerPicker({ connection, onError }: { connection: ConnectionState | undefined; onError: (text: string) => void }) {
  if (!connection) return null;
  return (
    <span className="server">
      <select
        aria-label="Server"
        value={connection.current}
        disabled={connection.pending}
        onChange={(e) => connectionUse(e.target.value).catch((err: unknown) => onError(message(err)))}
      >
        {connection.servers.map((s) => (
          <option key={s.name} value={s.name}>
            {s.local ? `${s.name} (this computer)` : s.signedIn ? s.name : `${s.name} (signed out)`}
          </option>
        ))}
      </select>
    </span>
  );
}
