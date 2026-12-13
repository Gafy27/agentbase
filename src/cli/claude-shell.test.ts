import { test } from "node:test";
import assert from "node:assert/strict";
import { sshArgs } from "./claude-shell.ts";

test("the ssh arguments trust only the gateway certificate and offer only the one key", () => {
  const args = sshArgs(
    { host: "gw.example", port: 2222, username: "m_123" },
    { key: "/tmp/k/id", cert: "/tmp/k/id-cert.pub", knownHosts: "/tmp/k/known_hosts" },
    "exec claude",
  );
  assert.deepEqual(args, [
    "-t",
    "-p",
    "2222",
    "-i",
    "/tmp/k/id",
    "-o",
    "CertificateFile=/tmp/k/id-cert.pub",
    "-o",
    "UserKnownHostsFile=/tmp/k/known_hosts",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "IdentitiesOnly=yes",
    "m_123@gw.example",
    "exec claude",
  ]);
});
