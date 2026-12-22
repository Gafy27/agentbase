// Builds the Worker bundle that @agentbase/cloud ships: runs the generated-file syncs, then bundles src/index.ts with the
// wrangler.jsonc top-level config into cloud/package/dist/. The Durable Object class User is exported from the bundle's entry, so
// a template repo can re-export it. Run from cloud/: `node scripts/build-package.mjs`.
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";

const run = (cmd, args) => execFileSync(cmd, args, { stdio: "inherit" });
run("node", ["scripts/sync-schema.mjs"]);
run("node", ["scripts/sync-image.mjs"]);
run("node", ["../scripts/sync-ade-scripts.mjs"]);

rmSync("package/dist", { recursive: true, force: true });
run("npx", ["wrangler", "deploy", "--dry-run", "--outdir", "package/dist"]);
console.log("built package/dist (entry: index.js)");
