// The Worker. Routes and their access rules are in routes.ts. Every response carries x-request-id; every error is { error, request_id }.
import { authorize } from "./access";
import { log } from "./log";
import { HttpError, errorResponse, withRequestId } from "./http";
import { matchRoute } from "./routes";
import { SettingsError } from "./settings";
import type { Env } from "./env";

export { User } from "./user";

function failure(error: unknown, requestId: string): Response {
  if (error instanceof HttpError) return errorResponse(error.status, error.message, requestId, error.details);
  if (error instanceof SettingsError) return errorResponse(500, error.message, requestId);
  log("error", "unhandled", { request_id: requestId, error: error instanceof Error ? error.name : "unknown" });
  return errorResponse(500, "internal error", requestId);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const requestId = crypto.randomUUID();
    try {
      const found = matchRoute(request.method, new URL(request.url).pathname);
      if (found === null) return withRequestId(errorResponse(404, "not found", requestId), requestId);
      if (found === "method-not-allowed") {
        return withRequestId(errorResponse(405, "method not allowed", requestId), requestId);
      }
      const caller = await authorize(found.route.auth, request, env);
      const response = await found.route.handler({ request, env, params: found.params, caller });
      return withRequestId(response, requestId);
    } catch (error) {
      return withRequestId(failure(error, requestId), requestId);
    }
  },
} satisfies ExportedHandler<Env>;
