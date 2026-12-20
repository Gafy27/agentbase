import { z } from "zod";
import type { Quota } from "./settings";

/** An error with an HTTP status and a message that is safe to return to the client. details adds fields, such as the scope a 403 names. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details: Record<string, string | number> = {},
  ) {
    super(message);
  }
}

/** Over a per-user quota: 429 `{ error: "quota", quota, limit }`. The count is at the limit, so the next create is the one refused. */
export function quotaExceeded(quota: Quota, limit: number): HttpError {
  return new HttpError(429, "quota", { quota, limit });
}

/** Every error body has this shape. request_id is the same value as the x-request-id header. */
export function errorResponse(
  status: number,
  message: string,
  requestId: string,
  details: Record<string, string | number> = {},
): Response {
  return Response.json({ error: message, request_id: requestId, ...details }, { status, headers: { "x-request-id": requestId } });
}

/**
 * Copies a response and adds x-request-id. Redirects have immutable headers, so the copy is needed. A websocket upgrade (101) can only
 * be rebuilt with its socket attached, so the socket is carried over.
 */
export function withRequestId(response: Response, requestId: string): Response {
  const headers = new Headers(response.headers);
  headers.set("x-request-id", requestId);
  const socket = response.status === 101 ? response.webSocket : null;
  if (socket) return new Response(null, { status: 101, headers, webSocket: socket });
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Names the fields that failed a zod check. Values are left out, so a secret in a body is never echoed back. */
export function invalidRequest(error: z.ZodError): HttpError {
  const fields = [...new Set(error.issues.map((issue) => issue.path.map(String).join(".") || "body"))];
  return new HttpError(400, `invalid request: ${fields.join(", ")}`);
}

export async function jsonBody<T extends z.ZodType>(request: Request, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    throw new HttpError(400, "invalid request: body must be JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw invalidRequest(parsed.error);
  return parsed.data;
}

interface CookieOptions {
  maxAgeSeconds: number;
  path: string;
  secure: boolean;
}

/** Set-Cookie for an HttpOnly, SameSite=Lax cookie. Values are base64url, so they need no escaping. */
export function setCookie(name: string, value: string, options: CookieOptions): string {
  return `${name}=${value}; Max-Age=${options.maxAgeSeconds}; Path=${options.path}; HttpOnly; SameSite=Lax${options.secure ? "; Secure" : ""}`;
}

export function readCookie(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return undefined;
}
