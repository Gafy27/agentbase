// The E2B template every agentbase sandbox starts from: image/Dockerfile, with the process supervisor's start command. The desktop driver
// (src/sandbox/e2b/driver.ts) and the cloud Worker (cloud/src/e2b.ts) both build it here. This file imports no SDK value: the caller
// passes its own Template class, so a Worker's test pool never loads the SDK.

import type { Template as SdkTemplate } from "e2b";

// The process supervisor's loop (src/ades/core.ts, `$HOME/.local/share/<name>-agentbase/run`). systemd is not on this image.
export const SERVICE_WATCH = [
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

export const SERVICE_READY = [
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

/** The template for the Dockerfile's text. A template build takes its name and size from the caller. */
export const serviceTemplate = (Template: typeof SdkTemplate, dockerfile: string) =>
  Template().fromDockerfile(dockerfile).setStartCmd(SERVICE_WATCH, SERVICE_READY);
