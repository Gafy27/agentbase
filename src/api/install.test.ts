import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { createServer } from "./server.ts";

// The installer and the CLI package are public (P13.1 D10): no token is sent, and the script names the address it was fetched from.
const PACKAGE = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 1, 2, 3]); // the gzip magic, enough to tell the bytes apart
const SCRIPT = "#!/bin/sh\nbase=\"__AGENTBASE_URL__\"\n";

function cliDirWithFiles(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentbase-install-"));
  writeFileSync(join(dir, "install.sh"), SCRIPT);
  writeFileSync(join(dir, "agentbase.tgz"), PACKAGE);
  return dir;
}

async function serve(options: { publicUrl?: string; cliDir?: string }) {
  const server = createServer(new PGlite(), { secret: Buffer.alloc(32), ...options }).listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  return { base, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test("the installer names the configured public address and needs no token", async () => {
  const { base, close } = await serve({ publicUrl: "https://agentbase.rift.gripe/", cliDir: cliDirWithFiles() });
  try {
    const res = await fetch(`${base}/install.sh`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/x-shellscript");
    assert.equal(await res.text(), "#!/bin/sh\nbase=\"https://agentbase.rift.gripe\"\n");
  } finally {
    await close();
  }
});

test("the package is served as the bytes on disk", async () => {
  const { base, close } = await serve({ publicUrl: "https://agentbase.rift.gripe", cliDir: cliDirWithFiles() });
  try {
    const res = await fetch(`${base}/cli/agentbase.tgz`);
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PACKAGE);
  } finally {
    await close();
  }
});

test("without a public address, the installer names the host the request came in on", async () => {
  const { base, close } = await serve({ cliDir: cliDirWithFiles() });
  try {
    const res = await fetch(`${base}/install.sh`);
    const host = new URL(base).host;
    assert.equal(await res.text(), `#!/bin/sh\nbase="http://${host}"\n`);
  } finally {
    await close();
  }
});

test("nothing is served when no CLI directory is configured, or a file is missing", async () => {
  const bare = await serve({ publicUrl: "https://agentbase.rift.gripe" });
  try {
    assert.equal((await fetch(`${bare.base}/install.sh`)).status, 404);
    assert.equal((await fetch(`${bare.base}/cli/agentbase.tgz`)).status, 404);
  } finally {
    await bare.close();
  }
  const empty = await serve({ cliDir: mkdtempSync(join(tmpdir(), "agentbase-empty-")) });
  try {
    assert.equal((await fetch(`${empty.base}/install.sh`)).status, 404);
  } finally {
    await empty.close();
  }
});
