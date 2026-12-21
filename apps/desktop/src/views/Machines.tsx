// Machines: the list, one machine's status, creating one, and deleting one. Each ADE (GET /ades, one list for every kind) is opened from a
// machine's page: a paired app is installed and paired here, a terminal ADE is started in a terminal over the same command `apps/ade` runs.

import { useState, type FormEvent } from "react";
import { api, localApi } from "../api/index.ts";
import { ADE_MODULE, NODE_COMMAND } from "../constants.ts";
import { desktopSettings, openExternal } from "../tauri.ts";
import { useLoad } from "../hooks.ts";
import type { Ade, PairAde, TerminalAde } from "../../../../src/contract/ades.ts";
import { NOT_AVAILABLE } from "../../../../src/contract/errors.ts";
import type { Machine as MachineT, MachineCreate } from "../../../../src/contract/machines.ts";
import type { SandboxProvider } from "../../../../src/contract/providers.ts";
import { Button, Dialog, Logo, Notice, Status } from "../components/ui.tsx";
import { Terminal } from "../components/Terminal.tsx";
import { E2bField } from "../components/E2bField.tsx";

interface Props {
  machines: { data: MachineT[] | undefined; error: string | undefined };
  selected: string | null;
  onSelect: (name: string | null) => void;
  onChanged: () => void;
}

export function MachinesView({ machines, selected, onSelect, onChanged }: Props) {
  const [creating, setCreating] = useState(false);
  const [notes, setNotes] = useState<string[]>([]);
  // Reloaded with each machines refresh (App.tsx polls every POLL_MS), so the list fills in when the API comes up after the app.
  const ades = useLoad(() => api.call("GET /ades"), [machines.data]);
  // The desktop version of a paired app is on this computer, which the server in use may not be (the cloud): the local server reports it, and
  // an install sends it. No local server: the paired apps show no version, so they cannot be installed.
  const local = useLoad(() => localApi.call("GET /ades").catch((): Ade[] => []), [machines.data]);
  const listed = ades.data?.map((ade) => (ade.kind === "pair" ? { ...ade, desktop: local.data?.find((l): l is PairAde => l.kind === "pair" && l.name === ade.name)?.desktop ?? null } : ade));
  // A server that does not offer ADEs (the cloud before its ADE routes, src/contract/worker.ts) answers 404 NOT_AVAILABLE: the section is hidden.
  const adesHidden = ades.error === NOT_AVAILABLE;
  const current = machines.data?.find((m) => m.name === selected);
  if (current) {
    return (
      <MachinePage
        machine={current}
        ades={listed}
        adesHidden={adesHidden}
        onBack={() => onSelect(null)}
        onChanged={onChanged}
        onDeleted={(listed) => { setNotes(listed); onSelect(null); onChanged(); }}
      />
    );
  }

  return (
    <>
      <div className="toolbar">
        <span className="muted">Machines {machines.data?.length ?? 0}</span>
        <Button variant="solid" onClick={() => setCreating(true)}>New machine</Button>
      </div>
      {notes.map((note) => <Notice key={note}>{note}</Notice>)}
      {notes.length > 0 && <div className="actions"><Button onClick={() => setNotes([])}>Dismiss</Button></div>}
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
              <Status tone={m.state} />
            </button>
          </li>
        ))}
      </ul>
      {machines.data?.length === 0 && !creating && (
        // The empty state is the one hero-like place in the app, so it takes the purple grain.
        <div className="empty-box">
          <E2bField className="grain" tone="calm" mask="radial-gradient(ellipse 90% 90% at 50% 50%, #000 0%, transparent 85%)" />
          <p>No machines yet.</p>
        </div>
      )}
    </>
  );
}

function CreateMachine({ onCreated }: { onCreated: () => void }) {
  const [error, setError] = useState<string | undefined>();
  const sizes = useLoad(() => api.call("GET /sandbox-providers"), []);
  const names = (sizes.data ?? []).map((p) => p.name);
  const [picked, setProvider] = useState<string>("");
  const provider = picked || names[0] || "";
  const rule = sizes.data?.find((p) => p.name === provider)?.sizes;

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const body: MachineCreate = { name: String(data.get("name")).trim(), provider };
    // A pair is "cpu-memory" from the list; a range takes two numbers, both or neither (the server says which is missing). A fixed size
    // (E2B) shows no size fields, so none is sent.
    const pair = String(data.get("pair") ?? "");
    if (pair) [body.cpu, body.memory_gib] = pair.split("-").map(Number);
    const cpu = String(data.get("cpu") ?? "").trim();
    if (cpu) body.cpu = Number(cpu);
    const memory = String(data.get("memory_gib") ?? "").trim();
    if (memory) body.memory_gib = Number(memory);
    try {
      await api.call("POST /machines", { body });
      onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <form onSubmit={submit} className="form" autoComplete="off">
      <input name="name" required pattern="[a-z][a-z0-9-]{0,62}" placeholder="name" className="input" />
      <div className="picker" role="group" aria-label="Sandbox provider">
        {names.map((p) => (
          <button key={p} type="button" aria-pressed={p === provider} onClick={() => setProvider(p)}>
            <Logo name={p} size={18} color={p === provider} />
            <span>{p}</span>
          </button>
        ))}
      </div>
      <SizeFields rule={rule} />
      <div className="actions"><Button type="submit" variant="solid">Create</Button></div>
      {error && <Notice tone="error">{error}</Notice>}
    </form>
  );
}

/** The size inputs the provider allows: a list of cpu and memory pairs, two ranges, or nothing for a fixed size. */
function SizeFields({ rule }: { rule: SandboxProvider["sizes"] | undefined }) {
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

/** The notes a delete leaves: each service app that still lists the machine, and where to remove it there. */
export function stillListed(machine: MachineT, ades: Ade[] | undefined): string[] {
  return machine.paired_ades.flatMap((name) => {
    const ade = ades?.find((a) => a.name === name);
    return ade?.kind === "pair" ? [`${ade.label} still lists ${machine.name}. In ${ade.label}, open ${ade.removeFrom} and remove it.`] : [];
  });
}

/** What the pairing dialog says: where to paste the link for an ADE that takes it pasted, else that the link opens once on this computer. */
export function pasteHint(pairing: { label: string; pasteInto: string | null }): string {
  return pairing.pasteInto
    ? `In ${pairing.label}, open ${pairing.pasteInto} and paste this link. It gives access to this machine, so keep it to yourself. Pairing again replaces it.`
    : "Open this link on this computer. It works once, then expires.";
}

function MachinePage({ machine, ades, adesHidden, onBack, onChanged, onDeleted }: { machine: MachineT; ades: Ade[] | undefined; adesHidden: boolean; onBack: () => void; onChanged: () => void; onDeleted: (listed: string[]) => void }) {
  const settings = useLoad(() => desktopSettings(), []);
  const [opened, setOpened] = useState<{ ade: TerminalAde; run: number } | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState<string | null>(null);
  // The pairing link is opened in the browser. It is shown here, once, only when the browser cannot be opened with it: it is not stored or logged.
  const [pairing, setPairing] = useState<{ label: string; link: string; pasteInto: string | null } | null>(null);
  const [copied, setCopied] = useState(false);
  const [powering, setPowering] = useState(false);
  const repo = settings.data?.agentbaseRepo;

  async function power(action: "pause" | "resume") {
    setPowering(true);
    try {
      await (action === "pause"
        ? api.call("POST /machines/:id/pause", { params: { id: machine.name } })
        : api.call("POST /machines/:id/resume", { params: { id: machine.name } }));
      setError(undefined);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPowering(false);
    }
  }

  async function remove() {
    const listed = stillListed(machine, ades);
    try {
      await api.call("DELETE /machines/:id", { params: { id: machine.name } });
      onDeleted(listed);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  // Installs or pairs again, then opens the pairing link in the browser. Each link is single-use, so a fresh one is made every time.
  async function pair(kind: "install-ade" | "pair-ade", ade: PairAde) {
    setBusy(`${kind}:${ade.name}`);
    setError(undefined);
    setCopied(false);
    try {
      const reply = await (kind === "install-ade"
        ? api.call("POST /machines/:id/install-ade", { params: { id: machine.name }, body: { ade: ade.name, desktop: ade.desktop ?? undefined } })
        : api.call("POST /machines/:id/pair-ade", { params: { id: machine.name }, body: { ade: ade.name, desktop: ade.desktop ?? undefined } }));
      onChanged();
      if (ade.pasteInto) {
        // An ADE that does not open its own pairing links from the system (Orca) takes the link pasted into its own settings.
        setPairing({ label: ade.label, link: reply.link, pasteInto: ade.pasteInto });
        return;
      }
      try {
        await openExternal(reply.link, [ade.scheme]);
      } catch {
        setPairing({ label: ade.label, link: reply.link, pasteInto: null });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function copy() {
    if (!pairing) return;
    try {
      await navigator.clipboard.writeText(pairing.link);
      setCopied(true);
    } catch {
      setError("The link could not be copied. Select it and copy it by hand.");
    }
  }

  return (
    <>
      <button type="button" className="back" onClick={onBack}>← Machines</button>
      <header className="page-head">
        <Logo name={machine.provider} size={22} />
        <h2>{machine.name}</h2>
        <Status tone={machine.state} />
      </header>
      <dl className="facts">
        <dt>Provider</dt>
        <dd>{machine.provider}</dd>
        <dt>vCPU</dt>
        <dd>{machine.cpu != null ? machine.cpu : "Default"}</dd>
        <dt>RAM</dt>
        <dd>{machine.memory_gib != null ? `${machine.memory_gib} GB` : "Default"}</dd>
      </dl>
      {pairing && (
        <Dialog title={`Pair ${pairing.label}`} onClose={() => setPairing(null)}>
          <p className="muted">{pasteHint(pairing)}</p>
          <div className="actions"><Button variant="solid" onClick={copy}>{copied ? "Copied" : "Copy link"}</Button></div>
        </Dialog>
      )}
      {!adesHidden && <>
      <h3 className="subhead">ADEs</h3>
      <ul className="list">
        {ades?.map((ade) => ade.kind === "terminal" ? (
          <li key={ade.name} className="item static">
            <span className="name">{ade.label}</span>
            <Button disabled={!repo} onClick={() => setOpened({ ade, run: (opened?.run ?? 0) + 1 })}>Open</Button>
          </li>
        ) : (
          <li key={ade.name} className="item static">
            <span className="name">{ade.label}</span>
            {machine.ade_work?.[ade.name]?.state === "installing" ? (
              // The server is still installing it (from this window or an earlier one): no second install, even after a refresh.
              <span className="muted">Installing…</span>
            ) : machine.paired_ades.includes(ade.name) ? (
              <>
                <span className="muted">Paired</span>
                {/* A pasted link is added once in the ADE, which then lists the machine itself: there is nothing to open from here. */}
                {!ade.pasteInto && <Button variant="solid" disabled={!ade.desktop || busy !== null} onClick={() => pair("pair-ade", ade)}>Open</Button>}
                {/* A sandbox that was reset loses the app while the machine still lists the pairing: install it again. */}
                <Button disabled={!ade.desktop || busy !== null} onClick={() => pair("install-ade", ade)}>Install</Button>
              </>
            ) : (
              <>
                <span className="muted">
                  {machine.ade_work?.[ade.name]?.state === "failed"
                    ? `Install failed: ${machine.ade_work[ade.name]?.error ?? "unknown error"}`
                    : ade.desktop ? `Desktop app ${ade.desktop}` : "Not installed"}
                </span>
                <Button disabled={!ade.desktop || busy !== null} onClick={() => pair("install-ade", ade)}>Install</Button>
              </>
            )}
          </li>
        ))}
      </ul>
      </>}
      {!repo && <Notice>Opening an ADE needs desktop.json in the agentbase data folder, with the agentbase source folder.</Notice>}
      {opened && repo && (
        <Terminal
          key={`${opened.ade.name}-${opened.run}`}
          program={NODE_COMMAND}
          args={[`${repo}/${ADE_MODULE}`, "open", machine.name, "--ade", opened.ade.name]}
          cwd={repo}
          title={`${opened.ade.label} · ${machine.name}`}
          onExit={() => undefined}
        />
      )}
      <div className="actions">
        {machine.kind === "sandbox" && (machine.state === "running"
          ? <Button disabled={powering} onClick={() => power("pause")}>Pause</Button>
          : <Button variant="solid" disabled={powering} onClick={() => power("resume")}>Resume</Button>)}
        <Button variant="danger" onClick={remove}>Delete machine</Button>
      </div>
      {error && <Notice tone="error">{error}</Notice>}
    </>
  );
}
