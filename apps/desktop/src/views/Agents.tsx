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
          const signedIn = subs.data?.some((s) => s.provider === a.provider);
          return (
            <li key={a.name} className="item static">
              <Logo name={a.name} color />
              <span className="name">{a.label}</span>
              {signedIn ? <Status tone="ok" /> : <Button disabled={signing !== null} onClick={() => { setSigning(a); setFinished(false); }}>Sign in</Button>}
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
