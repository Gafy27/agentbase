// The window: a sidebar of views, and the view's content. The app keeps the machines and the API state, refreshes them on a timer, and
// shows them in the tray menu. Picking a machine in the tray opens the Machines view on it.

import { useCallback, useEffect, useState } from "react";
import { api } from "./api/index.ts";
import { POLL_MS } from "./constants.ts";
import { listenSelectMachine, setTrayStatus } from "./tauri.ts";
import { Machines, type Machine } from "./schemas.ts";
import { MachinesView } from "./views/Machines.tsx";
import { ProvidersView } from "./views/Providers.tsx";
import { AgentsView } from "./views/Agents.tsx";
import { RepositoriesView } from "./views/Repositories.tsx";
import { ChatView } from "./views/Chat.tsx";
import { AdesView } from "./views/Ades.tsx";
import { StatusView } from "./views/Status.tsx";

const VIEWS = [
  { id: "machines", label: "Machines" },
  { id: "providers", label: "Providers" },
  { id: "agents", label: "Agents" },
  { id: "repositories", label: "Repositories" },
  { id: "chat", label: "Chat" },
  { id: "ades", label: "ADEs" },
  { id: "status", label: "Status" },
] as const;
type ViewId = (typeof VIEWS)[number]["id"];

type ApiState = "checking" | "connected" | "unreachable";

export default function App() {
  const [view, setView] = useState<ViewId>("machines");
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
    const status = { api: apiState, machines: machines.data.map((m) => ({ name: m.name, state: m.state })) };
    void setTrayStatus(status).catch(() => undefined);
  }, [apiState, machines.data]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let live = true;
    void listenSelectMachine((name) => {
      setView("machines");
      setSelected(name);
    }).then((f) => (live ? (unlisten = f) : f()));
    return () => {
      live = false;
      unlisten?.();
    };
  }, []);

  const list = machines.data ?? [];

  return (
    <div className="shell">
      <nav className="sidebar" aria-label="Views">
        <div className="brand">agentbase</div>
        {VIEWS.map((v) => (
          <button key={v.id} type="button" className="nav-item" aria-current={view === v.id} onClick={() => setView(v.id)}>
            {v.label}
          </button>
        ))}
      </nav>
      <main className="content">
        {view === "machines" && <MachinesView machines={machines} selected={selected} onSelect={setSelected} onChanged={() => void refresh()} />}
        {view === "providers" && <ProvidersView />}
        {view === "agents" && <AgentsView />}
        {view === "repositories" && <RepositoriesView />}
        {view === "chat" && <ChatView machines={list} />}
        {view === "ades" && <AdesView machines={list} />}
        {view === "status" && <StatusView apiState={apiState} machines={list} />}
      </main>
    </div>
  );
}
