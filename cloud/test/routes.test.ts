// The route table: every route declares an access rule, and a route without one fails here.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { authRule } from "../src/access";
import { matchRoute, notServedKeys, rules, workerRoutes } from "../src/routes";
import { NOT_ON_WORKER } from "../../src/contract/worker.ts";
import { contract, type Key } from "../../src/contract/routes.ts";

const routeShape = z.object({
  method: z.enum(["GET", "POST", "DELETE"]),
  path: z.string().startsWith("/"),
  auth: authRule,
});

describe("route table", () => {
  it("every route declares an access rule", () => {
    for (const { method, path, auth } of workerRoutes) {
      expect(routeShape.safeParse({ method, path, auth }).success, `${method} ${path}`).toBe(true);
    }
    for (const key of Object.keys(rules) as Key[]) {
      const [method, path] = key.split(" ") as [string, string];
      expect(routeShape.safeParse({ method, path, auth: rules[key] }).success, key).toBe(true);
    }
  });

  it("the contract's routes are exactly the rules: none missing, none extra", () => {
    expect(Object.keys(rules).sort()).toEqual(Object.keys(contract).sort());
  });

  it("the routes the Worker does not serve are exactly the contract's NOT_ON_WORKER list", () => {
    expect([...notServedKeys].sort()).toEqual([...NOT_ON_WORKER].sort());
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
    const publicPaths = workerRoutes.filter((route) => route.auth.kind === "public").map((route) => route.path);
    expect(publicPaths.sort()).toEqual(["/auth/cli", "/auth/cli", "/auth/token", "/health"]); // GET shows the form, POST signs in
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

  it("a contract route resolves to its key, and a Worker-only route to its own entry", () => {
    expect(matchRoute("GET", "/machines/abc")).toEqual({ kind: "contract", key: "GET /machines/:id", params: { id: "abc" } });
    expect(matchRoute("GET", "/health")).toMatchObject({ kind: "worker", route: { path: "/health" } });
  });
});
