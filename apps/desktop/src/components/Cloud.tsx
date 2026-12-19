// Cloud mode in the header. Once signed in, the account and Sign out show. The state is the shell's CloudState: no token is here, and the shell does the sign-out.

import { type CloudState } from "../schemas.ts";
import { cloudSignOut } from "../tauri.ts";
import { Button } from "./ui.tsx";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function CloudControl({ cloud, onError }: { cloud: CloudState | undefined; onError: (text: string) => void }) {
  if (!cloud) return null;

  if (cloud.mode === "cloud") {
    return (
      <span className="cloud">
        <span className="cloud-account">{cloud.email ?? "cloud"}</span>
        <Button onClick={() => cloudSignOut().catch((err) => onError(message(err)))}>Sign out</Button>
      </span>
    );
  }

  if (cloud.pending) return <span className="cloud"><span className="cloud-account">finish sign-in in your browser</span></span>;

  return null;
}
