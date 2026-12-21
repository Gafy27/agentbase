// An ADE install or pairing in progress on a machine, or the last one that failed, per machine and ADE (key: `machineId:ade`). It lives in
// memory, as the local server keeps it (src/api/routes.ts adeWork): GET /machines shows an install still running, so a refreshed desktop
// app does not offer a second one. A failure's text is kept until the next attempt.

export type AdeWorkState = { state: "installing" | "failed"; error?: string; since: string };

export const adeWork = new Map<string, AdeWorkState>();

/** The ADE work of one machine, by ADE name, for the machine's view. */
export function adeWorkOf(machineId: string): Record<string, AdeWorkState> {
  return Object.fromEntries([...adeWork].filter(([key]) => key.startsWith(`${machineId}:`)).map(([key, work]) => [key.slice(machineId.length + 1), work]));
}
