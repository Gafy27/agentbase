// Boat's ssh path (the `ssh` attach category, src/sandbox/attach.ts). Boat has no certificate authority for it: its sshKey call authorizes the
// CLI's own public key on the running sandbox, and the reply names where to connect and the host key to pin.

import type { SshKeyResponse } from "@boatdev/sdk";
import type { SshCredentials } from "../../sandbox/attach.ts";

const DEFAULT_SSH = 22; // the port ssh listens on when a host names none
/** An OpenSSH public host key: its type, then the base64 key (the line ssh-keyscan prints, without the host). */
const HOST_KEY = /^ssh-[a-z0-9@.-]+ [A-Za-z0-9+/]+={0,2}$/;

/**
 * The credentials for a reply to sshKey. `sshEndpoint` (a host:port forward) is used when the sandbox has no public IPv4 of its own; else
 * `machineIp` on port 22. The host key is pinned as a known_hosts line, bracketed with its port when that is not 22.
 */
export function boatSshCredentials(reply: SshKeyResponse): SshCredentials {
  if (!reply.sshUser) throw new Error("boat did not name the user to ssh as");
  if (!reply.hostKey || !HOST_KEY.test(reply.hostKey)) throw new Error("boat did not return the sandbox's ssh host key in OpenSSH form");
  const forward = reply.sshEndpoint ? /^(.+):(\d+)$/.exec(reply.sshEndpoint) : null;
  const host = forward ? forward[1]! : reply.machineIp;
  const port = forward ? Number(forward[2]) : DEFAULT_SSH;
  if (!host) throw new Error("boat did not return an address to ssh to");
  const pinned = port === DEFAULT_SSH ? host : `[${host}]:${port}`;
  return { host, port, username: reply.sshUser, knownHostsLine: `${pinned} ${reply.hostKey}` };
}
