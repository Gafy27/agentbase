// The few pieces every view uses: a status word with its dot, a button, a notice, and a provider or agent logo.

import { useEffect, type ButtonHTMLAttributes, type ReactNode } from "react";

/**
 * The logo of each agent, repository connector and sandbox provider, by the name the API uses: the file in assets/logos named after it
 * (claude-code.svg for claude-code). A new provider's logo is one file there; a name without a logo shows none.
 */
const LOGOS: Record<string, string> = Object.fromEntries(
  Object.entries(import.meta.glob<string>("../assets/logos/*.{svg,png}", { eager: true, import: "default" })).map(([path, url]) => [
    path.slice(path.lastIndexOf("/") + 1).replace(/\.[^.]+$/, ""),
    url,
  ]),
);

/** A logo in gray by default; `color` keeps its own colors (the agents', in the sign-in list); `tile` sets it on a white square. */
export function Logo({ name, size = 18, color = false, tile = false }: { name: string; size?: number; color?: boolean; tile?: boolean }) {
  const src = LOGOS[name];
  const className = ["logo", color && "logo-color", tile && "logo-tile"].filter(Boolean).join(" ");
  return src ? <img src={src} alt="" width={size} height={size} className={className} /> : null;
}

export type Tone = "ready" | "running" | "paused" | "ok" | "connected" | "idle" | "bad";

const TONE_TEXT: Record<Tone, string> = { ready: "Ready", running: "Running", paused: "Paused", ok: "Signed in", connected: "Connected", idle: "Not connected", bad: "Broken" };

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
