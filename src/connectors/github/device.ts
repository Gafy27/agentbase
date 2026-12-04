// GitHub's device flow (P12.1 D5): the code a person enters, the poll that waits for their authorization, and the installations of the
// App they can reach. The user token is used for those reads and then dropped; it is never stored.

import { z } from "zod";
import { type Choice, type Device, type Option, ConnectorRefused, type Send } from "../../gateway/definition.ts";
import { GitHubRefused, headers, Installation, RepositoryRef, USER_AGENT_HEADER } from "./app.ts";

const DeviceStart = z.object({
  device_code: z.string(), user_code: z.string(), verification_uri: z.string(), interval: z.number().int(), expires_in: z.number().int(),
});
type DeviceStart = z.output<typeof DeviceStart>;

interface ReachableInstallation { id: number; account: string; repositories: RepositoryRef[] }

/** The App's public identity and the two addresses a device flow talks to. */
interface DeviceSide { clientId: string; appId: string; slug: string; web: string; api: string }

const JSON_HEADERS = { accept: "application/json", "content-type": "application/json", ...USER_AGENT_HEADER };

async function startCode(side: DeviceSide, send: Send): Promise<DeviceStart> {
  const res = await send(new URL("/login/device/code", side.web), { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ client_id: side.clientId }) });
  if (!res.ok) throw new GitHubRefused(`GitHub refused the device code request (${res.status})`);
  return DeviceStart.parse(await res.json());
}

/** One poll. `token` is the user token once the person has authorized; `pending` means ask again. Other answers throw. */
async function pollCode(side: DeviceSide, send: Send, deviceCode: string): Promise<{ token: string } | { pending: true }> {
  const res = await send(new URL("/login/oauth/access_token", side.web), {
    method: "POST", headers: JSON_HEADERS,
    body: JSON.stringify({ client_id: side.clientId, device_code: deviceCode, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }),
  });
  const answer = z.object({ access_token: z.string().optional(), error: z.string().optional() }).parse(await res.json());
  if (answer.access_token) return { token: answer.access_token };
  if (answer.error === "authorization_pending" || answer.error === "slow_down") return { pending: true };
  throw new GitHubRefused(`GitHub did not complete the sign-in: ${answer.error ?? res.status}`);
}

/** Lists the App's installations this user token can reach, with the repositories of each. Only the App's own installations count. */
async function reachable(side: DeviceSide, send: Send, userToken: string): Promise<ReachableInstallation[]> {
  const list = await send(new URL("/user/installations?per_page=100", side.api), { headers: headers(userToken) });
  if (!list.ok) throw new GitHubRefused(`GitHub would not list installations (${list.status})`);
  const mine = z.object({ installations: z.array(Installation) }).parse(await list.json()).installations.filter((i) => String(i.app_id) === side.appId);
  return Promise.all(mine.map(async (i) => {
    const repos = await send(new URL(`/user/installations/${i.id}/repositories?per_page=100`, side.api), { headers: headers(userToken) });
    if (!repos.ok) throw new GitHubRefused(`GitHub would not list repositories of installation ${i.id} (${repos.status})`);
    return { id: i.id, account: i.account.login, repositories: z.object({ repositories: z.array(RepositoryRef) }).parse(await repos.json()).repositories };
  }));
}

const Flow = z.object({ device: DeviceStart.optional(), installations: z.array(z.object({
  id: z.number(), account: z.string(), repositories: z.array(RepositoryRef),
})).optional() });

/** The device flow for the API: the code is shown; once authorized, the installations are the options; the choice is saved as a scope. */
export function deviceFlow(side: DeviceSide): Device {
  const installUrl = `${side.web}/apps/${side.slug}/installations/new`;
  return {
    async start(send) {
      const device = await startCode(side, send);
      return {
        public: { user_code: device.user_code, verification_uri: device.verification_uri, interval: device.interval, install_url: installUrl },
        state: { device }, lifetime_ms: device.expires_in * 1000,
      };
    },
    async poll(raw, send) {
      const state = Flow.parse(raw);
      if (!state.installations) {
        const answer = await pollCode(side, send, state.device!.device_code);
        if ("pending" in answer) return { ready: false };
        const installations = await reachable(side, send, answer.token);
        return ready(installations, { installations }, installUrl);
      }
      return ready(state.installations as ReachableInstallation[], state, installUrl);
    },
    async finish(raw, choice: Choice) {
      const state = Flow.parse(raw);
      const chosen = state.installations?.find((i) => i.id === choice.group);
      const picked = chosen?.repositories.filter((r) => choice.items.includes(r.id)) ?? [];
      if (!chosen || picked.length === 0) throw new ConnectorRefused(404, "that installation or repository is not one you can reach");
      return { account: chosen.account, details: { installation_id: chosen.id, repositories: picked }, access: choice.access };
    },
  };
}

/** The installations as the options a person chooses from, and the access they may pick. */
function ready(installations: ReachableInstallation[], state: unknown, note: string) {
  const options: Option[] = installations.map((i) => ({ id: i.id, name: i.account, items: i.repositories.map((r) => ({ id: r.id, name: r.full_name })) }));
  return { ready: true as const, options, access: ["read", "write"], note, state };
}

