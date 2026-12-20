import { test } from "node:test";
import assert from "node:assert/strict";
import { reattachWaitSeconds, sshArgs } from "./agent-shell.ts";

test("the ssh arguments trust only the gateway certificate and offer only the one key", () => {
  const args = sshArgs(
    { host: "gw.example", port: 2222, username: "m_123" },
    { key: "/tmp/k/id", cert: "/tmp/k/id-cert.pub", knownHosts: "/tmp/k/known_hosts" },
    "exec agent",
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
    "exec agent",
  ]);
});

test("without a certificate the ssh arguments offer the key itself, and trust the pinned host key", () => {
  const args = sshArgs(
    { host: "203.0.113.7", port: 22, username: "user" },
    { key: "/tmp/k/id", knownHosts: "/tmp/k/known_hosts" },
    "exec agent",
  );
  assert.deepEqual(args, [
    "-t",
    "-p",
    "22",
    "-i",
    "/tmp/k/id",
    "-o",
    "UserKnownHostsFile=/tmp/k/known_hosts",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "IdentitiesOnly=yes",
    "user@203.0.113.7",
    "exec agent",
  ]);
});

test("reattach waits 1, 2, 4, 8, then 10 seconds, and never more than the maximum", () => {
  const timeouts = { reattachMinSeconds: 1, reattachMaxSeconds: 10 };
  const waits = [0, 1, 2, 3, 4, 5].map((attempt) => reattachWaitSeconds(attempt, timeouts));
  assert.deepEqual(waits, [1, 2, 4, 8, 10, 10]);
});
