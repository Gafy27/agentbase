// Copies the files the code reads at run time (schema.sql, the agents' templates) next to the compiled JavaScript in dist/.
// tsc emits only .ts files, so these would be missing from the package without this step.
import { chmodSync, cpSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const src = join(root, "src");
const dist = join(root, "dist");

function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (!name.endsWith(".ts")) cpSync(path, join(dist, relative(src, path)));
  }
}
walk(src);

// The sandbox relay is shipped as TypeScript and copied as it is: the local runner reads both modules at run time (src/local/relay/local.ts).
for (const name of ["frame.ts", "sandbox.ts"]) cpSync(join(src, "local/relay", name), join(dist, "local/relay", name));

// The build deletes dist, so a command's file loses its executable bit each time. Every `bin` target in package.json is made executable.
const { bin } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
for (const target of Object.values(bin)) chmodSync(join(root, target), 0o755);
