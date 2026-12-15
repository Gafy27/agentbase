// Open a machine in an ADE. Herdr runs in a terminal here: the agentbase ADE module installs it in the machine and starts it, the same
// steps `apps/ade` runs in a terminal. T3 Code connects through the ACP adapter instead, so this shows the command and profile to add.

import { useState } from "react";
import { ACP_PROFILE, ADES, CLI_COMMAND, NODE_COMMAND, ADE_MODULE } from "../constants.ts";
import { desktopSettings } from "../tauri.ts";
import { useLoad } from "../hooks.ts";
import type { Machine } from "../schemas.ts";
import { Button, Notice, PageTitle, Row, Section } from "../components/ui.tsx";
import { Terminal } from "../components/Terminal.tsx";

type Ade = (typeof ADES)[number];
interface Opened { machine: string; ade: Ade; run: number }

export function AdesView({ machines }: { machines: Machine[] }) {
  const settings = useLoad(() => desktopSettings(), []);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [acp, setAcp] = useState<string | null>(null);
  const repo = settings.data?.agentbaseRepo;

  return (
    <>
      <PageTitle title="ADEs" />
      <p className="lede">Open a machine in an agent development environment. Each ADE opens on the machine you pick.</p>
      {settings.error && <Notice tone="error">{settings.error}</Notice>}
      {settings.data === null && (
        <Notice>
          Herdr needs the agentbase source folder. Add <code>{`{"agentbaseRepo": "/path/to/agentbase"}`}</code> to desktop.json in your agentbase data folder.
        </Notice>
      )}
      {machines.length === 0 && <Notice>Create a machine first.</Notice>}
      {machines.map((m) => (
        <Section key={m.name} title={m.name}>
          {ADES.map((ade) => (
            <Row key={ade.name} label={ade.label} hint={ade.kind === "acp" ? "Through the ACP adapter" : undefined}>
              <Button
                disabled={ade.kind === "terminal" && !repo}
                onClick={() => (ade.kind === "acp" ? setAcp(m.name) : setOpened({ machine: m.name, ade, run: (opened?.run ?? 0) + 1 }))}
              >
                Open
              </Button>
            </Row>
          ))}
        </Section>
      ))}
      {acp && <AcpCard machine={acp} />}
      {opened && repo && (
        <Section title={`${opened.ade.label} on ${opened.machine}`}>
          <Terminal
            key={opened.run}
            program={NODE_COMMAND}
            args={[`${repo}/${ADE_MODULE}`, "open", opened.machine, "--ade", opened.ade.name]}
            cwd={repo}
            onExit={() => undefined}
          />
        </Section>
      )}
    </>
  );
}

/** The card to add in T3 Code (docs/acp-clients.md): one row per argument, no shell, and the profile the adapter uses. */
function AcpCard({ machine }: { machine: string }) {
  const rows: [string, string][] = [
    ["Executable", CLI_COMMAND],
    ["Argument 1", "acp"],
    ["Argument 2", "--machine"],
    ["Argument 3", machine],
    ["Argument 4", "--client"],
    ["Argument 5", ACP_PROFILE.id],
    ["Argument 6", "--permissions"],
    ["Argument 7", ACP_PROFILE.permissions],
  ];
  return (
    <Section title={`T3 Code card for ${machine}`}>
      {rows.map(([label, value]) => <Row key={label} label={label}><code>{value}</code></Row>)}
      <Row label="Profile" hint="Selected by --client">{ACP_PROFILE.id}</Row>
    </Section>
  );
}
