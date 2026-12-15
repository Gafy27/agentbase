// The API's state, where its config came from, and each machine's state. The token is only reported as found or missing.

import { connectionInfo } from "../tauri.ts";
import { useLoad } from "../hooks.ts";
import type { Machine } from "../schemas.ts";
import { PageTitle, Row, Section, Status as Dot } from "../components/ui.tsx";

export function StatusView({ apiState, machines }: { apiState: "checking" | "connected" | "unreachable"; machines: Machine[] }) {
  const info = useLoad(() => connectionInfo(), []);
  return (
    <>
      <PageTitle title="Status" />
      <Section title="API">
        <Row label="State">
          <Dot tone={apiState === "connected" ? "ok" : apiState === "unreachable" ? "bad" : "idle"}>
            {apiState === "connected" ? "Reachable" : apiState === "unreachable" ? "Unreachable" : "Checking"}
          </Dot>
        </Row>
        <Row label="Address">{info.data?.url ?? "…"}</Row>
        <Row label="Token" hint={info.data?.configPath}>{info.data ? (info.data.tokenFound ? "Found" : "Missing: run agentbase init") : "…"}</Row>
      </Section>
      <Section title="Machines">
        {machines.length === 0 && <Row label="None" />}
        {machines.map((m) => (
          <Row key={m.name} label={m.name} hint={m.provider}>
            <Dot tone={m.state === "ready" ? "ready" : "suspended"} />
          </Row>
        ))}
      </Section>
    </>
  );
}
