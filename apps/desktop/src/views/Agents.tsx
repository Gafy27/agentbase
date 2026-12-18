// Agents: each one's sign-in state, and the sign-in itself. Sign in runs `agentbase login <agent>` in a terminal, which reads the login on
// this computer and sends it to the API. The app never sees the login.

import { useState } from "react";
import { api } from "../api/index.ts";
import { CLI_COMMAND } from "../constants.ts";
import { useLoad } from "../hooks.ts";
import { Agents, Subscriptions, type AgentEntry } from "../schemas.ts";
import { Button, Logo, Notice, Status } from "../components/ui.tsx";
import { Terminal } from "../components/Terminal.tsx";

export function AgentsView() {
  const agents = useLoad(() => api.call("GET", "/agents", Agents), []);
  const subs = useLoad(() => api.call("GET", "/subscriptions", Subscriptions), []);
  const [signing, setSigning] = useState<AgentEntry | null>(null);
  const [finished, setFinished] = useState(false);

  function finish() {
    setSigning(null);
    setFinished(false);
    subs.reload();
  }

  return (
    <>
      {agents.error && <Notice tone="error">{agents.error}</Notice>}
      {subs.error && <Notice tone="error">{subs.error}</Notice>}
      <ul className="list">
        {(agents.data ?? []).map((a) => {
          const sub = subs.data?.find((s) => s.provider === a.provider);
          // The list keeps a sign-in past its date, so the date decides: an expired one asks to sign in again. A valid one can still be
          // revoked by its provider before the date, so "Sign in again" stays available.
          const expired = sub !== undefined && Date.parse(sub.expires_at) <= Date.now();
          const signIn = () => { setSigning(a); setFinished(false); };
          return (
            <li key={a.name} className="item static">
              <Logo name={a.name} color />
              <span className="name">{a.label}</span>
              {sub === undefined ? (
                <Button disabled={signing !== null} onClick={signIn}>Sign in</Button>
              ) : expired ? (
                <>
                  <span className="muted">Expired {new Date(sub.expires_at).toLocaleDateString()}</span>
                  <Button disabled={signing !== null} onClick={signIn}>Sign in</Button>
                </>
              ) : (
                <>
                  <Status tone="ok" />
                  <Button disabled={signing !== null} onClick={signIn}>Sign in again</Button>
                </>
              )}
            </li>
          );
        })}
      </ul>
      {signing && (
        <>
          <Terminal
            key={signing.name}
            program={CLI_COMMAND}
            args={["login", signing.binary]}
            title={`${CLI_COMMAND} login ${signing.binary}`}
            onExit={() => setFinished(true)}
          />
          <div className="actions">
            <Button variant={finished ? "solid" : "outline"} onClick={finish}>{finished ? "Done" : "Cancel"}</Button>
          </div>
        </>
      )}
    </>
  );
}
