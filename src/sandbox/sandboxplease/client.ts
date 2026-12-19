// The SandboxPlease HTTP API (https://sandboxplease.com/docs/api-reference). Every call takes the key the server opened for it. A
// refusal throws a SandboxPleaseError with the HTTP status and the error code SandboxPlease gives, so a driver can tell "gone" (404).

import { z } from "zod";

export const SANDBOXPLEASE_URL = "https://api.sandboxplease.com";

export class SandboxPleaseError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const Problem = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

/** One call. The body is JSON when there is one; the reply is returned as parsed JSON (or undefined when it is empty). */
export async function spCall(apiKey: string, method: string, path: string, opts: { body?: unknown; timeoutMs: number }): Promise<unknown> {
  const res = await fetch(SANDBOXPLEASE_URL + path, {
    method,
    headers: { authorization: `Bearer ${apiKey}`, ...(opts.body !== undefined && { "content-type": "application/json" }) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    signal: AbortSignal.timeout(opts.timeoutMs),
  });
  const text = await res.text();
  let payload: unknown;
  try {
    payload = text ? JSON.parse(text) : undefined;
  } catch {
    payload = undefined;
  }
  if (!res.ok) {
    const problem = Problem.safeParse(payload);
    throw problem.success
      ? new SandboxPleaseError(res.status, problem.data.error.code, problem.data.error.message)
      : new SandboxPleaseError(res.status, "error", `SandboxPlease answered HTTP ${res.status}`);
  }
  return payload;
}

// The replies the driver reads. Only the fields it uses are named; zod strips the rest.
export const SandboxObject = z.object({ id: z.string(), status: z.string().optional() });
export const SandboxListReply = z.object({ data: z.array(SandboxObject) });
export const ExecReply = z.object({ exit_code: z.number(), stdout: z.string(), stderr: z.string() });
export const SnapshotObject = z.object({ id: z.string(), status: z.string() });
