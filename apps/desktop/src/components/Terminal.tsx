// A terminal in the window: a program runs in a pseudo-terminal in the shell, and its output shows here. Keys typed here go to it.
// The id is chosen here, so the output listener is in place before the program starts.

import { useEffect, useRef } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { listenPty, ptyClose, ptyOpen, ptyResize, ptyWrite, type PtyHandlers } from "../tauri.ts";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { TERMINAL_SIZE } from "../constants.ts";

interface Props {
  program: string;
  args: string[];
  cwd?: string;
  /** The command shown in the window's title bar. */
  title?: string;
  onExit: (code: number | null) => void;
}

const newId = (): number => Math.floor(Math.random() * 0x7fffffff) + 1;

export function Terminal({ program, args, cwd, title = program, onExit }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const exitRef = useRef(onExit);
  exitRef.current = onExit;

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const term = new XTerm({
      convertEol: true,
      cursorBlink: true,
      fontFamily: '"Noto Sans Mono", ui-monospace, monospace',
      fontSize: 12,
      lineHeight: 1.55,
      scrollback: 5000,
      theme: { background: "#0a0a0a", foreground: "#d4d4d4", cursor: "#8c8ef6", selectionBackground: "#4b4ee9" },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    fit.fit();
    const id = newId();
    const encoder = new TextEncoder();
    let live = true;
    let unlisten: UnlistenFn[] = [];
    const typed = term.onData((text) => void ptyWrite(id, encoder.encode(text)).catch(() => undefined));
    const resized = () => {
      fit.fit();
      void ptyResize(id, term.cols, term.rows).catch(() => undefined);
    };
    window.addEventListener("resize", resized);

    const handlers: PtyHandlers = {
      onData: (pid, data) => {
        if (pid === id) term.write(data);
      },
      onExit: (pid, code) => {
        if (pid === id && live) exitRef.current(code);
      },
    };
    void (async () => {
      const fns = await listenPty(handlers);
      if (!live) return fns.forEach((f) => f());
      unlisten = fns;
      try {
        await ptyOpen({ id, program, args, cwd, cols: TERMINAL_SIZE.cols, rows: TERMINAL_SIZE.rows });
        if (!live) void ptyClose(id).catch(() => undefined);
      } catch (err) {
        term.writeln(err instanceof Error ? err.message : String(err));
      }
    })();

    return () => {
      live = false;
      typed.dispose();
      window.removeEventListener("resize", resized);
      unlisten.forEach((f) => f());
      void ptyClose(id).catch(() => undefined);
      term.dispose();
    };
  }, []);

  return (
    <div className="term-window">
      <div className="term-bar">
        <span className="sigil" aria-hidden="true">$</span>
        <span className="term-title">{title}</span>
      </div>
      <div ref={host} className="terminal" />
    </div>
  );
}
