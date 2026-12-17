// What the window shows when the page itself fails: a render error would otherwise unmount the whole app and leave the window blank, with
// no way back but quitting from the menu bar. This keeps the error on screen, writes it to the shell's log, and offers a reload.

import { Component, type ErrorInfo, type ReactNode } from "react";
import { logError } from "../tauri.ts";
import { Button, Notice } from "./ui.tsx";

/** The text logged for an error: its message and stack, and the component stack when React gives one. */
export function describe(error: unknown, componentStack?: string | null): string {
  const base = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
  return componentStack ? `${base}\ncomponents:${componentStack}` : base;
}

/** Logs every error the page does not catch, including rejected promises, so a crash leaves a record even when nothing on screen breaks. */
export function logUncaught(): void {
  window.addEventListener("error", (e) => void logError(`uncaught: ${describe(e.error ?? e.message)}`));
  window.addEventListener("unhandledrejection", (e) => void logError(`unhandled rejection: ${describe(e.reason)}`));
}

export class CrashGuard extends Component<{ children: ReactNode }, { error: unknown }> {
  override state: { error: unknown } = { error: undefined };

  static getDerivedStateFromError(error: unknown) {
    return { error: error ?? new Error("unknown error") };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    void logError(`render: ${describe(error, info.componentStack)}`);
  }

  override render() {
    if (this.state.error === undefined) return this.props.children;
    const message = this.state.error instanceof Error ? this.state.error.message : String(this.state.error);
    return (
      <div className="app crash">
        <Notice tone="error">The window hit an error: {message}</Notice>
        <p className="crash-hint">It is in desktop.log in your agentbase folder. Reloading keeps your sandboxes as they are.</p>
        <Button variant="solid" onClick={() => window.location.reload()}>Reload</Button>
      </div>
    );
  }
}
