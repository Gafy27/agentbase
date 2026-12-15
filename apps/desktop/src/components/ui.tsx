// The look the app shares: dark panels, a small muted title above each group of rows, hairline-separated rows with the label on the
// left and its value or button on the right, and outlined buttons. Every view is built from these.

import type { ButtonHTMLAttributes, ReactNode } from "react";

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="section">
      <h2 className="section-title">{title}</h2>
      <div className="card">{children}</div>
    </section>
  );
}

export function Row({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children?: ReactNode }) {
  return (
    <div className="row">
      <div className="row-label">
        <span>{label}</span>
        {hint && <span className="row-hint">{hint}</span>}
      </div>
      {children !== undefined && <div className="row-value">{children}</div>}
    </div>
  );
}

export type Tone = "ready" | "suspended" | "ok" | "idle" | "bad";

const TONE_TEXT: Record<Tone, string> = { ready: "Ready", suspended: "Paused", ok: "Signed in", idle: "Not connected", bad: "Broken" };

/** A status word with its dot. The word defaults to the tone's; a view can give its own. */
export function Status({ tone, children }: { tone: Tone; children?: ReactNode }) {
  return (
    <span className={`status status-${tone}`}>
      <span className="dot" aria-hidden="true" />
      {children ?? TONE_TEXT[tone]}
    </span>
  );
}

export function Button({ variant = "outline", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "outline" | "solid" | "danger" }) {
  return <button type="button" {...props} className={`btn btn-${variant} ${props.className ?? ""}`.trim()} />;
}

export function Notice({ tone = "info", children }: { tone?: "info" | "error"; children: ReactNode }) {
  return <div className={`notice notice-${tone}`} role={tone === "error" ? "alert" : "status"}>{children}</div>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

export function PageTitle({ title, action }: { title: string; action?: ReactNode }) {
  return (
    <header className="page-title">
      <h1>{title}</h1>
      {action}
    </header>
  );
}
