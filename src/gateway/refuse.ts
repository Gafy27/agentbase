// Refusals in the shape each connector's client reads (P15.2 D6). A definition's body is a template with `{message}` and `{type}`;
// the core fills it and checks at load that the result is JSON and carries the message.

import type http from "node:http";

/** The body an unknown host, or a connector without a shape of its own, is answered with. */
export const PLAIN_REFUSAL = { error: "{message}" };

export interface Shape { template: string; types: Record<string, string> }

/** The JSON text of a body with its placeholders filled. Values are escaped, so a message cannot break the JSON. */
export function render(shape: Shape, status: number, message: string): string {
  const quoted = (text: string) => JSON.stringify(text).slice(1, -1);
  return shape.template.replaceAll("{message}", quoted(message)).replaceAll("{type}", quoted(shape.types[String(status)] ?? ""));
}

/** Checks a template at load: once filled it is JSON, and it has the message placeholder. Throws otherwise. */
export function checkShape(shape: Shape): void {
  if (!shape.template.includes("{message}")) throw new Error("a refusal template needs a {message} placeholder");
  JSON.parse(render(shape, 500, "check"));
}

export function refuse(res: http.ServerResponse, shape: Shape, status: number, message: string, headers: http.OutgoingHttpHeaders = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(render(shape, status, message));
}

/** The shape of a connector, or the plain one when the request names no connector. */
export const shapeOf = (body: unknown, types: Record<string, string> = {}): Shape => ({ template: JSON.stringify(body), types });
