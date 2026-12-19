// E2B. CPU and memory are fixed per template build, so a sized spec names a template variant of its image.
// Pausing keeps memory; every exec renews the timeout, so auto-pause fires only after the server stops polling.

import { GuestUnresponsiveError, NotFoundError, Sandbox, Template } from "e2b";
import type { Config } from "../../config.ts";
import { imageName, MIB_PER_GIB, sizedImage, TAG, type Driver } from "../adapter.ts";
import { PortAddress } from "../port.ts";
import { dockerfileText } from "../provision.ts";
import { quote } from "../shell.ts";

// The process supervisor's loop (src/ades/core.ts, `$HOME/.local/share/<name>-agentbase/run`). systemd is not on this image.
const SERVICE_WATCH = [
  "while true; do",
  '  for run in "$HOME"/.local/share/*-agentbase/run; do',
  '    [ -f "$run" ] || continue',
  '    dir=$(dirname "$run")',
  '    pid=$(cat "$dir/pid" 2>/dev/null || true)',
  '    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then continue; fi',
  '    mkdir "$dir/starting" 2>/dev/null || continue',
  '    sh "$run" >>"$dir/log" 2>&1 &',
  '    echo $! > "$dir/pid"',
  '    rmdir "$dir/starting"',
  "  done",
  "  sleep 5",
  "done",
].join("\n");

const SERVICE_READY = [
  "for _ in $(seq 30); do",
  "  missing=0; found=0",
  '  for run in "$HOME"/.local/share/*-agentbase/run; do',
  '    [ -f "$run" ] || continue',
  "    found=1",
  '    dir=$(dirname "$run"); port=$(cat "$dir/port" 2>/dev/null || true)',
  '    curl -sf -o /dev/null "http://127.0.0.1:${port}/" || missing=1',
  "  done",
  '[ "$found" = 0 ] || [ "$missing" = 0 ] && exit 0',
  "  sleep 1",
  "done",
  "exit 1",
].join("\n");

/** every call takes the key the server opened for it; nothing is read from the environment. */
export function e2bDriver(cfg: Config, apiKey: string, base: string): Driver {
  const timeoutMs = cfg.timeouts.safetyNetMinutes * 60_000;
  // A sandbox paused while its guest agent was not responding cannot come back with its memory (the SDK's GuestUnresponsiveError). The
  // only way back is a cold boot from its disk, so that is what happens then: the processes in memory are gone, the files are kept.
  const limit = cfg.timeouts.providerCallSeconds * 1000;
  const call = { requestTimeoutMs: limit, timeoutMs: limit };
  // A cold boot drops every process. The files stay, so the loop beside them (`$dir/run`, written at install) is started again here, as a
  // background command with no timeout. A pause that kept its memory still has the process; the pid check leaves it alone.
  const connect = async (id: string) => {
    const sandbox = await Sandbox.connect(id, { apiKey, timeoutMs }).catch((err) =>
      err instanceof GuestUnresponsiveError ? Sandbox.connect(id, { apiKey, timeoutMs, onResume: "reboot" }) : Promise.reject(err),
    );
    const listed = await sandbox.commands.run(
      `for run in "$HOME"/.local/share/*-agentbase/run; do [ -f "$run" ] || continue; echo "$run"; done`,
      call,
    );
    for (const run of listed.stdout.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("/"))) {
      const dir = quote(run.slice(0, -"/run".length));
      const state = await sandbox.commands.run(
        `pid=$(cat ${dir}/pid 2>/dev/null || true); if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then echo up; else echo down; fi`,
        call,
      );
      if (state.stdout.includes("up")) continue;
      const claim = await sandbox.commands.run(`mkdir ${dir}/starting 2>/dev/null && echo claimed || echo busy`, call);
      if (claim.stdout.includes("claimed")) {
        const handle = await sandbox.commands.run(`sh ${quote(run)} >>${dir}/log 2>&1`, {
          background: true,
          timeoutMs: 0,
          retainOutput: false,
          requestTimeoutMs: limit,
        });
        await sandbox.commands.run(`echo ${handle.pid} > ${dir}/pid; rmdir ${dir}/starting`, call);
      }
      const port = (await sandbox.commands.run(`cat ${dir}/port 2>/dev/null || true`, call)).stdout.trim();
      if (/^\d+$/.test(port)) {
        await sandbox.commands.run(
          // A start after a cold boot can take over 30 s, so the wait is 90 s (inside the provider call's limit). When it gives up, the
          // service's log tail goes to stderr, so the install error says why instead of only "exit status 1".
          `for _ in $(seq 90); do curl -sf -o /dev/null http://127.0.0.1:${port}/ && exit 0; sleep 1; done; ` +
            `echo "the service on port ${port} did not answer in 90 s; PATH=$PATH" >&2; ls -l /usr/local/bin >&2 2>/dev/null; ` +
            `echo "log tail:" >&2; tail -n 40 ${dir}/log >&2 2>/dev/null; exit 1`,
          call,
        );
      }
    }
    return sandbox;
  };
  return {
    sizedImages: true,
    async hasImage(name) {
      return Template.exists(name, { apiKey });
    },
    async buildImage(name, _steps, log, size) {
      // Built from the same Dockerfile the other providers take their RUN steps from, so the template holds the same tools.
      // A sized template fixes the CPU and memory its sandboxes get; the base template takes the SDK's defaults.
      // No systemd on this image. The start command brings a process-supervised service back after a cold boot (a pause
      // that kept no memory). It stays running so the loop it starts is not reaped, and it claims `$dir/starting` so a
      // connect does not start a second copy.
      const template = Template().fromDockerfile(dockerfileText(cfg.image.args)).setStartCmd(SERVICE_WATCH, SERVICE_READY);
      await Template.build(template, name, {
        apiKey,
        onBuildLogs: (entry) => log(entry.message),
        ...(size && { cpuCount: size.cpu, memoryMB: size.memory_gib * MIB_PER_GIB }),
      });
    },
    async create(spec, tag) {
      const image = sizedImage(spec, base)?.name ?? imageName(spec, base);
      const box = await Sandbox.create(image, {
        apiKey,
        metadata: { [TAG]: tag },
        timeoutMs,
        lifecycle: { onTimeout: "pause" },
      });
      return box.sandboxId;
    },
    async list() {
      const pages = Sandbox.list({ apiKey });
      const all = [];
      while (pages.hasNext) all.push(...(await pages.nextItems()));
      // E2B lists running and paused sandboxes by default; a sandbox that auto-paused on timeout shows as paused here.
      return all.map((s) => ({ id: s.sandboxId, tags: s.metadata, state: s.state }));
    },
    // NotFoundError covers the sandbox (SandboxNotFoundError) and nothing a turn's command touches: a command's missing file is its own exit.
    isGone: (err) => err instanceof NotFoundError,
    async exec(id, command) {
      // The SDK's own deadlines default to 60 s, shorter than a provider call is allowed (src/sandbox/adapter.ts). `requestTimeoutMs` is the
      // one that bounds the start handshake (the SDK's "Request handshake timed out"); `timeoutMs` is the RPC's connect timeout. Both get the limit.
      return (await (await connect(id)).commands.run(command, call)).stdout;
    },
    // The SDK's file API: the text goes in the request body, not in a command (a login, src/agents/login.ts placeLoginFile).
    async writeFile(id, path, text) {
      await (await connect(id)).files.write(path, text);
    },
    async openPty(id, size, onData) {
      const sandbox = await connect(id);
      const pty = await sandbox.pty.create({ cols: size.cols, rows: size.rows, onData, timeoutMs });
      return {
        write: (data) => sandbox.pty.sendInput(pty.pid, data),
        resize: (next) => sandbox.pty.resize(pty.pid, next),
        close: async () => {
          await pty.kill();
        },
        exited: pty.wait().then(() => undefined, () => undefined),
      };
    },
    async publishPort(id, port) {
      // E2B serves each port at its own host; the host is public unless the sandbox was made private.
      return PortAddress.parse({ url: `https://${(await connect(id)).getHost(port)}`, port });
    },
    async suspend(id) {
      await Sandbox.pause(id, { apiKey });
    },
    async resume(id) {
      await connect(id);
    },
    async destroy(id) {
      await Sandbox.kill(id, { apiKey });
    },
  };
}
