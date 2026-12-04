// Git's push protocol, shared by the connectors that serve git over HTTP (GitHub, Bitbucket). It reads the command list a push starts with,
// decides whether those commands may run (only branches under the agent prefix), and writes the report that tells git why a push was refused.
// Pure functions, so the rules are tested here alone.

export interface PushCommand { old: string; new: string; ref: string }

/** The largest command list a push may carry before its flush. A real one is a few hundred bytes per branch. */
export const COMMAND_LIMIT = 64 * 1024;

/**
 * Reads the command list at the start of a git-receive-pack request: pkt-lines up to a flush. "incomplete" means more bytes
 * are needed; "invalid" means the bytes are not a command list (a compressed body, a signed push, a stray line).
 */
export function pushCommands(buf: Buffer): { commands: PushCommand[]; caps: string } | "incomplete" | "invalid" {
  const commands: PushCommand[] = [];
  let caps = "";
  let at = 0;
  for (;;) {
    if (buf.length - at < 4) return "incomplete";
    const hex = buf.toString("latin1", at, at + 4);
    if (!/^[0-9a-f]{4}$/i.test(hex)) return "invalid";
    const len = parseInt(hex, 16);
    if (len === 0) break; // flush: the commands are over
    if (len < 4) return "invalid";
    if (buf.length - at < len) return "incomplete";
    let line = buf.toString("utf8", at + 4, at + len).replace(/\n$/, "");
    at += len;
    const nul = line.indexOf("\0");
    if (nul >= 0) {
      caps = line.slice(nul + 1); // capabilities ride after the first command
      line = line.slice(0, nul);
    }
    if (line.startsWith("shallow ")) continue;
    const match = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) (\S+)$/i.exec(line);
    if (!match) return "invalid";
    commands.push({ old: match[1]!, new: match[2]!, ref: match[3]! });
  }
  return commands.length > 0 ? { commands, caps } : "invalid";
}

/** One git pkt-line of `payload` (a Buffer): four hex digits of length, counting themselves, then the bytes. */
const pktLine = (payload: Buffer) => Buffer.concat([Buffer.from((payload.length + 4).toString(16).padStart(4, "0")), payload]);

/**
 * The answer git reads for a push the gateway refuses (report-status): each command is rejected with the reason, so git prints it
 * ("! [remote rejected] ... (reason)"). A plain HTTP error would show git only "RPC failed; HTTP 403". With side-band-64k the report
 * travels in band 1, as git expects when that capability was asked for.
 */
export function rejectionReport(commands: PushCommand[], caps: string, message: string): Buffer {
  const lines = [pktLine(Buffer.from("unpack ok\n")), ...commands.map((c) => pktLine(Buffer.from(`ng ${c.ref} ${message}\n`)))];
  const report = Buffer.concat([...lines, Buffer.from("0000")]);
  if (!/\bside-band(-64k)?\b/.test(caps)) return report;
  const size = caps.includes("side-band-64k") ? 65515 : 995;
  const parts: Buffer[] = [];
  for (let at = 0; at < report.length; at += size) parts.push(pktLine(Buffer.concat([Buffer.from([1]), report.subarray(at, at + size)])));
  return Buffer.concat([...parts, Buffer.from("0000")]);
}

/** Every command must update a branch under the agent prefix. Tags, main and any other branch are refused. */
export function pushAllowed(commands: PushCommand[], prefix: string): boolean {
  return commands.length > 0 && commands.every((c) => c.ref.startsWith(`refs/heads/${prefix}`) && c.ref.length > `refs/heads/${prefix}`.length && !c.ref.includes(".."));
}
