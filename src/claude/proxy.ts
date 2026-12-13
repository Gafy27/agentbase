// The run proxy (P19.2). One unix socket per run, and the socket is the only identity: a request on it has its label dropped, gets the
// real credential in the one header its kind names, and goes to the fixed upstream. The answer streams back.

import http from "node:http";
import { chmod } from "node:fs/promises";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { z } from "zod";

/** The one upstream (X3, D1). Fixed in code: no request, header, path or config value changes it. */
export const UPSTREAM = "https://api.anthropic.com";

const MINUTE_MS = 60_000;
const REQUEST_DROP = new Set(["host", "authorization", "x-api-key", "connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade"]);
const RESPONSE_DROP = new Set(["connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade", "content-length", "content-encoding"]);
/** Proxy headers (`proxy-*`) never cross in either direction (D2). */
const drop = (set: Set<string>, name: string) => set.has(name) || name.startsWith("proxy-");

export const Credential = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("claude-subscription"), secret: z.string().min(1) }),
  z.object({ kind: z.literal("anthropic-api-key"), secret: z.string().min(1) }),
]);
export type Credential = z.infer<typeof Credential>;

export const ProxyOptions = z.object({
  socketPath: z.string().min(1),
  credential: Credential,
  /** Per run, from config (D3). No default: the value is open (Q2). */
  requestsPerMinute: z.number().int().positive(),
  /** The recorded path allowlist (D1a). Empty until recorded, so every path is refused. */
  allowedPaths: z.array(z.string().startsWith("/")).default([]),
  /** PROXY_RECORD (D1a): allow every path, so the logs record them. Never on in a release build. */
  record: z.boolean().default(false),
});
export type ProxyOptions = z.input<typeof ProxyOptions>;

export interface ProxyDeps {
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

/** The one header a credential goes in (X2, D1). */
function authHeader({ kind, secret }: Credential): [string, string] {
  return kind === "claude-subscription" ? ["authorization", `Bearer ${secret}`] : ["x-api-key", secret];
}

async function* counted(source: AsyncIterable<Uint8Array>, tally: (bytes: number) => void) {
  for await (const chunk of source) {
    tally(chunk.length);
    yield chunk;
  }
}

export function createProxy(input: ProxyOptions, deps: ProxyDeps = {}): http.Server {
  const cfg: z.output<typeof ProxyOptions> = ProxyOptions.parse(input);
  const upstreamFetch = deps.fetch ?? fetch;
  const log = deps.log ?? ((line: string) => console.log(line));
  const [authName, authValue] = authHeader(cfg.credential);
  const allowed = new Set(cfg.allowedPaths);
  let windowStart = 0;
  let used = 0;

  /** Counts one request against the run's limit; returns the seconds to wait when it is refused (D3). */
  const admit = (now: number): number | null => {
    if (now - windowStart >= MINUTE_MS) {
      windowStart = now;
      used = 0;
    }
    if (used < cfg.requestsPerMinute) {
      used += 1;
      return null;
    }
    return Math.max(1, Math.ceil((windowStart + MINUTE_MS - now) / 1000));
  };

  return http.createServer(async (req, res) => {
    const target = req.url ?? "";
    const path = target.split("?")[0]!;
    let bytesIn = 0;
    let bytesOut = 0;
    res.on("close", () => log(JSON.stringify({ status: res.statusCode, path, bytes_in: bytesIn, bytes_out: bytesOut })));

    const refuse = (status: number, type: string, message: string, headers: Record<string, string> = {}) => {
      const body = JSON.stringify({ type: "error", error: { type, message } });
      bytesOut = Buffer.byteLength(body);
      res.writeHead(status, { "content-type": "application/json", ...headers }).end(body);
    };

    const wait = admit(Date.now());
    if (wait !== null) return refuse(429, "rate_limit_error", "rate limit reached for this run", { "retry-after": String(wait) });
    // An absolute-form or `//` target would name another host, so only a plain origin-form path can match (X3).
    const pathOk = target.startsWith("/") && !target.startsWith("//") && (cfg.record || allowed.has(path));
    if (!pathOk) return refuse(404, "not_found_error", "not found");

    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined && !drop(REQUEST_DROP, name)) headers.set(name, [value].flat().join(", "));
    }
    headers.set(authName, authValue);
    const hasBody = req.method !== "GET" && req.method !== "HEAD";

    let upstream: Response;
    try {
      upstream = await upstreamFetch(UPSTREAM + target, {
        method: req.method,
        headers,
        body: hasBody ? Readable.toWeb(Readable.from(counted(req, (n) => (bytesIn += n)))) : undefined,
        duplex: "half",
        redirect: "manual",
      } as RequestInit);
    } catch {
      return refuse(502, "api_error", "upstream unreachable");
    }
    if (upstream.status >= 300 && upstream.status < 400) {
      void upstream.body?.cancel();
      return refuse(502, "api_error", "upstream redirected; redirects are not followed");
    }

    const out: Record<string, string> = {};
    upstream.headers.forEach((value, name) => {
      if (!drop(RESPONSE_DROP, name)) out[name] = value;
    });
    res.writeHead(upstream.status, out);
    if (!upstream.body) return res.end();
    try {
      await pipeline(counted(Readable.fromWeb(upstream.body as WebReadableStream<Uint8Array>), (n) => (bytesOut += n)), res);
    } catch {
      // The client left mid-stream: the stream is cut (T2).
    }
  });
}

/** Listens on the run's socket, owner-only (P19.1 L2). */
export async function startProxy(input: ProxyOptions, deps: ProxyDeps = {}): Promise<http.Server> {
  const server = createProxy(input, deps);
  await new Promise<void>((resolve) => server.listen(input.socketPath, resolve));
  await chmod(input.socketPath, 0o600);
  return server;
}
