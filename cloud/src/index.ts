// The Worker. Routes and their access rules are in routes.ts. Every response carries x-request-id; every error is { error, request_id }.
// Each request writes one info line. A server error also writes one error line, under the same request_id the client received.
// A contract route is parsed and answered by the contract (src/contract/routes.ts): its input is checked before its handler runs, and
// its reply is checked against the contract before it is sent.
import type { z } from "zod";
import { requestInput, respond as respondWith, type Reply } from "../../src/contract/routes.ts";
import { authorize, type RouteContext } from "./access";
import { log } from "./log";
import { HttpError, errorResponse, invalidRequest, withRequestId } from "./http";
import { NOT_AVAILABLE } from "../../src/contract/errors.ts";
import { overRateLimit, RATE_LIMIT_PERIOD_SECONDS } from "./limits";
import { handlers, matchRoute, notServedKeys, rules } from "./routes";
import { SettingsError } from "./settings";
import type { Env } from "./env";

export { User } from "./user";

/** What the log says about one request. route and user_id are filled in as the request is matched and authorized. */
interface Trace {
  requestId: string;
  route: string;
  userId: string | null;
}

async function dispatch(request: Request, env: Env, trace: Trace): Promise<Response> {
  const url = new URL(request.url);
  const found = matchRoute(request.method, url.pathname);
  if (found === null) return errorResponse(404, "not found", trace.requestId);
  if (found === "method-not-allowed") return errorResponse(405, "method not allowed", trace.requestId);
  trace.route = found.kind === "worker" ? found.route.path : found.key;

  if (await overRateLimit(request, env, url.pathname)) {
    const limited = errorResponse(429, "rate limited", trace.requestId);
    limited.headers.set("retry-after", String(RATE_LIMIT_PERIOD_SECONDS));
    return limited;
  }
  const caller = await authorize(found.kind === "worker" ? found.route.auth : rules[found.key], request, env);
  trace.userId = caller?.userId ?? null;
  const ctx: RouteContext = { request, env, params: found.params, caller };
  if (found.kind === "worker") return found.route.handler(ctx);
  // A route the Worker does not serve is answered before its body is read, so its 404 does not depend on the body.
  if (notServedKeys.includes(found.key)) throw new HttpError(404, NOT_AVAILABLE);

  const input = await requestInput(found.key, found.params, url, request);
  const handler = handlers[found.key] as (input: unknown, ctx: RouteContext) => Promise<unknown>;
  return respondWith(found.key, (await handler(input, ctx)) as Reply<typeof found.key>);
}

/** A zod error, from any copy of zod: the contract and the Worker resolve zod from different packages, so instanceof does not hold. */
function isZodError(error: unknown): error is z.ZodError {
  return error instanceof Error && error.name === "ZodError" && Array.isArray((error as { issues?: unknown }).issues);
}

/** The client's answer to a thrown error. A bad request is a 400 that names its fields. A server error is logged once, here. */
function failure(error: unknown, trace: Trace): Response {
  const http = error instanceof HttpError ? error : isZodError(error) ? invalidRequest(error) : error instanceof SyntaxError ? new HttpError(400, "invalid request: body") : null;
  const status = http?.status ?? 500;
  const message = http?.message ?? (error instanceof SettingsError ? error.message : "internal error");
  if (status >= 500) {
    log("error", "server_error", {
      request_id: trace.requestId,
      user_id: trace.userId,
      route: trace.route,
      status,
      error: error instanceof Error ? error.name : "unknown",
    });
  }
  return errorResponse(status, message, trace.requestId, http?.details);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const started = performance.now();
    const trace: Trace = { requestId: crypto.randomUUID(), route: "unmatched", userId: null };
    const response = await dispatch(request, env, trace).catch((error: unknown) => failure(error, trace));
    log("info", "request", {
      request_id: trace.requestId,
      user_id: trace.userId,
      route: trace.route,
      status: response.status,
      ms: Math.round(performance.now() - started),
    });
    return withRequestId(response, trace.requestId);
  },
} satisfies ExportedHandler<Env>;
