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
import { ToolsView } from "./views/Tools.tsx";
import { E2bField } from "./components/E2bField.tsx";

// Each tab's grain sits in a different corner, as the landing page places its grain per card.
const TABS = [
  { id: "machines", label: "Machines", seed: 3, mask: "radial-gradient(ellipse 75% 85% at 100% 0%, #000 0%, transparent 70%)" },
  { id: "agents", label: "Agents", seed: 2, mask: "radial-gradient(ellipse 75% 85% at 0% 100%, #000 0%, transparent 70%)" },
  { id: "repositories", label: "Repos", seed: 4, mask: "linear-gradient(to top, #000 0%, #000 12%, transparent 55%)" },
  { id: "providers", label: "Providers", seed: 5, mask: "radial-gradient(ellipse 60% 70% at 100% 100%, #000 0%, transparent 78%)" },
  { id: "tools", label: "Tools", seed: 6, mask: "radial-gradient(ellipse 60% 60% at 0% 0%, #000 0%, transparent 80%)" },
] as const;
type Tab = (typeof TABS)[number]["id"];

type ApiState = "checking" | "connected" | "unreachable";

const API_TEXT: Record<ApiState, string> = { checking: "checking", connected: "connected", unreachable: "unreachable" };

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

  const current = TABS.find((t) => t.id === tab) ?? TABS[0];

  return (
    <div className="app">
      <header className="chrome">
        <span className="chrome-squares" aria-hidden="true"><i /><i /><i /></span>
        <span className="brand">agentbase</span>
        <span className={`api api-${apiState}`}><i aria-hidden="true" />{API_TEXT[apiState]}</span>
      </header>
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
        </main>
      </div>
    </div>
  );
}
