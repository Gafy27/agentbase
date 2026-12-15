// The menu-bar window: top tabs, and the tab's content. The app keeps the machines and the API state,
// refreshes them on a timer, and shows them in the tray. Picking a machine in the tray opens it.

import { useCallback, useEffect, useState } from "react";
import { api } from "./api/index.ts";
import { POLL_MS } from "./constants.ts";
import { listenSelectMachine, setTrayStatus } from "./tauri.ts";
import { Machines, type Machine } from "./schemas.ts";
import { MachinesView } from "./views/Machines.tsx";
import { AgentsView } from "./views/Agents.tsx";
import { RepositoriesView } from "./views/Repositories.tsx";
import { ProvidersView } from "./views/Providers.tsx";

const TABS = [
  { id: "machines", label: "Machines" },
  { id: "agents", label: "Agents" },
  { id: "repositories", label: "Repos" },
  { id: "providers", label: "Providers" },
] as const;
type Tab = (typeof TABS)[number]["id"];

type ApiState = "checking" | "connected" | "unreachable";

export default function App() {
  const [tab, setTab] = useState<Tab>("machines");
  const [selected, setSelected] = useState<string | null>(null);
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
      setTab("machines");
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
      </header>
      <nav className="tabs" aria-label="Sections">
        {TABS.map((t) => (
          <button key={t.id} type="button" className="tab" aria-current={tab === t.id} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </nav>
      <main className="content">
        {tab === "machines" && (
          <MachinesView machines={machines} selected={selected} onSelect={setSelected} onChanged={() => void refresh()} />
        )}
        {tab === "agents" && <AgentsView />}
        {tab === "repositories" && <RepositoriesView />}
        {tab === "providers" && <ProvidersView />}
      </main>
    </div>
  );
}
