// Machines: the list, one machine's status, creating one, and deleting one. Each ADE opens on a machine from its page: installed and
// started over the same terminal command `apps/ade` runs.

import { useState, type FormEvent } from "react";
import { z } from "zod";
import { ADES } from "../../../ade/ades.ts";
import { api } from "../api/index.ts";
import { seg } from "../api/client.ts";
import { ADE_MODULE, NODE_COMMAND, SANDBOX_PROVIDERS } from "../constants.ts";
import { desktopSettings } from "../tauri.ts";
import { useLoad } from "../hooks.ts";
import { Machine, SandboxSizes, type Machine as MachineT, type SandboxSizes as Sizes } from "../schemas.ts";
import { Button, Dialog, Logo, Notice, Status } from "../components/ui.tsx";
import { Terminal } from "../components/Terminal.tsx";

interface Props {
  machines: { data: MachineT[] | undefined; error: string | undefined };
  selected: string | null;
  onSelect: (name: string | null) => void;
  onChanged: () => void;
}

export function MachinesView({ machines, selected, onSelect, onChanged }: Props) {
  const [creating, setCreating] = useState(false);
  const current = machines.data?.find((m) => m.name === selected);
  if (current) return <MachinePage machine={current} onBack={() => onSelect(null)} onDeleted={() => { onSelect(null); onChanged(); }} />;

  return (
    <>
      <div className="toolbar">
        <span className="muted">Machines {machines.data?.length ?? 0}</span>
        <Button variant="solid" onClick={() => setCreating(true)}>New machine</Button>
      </div>
      {machines.error && <Notice tone="error">{machines.error}</Notice>}
      {creating && (
        <Dialog title="New machine" onClose={() => setCreating(false)}>
          <CreateMachine onCreated={() => { setCreating(false); onChanged(); }} />
        </Dialog>
      )}
      <ul className="list">
        {machines.data?.map((m) => (
          <li key={m.name}>
            <button type="button" className="item" onClick={() => onSelect(m.name)}>
              <Logo name={m.provider} />
              <span className="name">{m.name}</span>
              <Status tone={m.state === "ready" ? "ready" : "suspended"} />
            </button>
          </li>
        ))}
      </ul>
      {machines.data?.length === 0 && !creating && <p className="empty">No machines yet.</p>}
    </>
  );
}

function CreateMachine({ onCreated }: { onCreated: () => void }) {
  const [error, setError] = useState<string | undefined>();
  const [provider, setProvider] = useState<string>(SANDBOX_PROVIDERS[0]);
  const sizes = useLoad(() => api.call("GET", "/sandbox-providers", SandboxSizes), []);
  const rule = sizes.data?.find((p) => p.name === provider)?.sizes;

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const body: Record<string, unknown> = { name: String(data.get("name")).trim(), provider };
    // A pair is "cpu-memory" from the list; a range takes two numbers, both or neither (the server says which is missing).
    const pair = String(data.get("pair") ?? "");
    if (pair) [body.cpu, body.memory_gib] = pair.split("-").map(Number);
    for (const key of ["cpu", "memory_gib"]) {
      const value = String(data.get(key) ?? "").trim();
      if (value) body[key] = Number(value);
    }
    try {
      await api.call("POST", "/machines", Machine, body);
      onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <form onSubmit={submit} className="form" autoComplete="off">
      <input name="name" required pattern="[a-z][a-z0-9-]{0,62}" placeholder="name" className="input" />
      <select name="provider" className="input" value={provider} onChange={(e) => setProvider(e.currentTarget.value)}>
        {SANDBOX_PROVIDERS.map((p) => <option key={p} value={p}>{p}</option>)}
      </select>
      <SizeFields rule={rule} />
      <div className="actions"><Button type="submit" variant="solid">Create</Button></div>
      {error && <Notice tone="error">{error}</Notice>}
    </form>
  );
}

/** The size inputs the provider allows: a list of cpu and memory pairs, two ranges, or nothing for a fixed size. */
function SizeFields({ rule }: { rule: Sizes[number]["sizes"] | undefined }) {
  if (!rule) return null;
  if ("pairs" in rule) {
    return (
      <select name="pair" className="input" defaultValue="">
        <option value="">Provider default</option>
        {rule.pairs.map(([cpu, memory]) => <option key={`${cpu}-${memory}`} value={`${cpu}-${memory}`}>{cpu} vCPU · {memory} GB</option>)}
      </select>
    );
  }
  if ("cpu" in rule) {
    return (
      <div className="pair">
        <input name="cpu" type="number" min={rule.cpu[0]} max={rule.cpu[1]} step={1} placeholder={`vCPU ${rule.cpu[0]}–${rule.cpu[1]}`} className="input" />
        <input name="memory_gib" type="number" min={rule.memory[0]} max={rule.memory[1]} step={1} placeholder={`GB ${rule.memory[0]}–${rule.memory[1]}`} className="input" />
      </div>
    );
  }
  return null;
}

function MachinePage({ machine, onBack, onDeleted }: { machine: MachineT; onBack: () => void; onDeleted: () => void }) {
  const settings = useLoad(() => desktopSettings(), []);
  const [opened, setOpened] = useState<{ ade: (typeof ADES)[number]; run: number } | null>(null);
  const [error, setError] = useState<string | undefined>();
  const repo = settings.data?.agentbaseRepo;

  async function remove() {
    try {
      await api.call("DELETE", `/machines/${seg(machine.name)}`, z.null());
      onDeleted();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <>
      <button type="button" className="back" onClick={onBack}>← Machines</button>
      <header className="page-head">
        <Logo name={machine.provider} size={22} />
        <h2>{machine.name}</h2>
        <Status tone={machine.state === "ready" ? "ready" : "suspended"} />
      </header>
      <dl className="facts">
        <dt>Provider</dt>
        <dd>{machine.provider}</dd>
        <dt>Size</dt>
        <dd>{machine.cpu != null && machine.memory_gib != null ? `${machine.cpu} vCPU · ${machine.memory_gib} GB` : "Default"}</dd>
      </dl>
      <h3 className="subhead">ADEs</h3>
      <ul className="list">
        {ADES.map((ade) => (
          <li key={ade.name} className="item static">
            <span className="name">{ade.label}</span>
            <Button disabled={!repo} onClick={() => setOpened({ ade, run: (opened?.run ?? 0) + 1 })}>Open</Button>
          </li>
        ))}
      </ul>
      {!repo && <Notice>Opening an ADE needs ~/.agentbase/desktop.json with the agentbase folder.</Notice>}
      {opened && repo && (
        <Terminal
          key={`${opened.ade.name}-${opened.run}`}
          program={NODE_COMMAND}
          args={[`${repo}/${ADE_MODULE}`, "open", machine.name, "--ade", opened.ade.name]}
          cwd={repo}
          onExit={() => undefined}
        />
      )}
      <div className="actions">
        <Button variant="danger" onClick={remove}>Delete machine</Button>
      </div>
      {error && <Notice tone="error">{error}</Notice>}
    </>
  );
}
