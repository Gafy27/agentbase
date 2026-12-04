// Compiles route patterns and matches a request against a definition's routes (P15.2 D3). The first matching route wins; denies are
// checked first. A bad pattern throws when the registry loads, so a route that cannot match never reaches a request.

import type { Route } from "./definition.ts";

export interface Match { route: Route; params: Record<string, string> }

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** `:name` matches one segment; `:name(.lit)?` matches one segment with an optional literal suffix; `*name` matches the rest. */
export function compile(pattern: string): { re: RegExp; names: string[] } {
  const names: string[] = [];
  const source = pattern.replace(/:(\w+)(?:\(([^)]*)\)\?)?|\*(\w+)|[^:*]+/g, (token, param, suffix, rest) => {
    if (rest) { names.push(rest); return "(.*)"; }
    if (param) {
      names.push(param);
      return suffix === undefined ? "([^/]+?)" : `([^/]+?)(?:${escape(suffix)})?`;
    }
    return escape(token);
  });
  return { re: new RegExp(`^${source}$`), names };
}

/** A pattern compiled to a function from a path to its parameters, or null when the path does not match. */
export type Matcher = (path: string) => Record<string, string> | null;
export const matcher = (pattern: string): Matcher => {
  const { re, names } = compile(pattern);
  return (path) => {
    const hit = re.exec(path);
    return hit ? Object.fromEntries(names.map((name, i) => [name, hit[i + 1] ?? ""])) : null;
  };
};

/** A definition's routes and denies, compiled once when it is loaded. */
export interface Compiled { routes: { route: Route; match: Matcher }[]; denies: Matcher[] }
export const compileRoutes = (routes: Route[], denies: string[]): Compiled =>
  ({ routes: routes.map((route) => ({ route, match: matcher(route.path) })), denies: denies.map(matcher) });

/** The first route that matches the method, path and query. Denies are checked before any route. */
export function findRoute(compiled: Compiled, method: string, url: URL): Match | null {
  if (compiled.denies.some((deny) => deny(url.pathname))) return null;
  for (const { route, match } of compiled.routes) {
    if (route.methods !== "*" && !route.methods.includes(method as never)) continue;
    if (route.query && !Object.entries(route.query).every(([k, v]) => url.searchParams.get(k) === v)) continue;
    const params = match(url.pathname);
    if (params) return { route, params };
  }
  return null;
}

/** A resource template, such as `{owner}/{repo}`, filled from the matched parameters. */
export const fill = (template: string | undefined, params: Record<string, string>): string | null =>
  template === undefined ? null : template.replace(/\{(\w+)\}/g, (_, name: string) => params[name] ?? "");
