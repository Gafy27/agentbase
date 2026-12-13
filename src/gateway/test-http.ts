// HTTP helpers for the proxy tests. fetch overwrites the Host header, and the proxy routes by it, so requests go through node:http.

import http from "node:http";
import type { AddressInfo } from "node:net";

export interface Reply { status: number; headers: http.IncomingHttpHeaders; text: string }

/** Starts a server on a free loopback port and returns its address. */
export const listen = (server: http.Server) =>
  new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));

/** One request to `base` that carries `host`, the way a sandbox reaches a connector's public host. */
export function request(base: string, host: string, method: string, path: string, headers: Record<string, string> = {}, body = ""): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(base, { method, path, headers: { host, ...headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
