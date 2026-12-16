// The git connectors this build serves. Adding one is one folder and one line here. Tool access is not in this list (src/composio/).

import { ConnectorDefinition, type Definition } from "./definition.ts";
import bitbucket from "./bitbucket/definition.ts";
import github from "./github/definition.ts";
import gitlab from "./gitlab/definition.ts";

export const registry: Definition[] = [github, gitlab, bitbucket];
for (const def of registry) ConnectorDefinition.parse(def);
if (new Set(registry.map((d) => d.name)).size !== registry.length) throw new Error("connector names must be unique");
