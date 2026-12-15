// Chat: start an agent session on a machine and send it turns. Each turn's events stream in from the API and show as a transcript.
// A tool call the agent asks to run can be allowed or denied here. The transcript is kept in this window only.

import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { z } from "zod";
import { api } from "../api/index.ts";
import { seg } from "../api/client.ts";
import { createSseParser } from "../api/sse.ts";
import { AGENTS, type AgentEntry } from "../constants.ts";
import { AgentEvent, SessionStarted, TurnStarted, type Machine } from "../schemas.ts";
import { listenStreams, streamStart } from "../tauri.ts";
import { Button, Notice, PageTitle, Row, Section, Status } from "../components/ui.tsx";

type Entry =
  | { kind: "user"; text: string }
  | { kind: "text"; text: string }
  | { kind: "tool"; id: string; name: string; output?: string; status?: string }
  | { kind: "notice"; text: string; tone?: "error" }
  | { kind: "approval"; request: string; tool: string };

interface Session { id: string; machine: string; agent: AgentEntry }

/** One open event stream: the session it belongs to, and the parser for its bytes. */
interface OpenStream { sessionId: string; parser: ReturnType<typeof createSseParser> }

export function ChatView({ machines }: { machines: Machine[] }) {
  const [session, setSession] = useState<Session | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const lastEvent = useRef(0);
  const streams = useRef(new Map<string, OpenStream>());
  const streamSeq = useRef(0);
  const transcript = useRef<HTMLDivElement>(null);

  const push = (entry: Entry) => setEntries((prev) => [...prev, entry]);
  const notice = (text: string, tone?: "error") => push({ kind: "notice", text, tone });

  /** One stored event: appended to the transcript. An event that does not parse is shown as a notice, not dropped. */
  function apply(event: AgentEvent) {
    lastEvent.current = Math.max(lastEvent.current, event.id);
    switch (event.kind) {
      case "text":
        setEntries((prev) => {
          const last = prev[prev.length - 1];
          return last?.kind === "text" ? [...prev.slice(0, -1), { kind: "text", text: last.text + event.text }] : [...prev, { kind: "text", text: event.text }];
        });
        return;
      case "thinking":
        return;
      case "status":
        return notice(event.status);
      case "tool_start":
        return push({ kind: "tool", id: event.tool_id, name: event.name });
      case "tool_end":
        return setEntries((prev) => prev.map((e) => (e.kind === "tool" && e.id === event.tool_id ? { ...e, output: event.output, status: event.status } : e)));
      case "plan":
        return notice(event.entries.map((p) => `${p.status}: ${p.content}`).join("\n"));
      case "approval_request":
        return push({ kind: "approval", request: event.request, tool: event.tool });
      case "turn_end":
        return notice(`Turn ended: ${event.reason}`);
      case "error":
        return notice(`${event.code}: ${event.message}`, "error");
    }
  }

  /** Each stream's bytes go through its own parser, so a frame split across chunks is read whole. */
  useEffect(() => {
    let unlisten: (() => void)[] = [];
    let live = true;
    void listenStreams({
      onChunk: (chunk, streamId) => {
        const open = streams.current.get(streamId);
        if (!open) return;
        for (const frame of open.parser.push(chunk)) {
          try {
            apply(AgentEvent.parse(JSON.parse(frame.data)));
          } catch {
            notice("An event from the API did not match what the app expects.", "error");
          }
        }
      },
      onEnd: (end) => {
        streams.current.delete(end.streamId);
        if (end.error) notice(`The event stream stopped: ${end.error}`, "error");
        setBusy(false);
      },
    }).then((fns) => {
      if (live) unlisten = fns;
      else fns.forEach((f) => f());
    });
    return () => {
      live = false;
      unlisten.forEach((f) => f());
    };
    // apply reads only setState and refs, so the listeners are set once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    transcript.current?.scrollTo({ top: transcript.current.scrollHeight });
  }, [entries]);

  /** Opens the stream for one turn, from the last event this window has. It ends when the turn does. */
  async function streamTurn(sessionId: string, turn: string) {
    const streamId = `chat-${++streamSeq.current}`;
    streams.current.set(streamId, { sessionId, parser: createSseParser() });
    await streamStart(streamId, `/agent-sessions/${seg(sessionId)}/events?after=${lastEvent.current}&turn=${seg(turn)}`);
  }

  async function start(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const agent = AGENTS.find((a) => a.name === String(data.get("agent")));
    const machine = String(data.get("machine"));
    const repo = String(data.get("repo") ?? "").trim();
    if (!agent || !machine) return setError("Pick a machine and an agent.");
    setError(undefined);
    try {
      const started = await api.call("POST", "/agent-sessions", SessionStarted, { machine, agent: agent.name, ...(repo ? { repo } : {}) });
      lastEvent.current = 0;
      setEntries([]);
      setSession({ id: started.id, machine, agent });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function send(text: string) {
    if (!session || !text.trim() || busy) return;
    setError(undefined);
    push({ kind: "user", text });
    setBusy(true);
    try {
      const turn = await api.call("POST", `/agent-sessions/${seg(session.id)}/turns`, TurnStarted, { text });
      await streamTurn(session.id, turn.turn);
    } catch (err) {
      setBusy(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function answer(request: string, decision: "allow" | "deny") {
    if (!session) return;
    setEntries((prev) => prev.filter((e) => !(e.kind === "approval" && e.request === request)));
    try {
      await api.call("POST", `/agent-sessions/${seg(session.id)}/approvals`, z.null(), { request, decision });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function cancel() {
    if (!session) return;
    await api.call("POST", `/agent-sessions/${seg(session.id)}/cancel`, z.null()).catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }

  async function end() {
    if (!session) return;
    try {
      await api.call("POST", `/agent-sessions/${seg(session.id)}/end`, z.null());
      setSession(null);
      setBusy(false);
      setEntries([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const choices = machines;

  if (!session) {
    return (
      <>
        <PageTitle title="Chat" />
        <Section title="Start a session">
          <form onSubmit={start} className="form" autoComplete="off">
            <Row label="Machine">
              <select name="machine" className="input" required defaultValue={choices[0]?.name ?? ""}>
                {choices.map((m) => <option key={m.name} value={m.name}>{m.name}</option>)}
              </select>
            </Row>
            <Row label="Agent">
              <select name="agent" className="input" defaultValue={AGENTS[0].name}>
                {AGENTS.map((a) => <option key={a.name} value={a.name}>{a.label}</option>)}
              </select>
            </Row>
            <Row label="Repository" hint="Optional URL to work in">
              <input name="repo" className="input" placeholder="https://github.com/owner/repo" />
            </Row>
            <div className="form-actions"><Button type="submit" variant="solid" disabled={choices.length === 0}>Start</Button></div>
          </form>
          {choices.length === 0 && <Row label="No machines yet" hint="Create one on the Machines view first." />}
        </Section>
        {error && <Notice tone="error">{error}</Notice>}
      </>
    );
  }

  return (
    <>
      <PageTitle
        title={`${session.agent.label} on ${session.machine}`}
        action={<span className="row-actions"><Status tone={busy ? "ready" : "idle"}>{busy ? "Working" : "Idle"}</Status><Button onClick={end}>End session</Button></span>}
      />
      {error && <Notice tone="error">{error}</Notice>}
      <div className="transcript" ref={transcript} aria-live="polite">
        {entries.map((e, i) => <EntryView key={i} entry={e} onAnswer={answer} />)}
      </div>
      <Composer busy={busy} onSend={send} onCancel={cancel} />
    </>
  );
}

function EntryView({ entry, onAnswer }: { entry: Entry; onAnswer: (request: string, decision: "allow" | "deny") => void }) {
  switch (entry.kind) {
    case "user":
      return <div className="bubble user">{entry.text}</div>;
    case "text":
      return <div className="bubble agent">{entry.text}</div>;
    case "tool":
      return <div className="tool">{entry.name}{entry.status ? ` · ${entry.status}` : " · running"}{entry.output ? <pre>{entry.output}</pre> : null}</div>;
    case "approval":
      return (
        <div className="approval">
          <span>{entry.tool} needs approval</span>
          <span className="row-actions">
            <Button onClick={() => onAnswer(entry.request, "deny")}>Deny</Button>
            <Button variant="solid" onClick={() => onAnswer(entry.request, "allow")}>Allow</Button>
          </span>
        </div>
      );
    case "notice":
      return <div className={`notice-line ${entry.tone === "error" ? "bad" : ""}`}>{entry.text}</div>;
  }
}

function Composer({ busy, onSend, onCancel }: { busy: boolean; onSend: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = useState("");
  const submit = () => {
    const message = text;
    setText("");
    onSend(message);
  };
  const keys = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };
  return (
    <div className="composer">
      <textarea className="input" rows={2} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={keys} placeholder="Ask the agent…" disabled={busy} />
      <div className="form-actions">
        {busy ? <Button onClick={onCancel}>Stop</Button> : <Button variant="solid" onClick={submit} disabled={!text.trim()}>Send</Button>}
      </div>
    </div>
  );
}
