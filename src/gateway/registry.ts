// The only file that names the connector folders (P15.2 D1). Adding a connector is one folder and one line here; the core does not change.
// Each definition is checked when this file loads, so a bad route or refusal stops the process rather than a request (D3, D6).

import { type Definition } from "./definition.ts";
import { checkShape } from "./refuse.ts";
import { matcher } from "./match.ts";
import firecrawl from "../connectors/firecrawl/definition.ts";
import github from "../connectors/github/definition.ts";
import gitlab from "../connectors/gitlab/definition.ts";
import mcp from "../connectors/mcp/definition.ts";
import bitbucket from "../connectors/bitbucket/definition.ts";

/** The checks a definition must pass beyond its schema: every name it refers to is declared, and its templates render. */
export function checkDefinition(def: Definition): void {
  const declared = (key: string | undefined) => key === undefined || key in def.env;
  if (!declared(def.host)) throw new Error(`${def.name}: host ${def.host} is not an env key`);
  for (const key of Object.values(def.upstreams)) if (!declared(key)) throw new Error(`${def.name}: upstream ${key} is not an env key`);
  if (def.credential !== "sealed" && def.routes.length > 0) throw new Error(`${def.name}: a connector that is not sealed has no proxied route`);
  if (def.credential === "direct" && def.host !== undefined) throw new Error(`${def.name}: a direct connector has no gateway address`);
  if (def.kind === "user-host") {
    // P15.1 D2: a user-host connector's upstream is the connection's own URL and header, so its routes name neither (D1, D4).
    if (Object.keys(def.upstreams).length > 0) throw new Error(`${def.name}: a user-host connector takes no upstream from env`);
    if (def.credential !== "sealed" || def.rewrite) throw new Error(`${def.name}: a user-host connector seals its credential and rewrites nothing`);
    for (const route of def.routes) {
      if (route.upstream !== undefined || route.auth !== undefined) throw new Error(`${def.name}: route ${route.path} names an upstream or auth`);
    }
  } else {
    for (const route of def.routes) {
      if (route.upstream === undefined || !(route.upstream in def.upstreams)) throw new Error(`${def.name}: route ${route.path} names no upstream`);
      if (route.auth === undefined) throw new Error(`${def.name}: route ${route.path} names no auth`);
    }
  }
  if (def.connect === "upstream" && (def.kind !== "user-host" || !def.input)) throw new Error(`${def.name}: an upstream connect needs a user-host kind and an input`);
  for (const route of def.routes) matcher(route.path);
  for (const pattern of def.deny) matcher(pattern);
  if (def.addressing === "host-and-connection") {
    for (const route of def.routes) if (!route.path.includes(":connection")) throw new Error(`${def.name}: route ${route.path} names no :connection`);
  }
  for (const name of Object.keys(def.rewrite?.to ?? {})) if (!(name in def.upstreams)) throw new Error(`${def.name}: rewrite names no upstream ${name}`);
  checkShape({ template: JSON.stringify(def.refusal.body), types: def.refusal.types });
  if (def.options && def.defaults !== undefined) def.options.parse(def.defaults);
}

/** The definitions this build serves, in the order the planner names them. */
export const registry: Definition[] = [firecrawl, github, gitlab, mcp, bitbucket];
for (const def of registry) checkDefinition(def);
if (new Set(registry.map((d) => d.name)).size !== registry.length) throw new Error("connector names must be unique");
