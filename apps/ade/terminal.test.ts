import assert from "node:assert/strict";
import { test } from "node:test";
import { sshArgs } from "./terminal.ts";

const creds = {
  host: "ssh.example.test",
  port: 2222,
  username: "tok",
  certificate: "cert",
  knownHostsLine: "@cert-authority * ssh-ed25519 AAAA",
};
const paths = { key: "/run/id", cert: "/run/id-cert.pub", known: "/run/known_hosts" };

test("ssh runs the command on a tty with this run's key, and trusts only the provider's host CA", () => {
  const args = sshArgs(creds, paths, "herdr");
  assert.equal(args[0], "-t");
  assert.deepEqual(args.slice(args.indexOf("-i"), args.indexOf("-i") + 2), ["-i", "/run/id"]);
  assert.ok(args.includes("CertificateFile=/run/id-cert.pub"));
  assert.ok(args.includes("UserKnownHostsFile=/run/known_hosts"));
  assert.ok(args.includes("StrictHostKeyChecking=yes"));
  assert.equal(args.at(-2), "tok@ssh.example.test");
  assert.equal(args.at(-1), "herdr");
});

test("the command is one argument, so nothing in it is split by the shell", () => {
  const command = 'export PATH="$HOME/.local/bin:$PATH"; herdr';
  assert.equal(sshArgs(creds, paths, command).at(-1), command);
});
