// Sandboxes and machines: the list, a machine's power and size, its sessions, and creating or deleting one.

import { useState, type FormEvent } from "react";
import { api } from "../api/index.ts";
import { seg } from "../api/client.ts";
import { MACHINE_PROVIDERS, DEVICE_PROVIDER } from "../constants.ts";
import { useLoad } from "../hooks.ts";
import { z } from "zod";
import { AgentSessions, DeviceMade, Machine } from "../schemas.ts";
import { Button, Empty, Notice, PageTitle, Row, Section, Status } from "../components/ui.tsx";

export function MachinesView({ machines, selected, onSelect, onChanged }: {
  machines: { data: Machine[] | undefined; error: string | undefined };
  selected: string | null;
  onSelect: (name: string | null) => void;
  onChanged: () => void;
}) {
  const [creating, setCreating] = useState(false);
  const current = machines.data?.find((m) => m.name === selected) ?? null;
  return (
    <>
      <PageTitle title="Machines" action={<Button onClick={() => setCreating((c) => !c)}>{creating ? "Cancel" : "New machine"}</Button>} />
      {machines.error && <Notice tone="error">{machines.error}</Notice>}
      {creating && <CreateMachine onCreated={() => { setCreating(false); onChanged(); }} />}
      {machines.data && machines.data.length === 0 && !creating && <Empty>No machines yet. Create one to start a session.</Empty>}
      {machines.data && machines.data.length > 0 && (
        <Section title="All machines">
          {machines.data.map((m) => (
            <Row key={m.name} label={m.name} hint={m.provider}>
              <button type="button" className="link" onClick={() => onSelect(m.name)} aria-current={m.name === selected}>
                <Status tone={m.state === "ready" ? "ready" : "suspended"} />
              </button>
            </Row>
          ))}
        </Section>
      )}
      {current && <MachineDetail machine={current} onDeleted={() => { onSelect(null); onChanged(); }} />}
    </>
  );
}

function CreateMachine({ onCreated }: { onCreated: () => void }) {
  const [error, setError] = useState<string | undefined>();
  const [device, setDevice] = useState<string | undefined>();
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    const provider = String(data.get("provider"));
    const sizes = (key: string) => (String(data.get(key) ?? "").trim() === "" ? undefined : Number(data.get(key)));
    const body = { name: String(data.get("name")).trim(), provider, cpu: sizes("cpu"), memory_gib: sizes("memory_gib") };
    try {
      if (provider === DEVICE_PROVIDER) {
        const made = await api.call("POST", "/machines", DeviceMade, { name: body.name, provider });
        setDevice(made.token);
      } else {
        await api.call("POST", "/machines", Machine, body);
        onCreated();
      }
      setError(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }
  return (
    <Section title="New machine">
      <form onSubmit={submit} className="form" autoComplete="off">
        <Row label="Name" hint="Lowercase letters, digits and dashes">
          <input name="name" required pattern="[a-z][a-z0-9-]{0,62}" className="input" />
        </Row>
        <Row label="Provider">
          <select name="provider" className="input" defaultValue={MACHINE_PROVIDERS[0]}>
            {MACHINE_PROVIDERS.map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
        </Row>
        <Row label="vCPU" hint="Left empty, the provider's default">
          <input name="cpu" type="number" min="1" step="1" className="input narrow" />
        </Row>
        <Row label="Memory (GiB)">
          <input name="memory_gib" type="number" min="1" step="1" className="input narrow" />
        </Row>
        <div className="form-actions"><Button type="submit" variant="solid">Create</Button></div>
      </form>
      {error && <Notice tone="error">{error}</Notice>}
      {device && <Notice>Device token, shown once. Run it on that computer: <code>agentbase daemon --token {device}</code></Notice>}
    </Section>
  );
}

function MachineDetail({ machine, onDeleted }: { machine: Machine; onDeleted: () => void }) {
  const sessions = useLoad(() => api.call("GET", `/machines/${seg(machine.name)}/sessions`, AgentSessions), [machine.name]);
  const [error, setError] = useState<string | undefined>();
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
      <Section title="Power">
        <Row label="Status"><Status tone={machine.state === "ready" ? "ready" : "suspended"} /></Row>
        <Row label="Provider">{machine.provider}</Row>
        <Row label="Size">{machine.cpu != null && machine.memory_gib != null ? `${machine.cpu} vCPU / ${machine.memory_gib} GB` : "Provider default"}</Row>
        <Row label="Start, pause and resume" hint="Not in the API yet. A session starts the machine when it is used." />
      </Section>
      <Section title="Sessions">
        {sessions.error && <Notice tone="error">{sessions.error}</Notice>}
        {sessions.data?.length === 0 && <Row label="No sessions yet" />}
        {sessions.data?.map((s) => <Row key={s.id} label={s.agent} hint={s.repo ?? "no repository"}>{new Date(s.created_at).toLocaleString()}</Row>)}
      </Section>
      <Section title="Danger">
        <Row label="Delete this machine" hint="Ends its sessions and destroys its sandbox">
          <Button variant="danger" onClick={remove}>Delete</Button>
        </Row>
        {error && <Notice tone="error">{error}</Notice>}
      </Section>
    </>
  );
}
