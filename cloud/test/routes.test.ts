// The route table: every route declares an access rule, and a route without one fails here.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { authRule } from "../src/access";
import { matchRoute, routes } from "../src/routes";

const routeShape = z.object({
  method: z.enum(["GET", "POST", "DELETE"]),
  path: z.string().startsWith("/"),
  auth: authRule,
});

describe("route table", () => {
  it("every route declares an access rule", () => {
    for (const { method, path, auth } of routes) {
      expect(routeShape.safeParse({ method, path, auth }).success, `${method} ${path}`).toBe(true);
    }
  });

  it("a route without an access rule fails the check", () => {
    expect(routeShape.safeParse({ method: "GET", path: "/unguarded" }).success).toBe(false);
  });

  it("a scope route with no scope fails the check", () => {
    expect(routeShape.safeParse({ method: "GET", path: "/machines", auth: { kind: "scope" } }).success).toBe(false);
  });

  it("a scope route names a scope the token format knows", () => {
    expect(routeShape.safeParse({ method: "GET", path: "/x", auth: { kind: "scope", scope: "root" } }).success).toBe(false);
  });

  it("only health and the sign-in routes are public", () => {
    const publicPaths = routes.filter((route) => route.auth.kind === "public").map((route) => route.path);
    expect(publicPaths.sort()).toEqual(["/auth/callback", "/auth/cli", "/auth/login", "/auth/token", "/health"]);
  });

  it("a path with the wrong method is 405, and an unknown path is 404", () => {
    expect(matchRoute("GET", "/auth/token")).toBe("method-not-allowed");
    expect(matchRoute("POST", "/nope")).toBeNull();
  });

  it("matches a parameter and returns it", () => {
    const found = matchRoute("DELETE", "/tokens/abc-123");
    expect(found).not.toBe(null);
    expect(found).not.toBe("method-not-allowed");
    if (found && found !== "method-not-allowed") expect(found.params).toEqual({ id: "abc-123" });
  });
});
