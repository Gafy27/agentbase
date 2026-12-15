// The few pieces every view uses: a status word with its dot, a button, a notice, and a provider or agent logo.

import { useEffect, type ButtonHTMLAttributes, type ReactNode } from "react";
import claudeCode from "../assets/logos/claude-code.svg";
import codex from "../assets/logos/codex.svg";
import github from "../assets/logos/github.svg";
import gitlab from "../assets/logos/gitlab.svg";
import bitbucket from "../assets/logos/bitbucket.svg";
import grok from "../assets/logos/grok.svg";
import e2b from "../assets/logos/e2b.png";
import daytona from "../assets/logos/daytona.png";
import freestyle from "../assets/logos/freestyle.png";
import instabox from "../assets/logos/instabox.svg";
import vercel from "../assets/logos/vercel.svg";

/** The logo of each agent, repository connector and sandbox provider, by the name the API uses. A name without a logo shows none. */
const LOGOS: Record<string, string> = {
  "claude-code": claudeCode,
  codex,
  grok,
  github,
  gitlab,
  bitbucket,
  e2b,
  daytona,
  freestyle,
  instabox,
  vercel,
};

export function Logo({ name, size = 18 }: { name: string; size?: number }) {
  const src = LOGOS[name];
  return src ? <img src={src} alt="" width={size} height={size} className="logo" /> : null;
}

export type Tone = "ready" | "running" | "paused" | "ok" | "idle" | "bad";

const TONE_TEXT: Record<Tone, string> = { ready: "Ready", running: "Running", paused: "Paused", ok: "Signed in", idle: "Not connected", bad: "Broken" };

/** A status word with its dot. */
export function Status({ tone }: { tone: Tone }) {
  return (
    <span className={`status status-${tone}`}>
      <span className="dot" aria-hidden="true" />
      {TONE_TEXT[tone]}
    </span>
  );
}

export function Button({ variant = "outline", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "outline" | "solid" | "danger" }) {
  return <button type="button" {...props} className={`btn btn-${variant} ${props.className ?? ""}`.trim()} />;
}

export function Notice({ tone = "info", children }: { tone?: "info" | "error"; children: ReactNode }) {
  return <div className={`notice notice-${tone}`} role={tone === "error" ? "alert" : "status"}>{children}</div>;
}

/** A window over the app for a form: it opens on the screen, so a token or key is typed there, not in the list. Escape or a click outside closes it. */
export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dialog" role="dialog" aria-modal="true" aria-label={title}>
        <header className="dialog-head">
          <h3>{title}</h3>
          <button type="button" className="close" onClick={onClose} aria-label="Close">×</button>
        </header>
        {children}
      </div>
    </div>
  );
}
