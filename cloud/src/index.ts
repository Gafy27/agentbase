// The Worker. Routes and their access rules are in routes.ts. Every response carries x-request-id; every error is { error, request_id }.
// Each request writes one info line. A server error also writes one error line, under the same request_id the client received.
import { authorize } from "./access";
import { log } from "./log";
import { HttpError, errorResponse, withRequestId } from "./http";
import { overRateLimit, RATE_LIMIT_PERIOD_SECONDS } from "./limits";
import { matchRoute } from "./routes";
import { SettingsError } from "./settings";
import type { Env } from "./env";

export { User } from "./user";

/** What the log says about one request. route and user_id are filled in as the request is matched and authorized. */
interface Trace {
  requestId: string;
  route: string;
  userId: string | null;
}

async function respond(request: Request, env: Env, trace: Trace): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  const found = matchRoute(request.method, pathname);
  if (found === null) return errorResponse(404, "not found", trace.requestId);
  if (found === "method-not-allowed") return errorResponse(405, "method not allowed", trace.requestId);
  trace.route = found.route.path;

  if (await overRateLimit(request, env, pathname)) {
    const limited = errorResponse(429, "rate limited", trace.requestId);
    limited.headers.set("retry-after", String(RATE_LIMIT_PERIOD_SECONDS));
    return limited;
  }
  const caller = await authorize(found.route.auth, request, env);
  trace.userId = caller?.userId ?? null;
  return found.route.handler({ request, env, params: found.params, caller });
}

/** The client's answer to a thrown error. A server error is logged once, here, with the request_id the client is given. */
function failure(error: unknown, trace: Trace): Response {
  const http = error instanceof HttpError ? error : null;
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
    const response = await respond(request, env, trace).catch((error: unknown) => failure(error, trace));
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
