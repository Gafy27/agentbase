// Cloud mode in the header. Upgrade to cloud opens the browser sign-in (GitHub or Google); once signed in, the account and Sign out show.
// The state is the shell's CloudState: no token is here, and the shell does the sign-in and the sign-out.

import { useState } from "react";
import { CloudProvider, type CloudState } from "../schemas.ts";
import { cloudSignIn, cloudSignOut } from "../tauri.ts";
import { Button, Dialog } from "./ui.tsx";

const PROVIDER_NAME: Record<CloudProvider, string> = { github: "GitHub", google: "Google" };

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function CloudControl({ cloud, onError }: { cloud: CloudState | undefined; onError: (text: string) => void }) {
  const [choosing, setChoosing] = useState(false);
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

  return (
    <>
      <Button
        disabled={!cloud.configured}
        title={cloud.configured ? undefined : "Cloud is not set up: add a cloud block to desktop.json"}
        onClick={() => setChoosing(true)}
      >
        Upgrade to cloud
      </Button>
      {choosing && (
        <Dialog title="Upgrade to cloud" onClose={() => setChoosing(false)}>
          <div className="cloud-choices">
            <p className="cloud-note">Your browser opens. Finish the sign-in there, then come back to agentbase.</p>
            {CloudProvider.options.map((provider) => (
              <Button
                key={provider}
                variant="solid"
                onClick={() => {
                  setChoosing(false);
                  cloudSignIn(provider).catch((err) => onError(message(err)));
                }}
              >
                Sign in with {PROVIDER_NAME[provider]}
              </Button>
            ))}
          </div>
        </Dialog>
      )}
    </>
  );
}
