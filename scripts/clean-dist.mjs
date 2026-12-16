// Deletes dist/ before a build, so a file removed from src/ does not linger in the package. Node instead of rm -rf, so the build runs on Windows too.
import { rmSync } from "node:fs";

rmSync(new URL("../dist", import.meta.url), { recursive: true, force: true });
