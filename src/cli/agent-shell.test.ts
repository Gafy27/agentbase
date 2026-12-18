import { test } from "node:test";
import assert from "node:assert/strict";
import { sshArgs } from "./agent-shell.ts";

test("the ssh arguments trust only the gateway certificate and offer only the one key", () => {
  const args = sshArgs(
    { host: "gw.example", port: 2222, username: "m_123", aliveSeconds: 15 },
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
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "m_123@gw.example",
    "exec agent",
  ]);
});

test("without a certificate the ssh arguments offer the key itself, and trust the pinned host key", () => {
  const args = sshArgs(
    { host: "203.0.113.7", port: 22, username: "user", aliveSeconds: 15 },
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
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "user@203.0.113.7",
    "exec agent",
  ]);
});
