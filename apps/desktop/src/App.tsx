// The menu-bar window: a header with the ADE picker, top tabs, and the tab's content. The app keeps the sandboxes and the API state,
// refreshes them on a timer, and shows them in the tray. Picking a sandbox in the tray opens it.

import { useCallback, useEffect, useState } from "react";
import { ADES } from "../../ade/ades.ts";
import { api } from "./api/index.ts";
import { POLL_MS } from "./constants.ts";
import { listenSelectMachine, setTrayStatus } from "./tauri.ts";
import { Machines, type Machine } from "./schemas.ts";
import { SandboxesView } from "./views/Sandboxes.tsx";
import { AgentsView } from "./views/Agents.tsx";
import { RepositoriesView } from "./views/Repositories.tsx";
import { ProvidersView } from "./views/Providers.tsx";

const TABS = [
  { id: "sandboxes", label: "Sandboxes" },
  { id: "agents", label: "Agents" },
  { id: "repositories", label: "Repos" },
  { id: "providers", label: "Providers" },
] as const;
type Tab = (typeof TABS)[number]["id"];

type ApiState = "checking" | "connected" | "unreachable";

export default function App() {
  const [tab, setTab] = useState<Tab>("sandboxes");
  const [selected, setSelected] = useState<string | null>(null);
  const [ade, setAde] = useState("");
  const [apiState, setApiState] = useState<ApiState>("checking");
  const [machines, setMachines] = useState<{ data: Machine[] | undefined; error: string | undefined }>({ data: undefined, error: undefined });

  const refresh = useCallback(async () => {
    try {
      const data = await api.call("GET", "/machines", Machines);
      setMachines({ data, error: undefined });
      setApiState("connected");
    } catch (err) {
      setMachines((m) => ({ ...m, error: err instanceof Error ? err.message : String(err) }));
      setApiState("unreachable");
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    if (!machines.data) return;
    void setTrayStatus({ api: apiState, machines: machines.data.map((m) => ({ name: m.name, state: m.state })) }).catch(() => undefined);
  }, [apiState, machines.data]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let live = true;
    void listenSelectMachine((name) => {
      setTab("sandboxes");
      setSelected(name);
    }).then((f) => (live ? (unlisten = f) : f()));
    return () => {
      live = false;
      unlisten?.();
    };
  }, []);

  return (
    <div className="app">
      <header className="top">
        <span className="brand">agentbase</span>
        <select className="ade" aria-label="ADE" value={ade} onChange={(e) => setAde(e.currentTarget.value)}>
          <option value="">No ADE</option>
          {ADES.map((a) => <option key={a.name} value={a.name}>{a.label}</option>)}
        </select>
      </header>
      <nav className="tabs" aria-label="Sections">
        {TABS.map((t) => (
          <button key={t.id} type="button" className="tab" aria-current={tab === t.id} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </nav>
      <main className="content">
        {tab === "sandboxes" && (
          <SandboxesView machines={machines} selected={selected} onSelect={setSelected} onChanged={() => void refresh()} ade={ade} />
        )}
        {tab === "agents" && <AgentsView />}
        {tab === "repositories" && <RepositoriesView />}
        {tab === "providers" && <ProvidersView />}
      </main>
    </div>
  );
}
