// The streaming relay and the in-flight slots (P10.1 D7, D9; P12.1 D7, D9). Bodies are streamed both ways and never read whole, except
// the start a route's check asks for, which is held until the check decides (P12.1 L3, L4).

import http from "node:http";
import https from "node:https";

export interface Measure { status: number; ttfb_ms: number | null; total_ms: number; bytes_in: number; bytes_out: number }

/** The requests in flight per slot (a credential, or a connection). A slot at its limit refuses the next request. */
export class Slots {
  private readonly busy = new Map<string, number>();
  private readonly max: number;
  constructor(max: number) { this.max = max; }
  take(slot: string): boolean {
    const n = this.busy.get(slot) ?? 0;
    if (n >= this.max) return false;
    this.busy.set(slot, n + 1);
    return true;
  }
  release(slot: string): void { this.busy.set(slot, (this.busy.get(slot) ?? 1) - 1); }
}

/**
 * Reads the start of a request body until `settle` decides it: "ok" passes it on, "refuse" stops it, "more" reads on. At the end of
 * the body `settle` runs once more with `ended` set. Returns the bytes read, whether the body ended, and whether it was refused (the
 * bytes read so far are still returned, so a refusal can name what was asked for). Nothing is forwarded until the bytes are checked,
 * so a refused write never reaches its upstream.
 */
export function readBody(req: http.IncomingMessage, settle: (head: Buffer, ended: boolean) => "more" | "ok" | "refuse", limit: number):
  Promise<{ head: Buffer; ended: boolean; refused: boolean }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (value: { head: Buffer; ended: boolean; refused: boolean }) => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.pause();
      resolve(value);
    };
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      const head = Buffer.concat(chunks);
      if (size > limit) return finish({ head, ended: false, refused: true });
      const verdict = settle(head, false);
      if (verdict === "refuse") return finish({ head, ended: false, refused: true });
      if (verdict === "ok") return finish({ head, ended: false, refused: false });
    };
    const onEnd = () => {
      const head = Buffer.concat(chunks);
      const verdict = settle(head, true);
      finish({ head, ended: true, refused: verdict !== "ok" });
    };
    req.on("data", onData);
    req.on("end", onEnd);
  });
}

/** Opens one upstream request. Injected, so tests can stand in for the network (P15.1 D4: the address is pinned by the caller). */
export type Opener = (target: URL, options: http.RequestOptions, onAnswer: (answer: http.IncomingMessage) => void) => http.ClientRequest;
export const defaultOpener: Opener = (target, options, onAnswer) => (target.protocol === "https:" ? https : http).request(target, options, onAnswer);

/** A refusal the gateway sends in place of an upstream answer: its status and message, and `breaks` when the connection is now broken. */
export interface Refusal { status: number; message: string; breaks?: string }

/** The address a request is connected to, as the guard checked it. A connection made with it cannot be sent elsewhere by a later answer. */
export interface Pin { address: string; family: 4 | 6 }

export interface RelayOptions {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  started: number;
  target: URL;
  headers: http.OutgoingHttpHeaders;
  rewrite: (h: http.IncomingHttpHeaders) => http.OutgoingHttpHeaders;
  record: (m: Measure) => Promise<void>;
  fail: () => void;
  release: () => void;
  requestMs: number;
  /** The bytes a check already read, and whether that was the whole body. */
  read?: { head: Buffer; ended: boolean };
  open?: Opener;
  /** When set, the connection is made to this address and to no other (P15.1 D4). */
  pin?: Pin;
  /** Decides an upstream answer before it is relayed: a refusal replaces it (P15.1 D5). Absent: every answer is relayed. */
  judge?: (status: number) => Refusal | null;
  /** Sends a refusal from `judge`, and records what it breaks, before the response ends. */
  refuse?: (r: Refusal) => Promise<void>;
}

/** A lookup that answers with the pinned address, in both forms Node asks for. */
const pinnedLookup = (pin: Pin) => (_host: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
  if (options.all) callback(null, [{ address: pin.address, family: pin.family }]);
  else callback(null, pin.address, pin.family);
};

/** Streams one request to its upstream and back. The numbers are recorded when the response closes (P10.1 D10, P12.1 D11). */
export function relay(o: RelayOptions): void {
  const { req, res, started, read } = o;
  let bytesIn = read?.head.length ?? 0, bytesOut = 0, ttfb: number | null = null, settled = false;
  req.on("data", (chunk: Buffer) => { bytesIn += chunk.length; });
  const options: http.RequestOptions = {
    method: req.method, headers: o.headers, signal: AbortSignal.timeout(o.requestMs),
    ...(o.pin ? { lookup: pinnedLookup(o.pin) as http.RequestOptions["lookup"] } : {}),
  };
  const upstream = (o.open ?? defaultOpener)(o.target, options, (answer) => {
    ttfb = Date.now() - started;
    const refusal = o.judge?.(answer.statusCode ?? 502);
    if (refusal && o.refuse) {
      settled = true;
      answer.resume();
      upstream.destroy();
      void o.refuse(refusal).catch(console.error);
      return;
    }
    res.writeHead(answer.statusCode ?? 502, o.rewrite(answer.headers));
    answer.on("data", (chunk: Buffer) => { bytesOut += chunk.length; });
    answer.on("error", () => res.destroy());
    answer.pipe(res);
  });
  upstream.on("error", () => {
    if (settled) return;
    if (res.headersSent) res.destroy();
    else o.fail();
  });
  // The bytes already read go first. A body that has ended is complete; one still arriving streams on from here.
  if (read) upstream.write(read.head);
  if (read?.ended) upstream.end();
  else req.pipe(upstream);
  res.on("close", () => {
    upstream.destroy();
    o.release();
    o.record({ status: res.statusCode, ttfb_ms: ttfb, total_ms: Date.now() - started, bytes_in: bytesIn, bytes_out: bytesOut }).catch(console.error);
  });
}
