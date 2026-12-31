// The menu-bar window: top tabs, and the tab's content. The app keeps the machines and the API state,
// refreshes them on a timer, and shows them in the tray. Picking a machine in the tray opens it.

import { useCallback, useEffect, useState } from "react";
import { api } from "./api/index.ts";
import { POLL_MS } from "./constants.ts";
import { cloudState, connectionSignIn, connectionState, listenCloudState, listenConnections, listenSelectMachine, setTrayStatus } from "./tauri.ts";
import { CloudState, ConnectionState } from "./schemas.ts";
import type { Machine } from "../../../src/contract/machines.ts";
import { MachinesView } from "./views/Machines.tsx";
import { AgentsView } from "./views/Agents.tsx";
import { RepositoriesView } from "./views/Repositories.tsx";
import { ProvidersView } from "./views/Providers.tsx";
import { ToolsView } from "./views/Tools.tsx";
import { TokensView } from "./views/Tokens.tsx";
import { E2bField } from "./components/E2bField.tsx";
import { ServerPicker } from "./components/Servers.tsx";
import { Button, Notice } from "./components/ui.tsx";

// Each tab's grain sits in a different corner, as the landing page places its grain per card.
const TABS = [
  { id: "machines", label: "Machines", seed: 3, mask: "radial-gradient(ellipse 75% 85% at 100% 0%, #000 0%, transparent 70%)" },
  { id: "agents", label: "Agents", seed: 2, mask: "radial-gradient(ellipse 75% 85% at 0% 100%, #000 0%, transparent 70%)" },
  { id: "repositories", label: "Repos", seed: 4, mask: "linear-gradient(to top, #000 0%, #000 12%, transparent 55%)" },
  { id: "providers", label: "Providers", seed: 5, mask: "radial-gradient(ellipse 60% 70% at 100% 100%, #000 0%, transparent 78%)" },
  { id: "tools", label: "Tools", seed: 6, mask: "radial-gradient(ellipse 60% 60% at 0% 0%, #000 0%, transparent 80%)" },
] as const;
// "tokens" has no tab: a sixth does not fit in the window, and only a cloud server has API tokens, so the header opens it.
type Tab = (typeof TABS)[number]["id"] | "tokens";

type ApiState = "checking" | "connected" | "unreachable";

const API_TEXT: Record<ApiState, string> = { checking: "checking", connected: "connected", unreachable: "unreachable" };

export default function App() {
  const [tab, setTab] = useState<Tab>("machines");
  const [selected, setSelected] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [apiState, setApiState] = useState<ApiState>("checking");
  const [machines, setMachines] = useState<{ data: Machine[] | undefined; error: string | undefined }>({ data: undefined, error: undefined });
  const [cloud, setCloud] = useState<CloudState | undefined>(undefined);
  const [connection, setConnection] = useState<ConnectionState | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const mode = cloud?.mode;
  const server = connection?.current;
  // A cloud server with no session is not an error: the app asks the person to sign in, and calls nothing until they do.
  const signedOut = connection?.servers.find((s) => s.name === server);
  const needsSignIn = signedOut !== undefined && !signedOut.local && !signedOut.signedIn;
  const cloudServer = signedOut !== undefined && !signedOut.local && signedOut.signedIn ? signedOut : undefined;

  const refresh = useCallback(async () => {
    try {
      const data = await api.call("GET /machines");
      setMachines({ data, error: undefined });
      setApiState("connected");
    } catch (err) {
      setMachines((m) => ({ ...m, error: err instanceof Error ? err.message : String(err) }));
      setApiState("unreachable");
    }
  }, []);

  // The machines come from the server in use, so switching the server drops the old list and reloads; the open machine is dropped too.
  useEffect(() => {
    setMachines({ data: undefined, error: undefined });
    setSelected(null);
    setTab((t) => (t === "tokens" ? "machines" : t));
    if (!server || needsSignIn) {
      if (needsSignIn) setApiState("unreachable");
      return;
    }
    void refresh();
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [refresh, mode, server, needsSignIn]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let live = true;
    connectionState().then((state) => live && setConnection(state), (err: unknown) => live && setNotice(err instanceof Error ? err.message : String(err)));
    void listenConnections((state) => live && setConnection(state)).then((f) => (live ? (unlisten = f) : f()));
    return () => {
      live = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let live = true;
    cloudState().then((state) => live && setCloud(state), (err: unknown) => live && setNotice(err instanceof Error ? err.message : String(err)));
    void listenCloudState((state) => live && setCloud(state)).then((f) => (live ? (unlisten = f) : f()));
    return () => {
      live = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!machines.data) return;
    void setTrayStatus({ api: apiState, machines: machines.data.map((m) => ({ name: m.name, state: m.state })) }).catch(() => undefined);
  }, [apiState, machines.data]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let live = true;
    void listenSelectMachine((name) => {
      setTab("machines");
      setSelected(name);
    }).then((f) => (live ? (unlisten = f) : f()));
    return () => {
      live = false;
      unlisten?.();
    };
  }, []);

  const current = TABS.find((t) => t.id === tab) ?? TABS[0];

  return (
    <div className="app">
      <header className="chrome">
        <ServerPicker connection={connection} onError={setNotice} />
        <span className="chrome-squares" aria-hidden="true"><i /><i /><i /></span>
        {cloudServer && (
          <button type="button" className="chrome-button" aria-pressed={tab === "tokens"} onClick={() => setTab("tokens")}>
            API tokens
          </button>
        )}
        <span className={`api api-${apiState}`}><i aria-hidden="true" />{API_TEXT[apiState]}</span>
      </header>
      {(cloud?.error ?? connection?.error ?? notice) && <Notice tone="error">{cloud?.error ?? connection?.error ?? notice}</Notice>}
      {needsSignIn && (
        <Notice>
          <form
            className="sign-in"
            onSubmit={(event) => {
              event.preventDefault();
              if (!server || password === "") return;
              connectionSignIn(server, password).then(
                () => setPassword(""),
                (err: unknown) => setNotice(err instanceof Error ? err.message : String(err)),
              );
            }}
          >
            <span>Not signed in to {server}. </span>
            <label>
              Owner password{" "}
              <input type="password" name="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} />
            </label>
            <Button variant="solid" type="submit" disabled={password === ""}>
              Sign in
            </Button>
          </form>
        </Notice>
      )}
      <nav className="tabs" aria-label="Sections">
        {TABS.map((t, i) => (
          <button key={t.id} type="button" className="tab" aria-current={tab === t.id} onClick={() => setTab(t.id)}>
            <span className="tab-no">{String(i + 1).padStart(2, "0")}</span>
            {t.label}
          </button>
        ))}
      </nav>
      <div className="stage">
        <E2bField className="grain" tone="sparse" seed={current.seed} mask={current.mask} fade={false} />
        <span className="plus" style={{ left: 0, top: 0 }} aria-hidden="true" />
        <span className="plus" style={{ left: "100%", top: 0 }} aria-hidden="true" />
        <span className="plus" style={{ left: 0, top: "100%" }} aria-hidden="true" />
        <span className="plus" style={{ left: "100%", top: "100%" }} aria-hidden="true" />
        <main className="content">
          {tab === "machines" && (
            <MachinesView machines={machines} selected={selected} onSelect={setSelected} onChanged={() => void refresh()} />
          )}
          {tab === "agents" && <AgentsView />}
          {tab === "repositories" && <RepositoriesView />}
          {tab === "providers" && <ProvidersView />}
          {tab === "tools" && <ToolsView />}
          {tab === "tokens" && cloudServer && <TokensView key={cloudServer.name} url={cloudServer.url} />}
        </main>
      </div>
    </div>
  );
}
