import assert from "node:assert/strict";
import { test } from "node:test";
import type { SshKeyResponse } from "@boatdev/sdk";
import { boatSshCredentials } from "./ssh.ts";

const HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const reply = (over: Partial<SshKeyResponse> = {}): SshKeyResponse => ({ ok: true, type: "ssh_key", machineIp: "203.0.113.7", sshUser: "user", hostKey: HOST_KEY, ...over });

test("a Boat sshKey reply is ssh to the machine's address on port 22, pinned to its host key", () => {
  assert.deepEqual(boatSshCredentials(reply()), {
    host: "203.0.113.7",
    port: 22,
    username: "user",
    knownHostsLine: `203.0.113.7 ${HOST_KEY}`,
  });
});

test("a sandbox with a host:port forward is reached there, and its host key is pinned under that port", () => {
  assert.deepEqual(boatSshCredentials(reply({ machineIp: null, sshEndpoint: "fwd.boat.example:20022" })), {
    host: "fwd.boat.example",
    port: 20022,
    username: "user",
    knownHostsLine: `[fwd.boat.example]:20022 ${HOST_KEY}`,
  });
});

test("a reply without an OpenSSH host key, a user or an address is refused rather than pinned wrongly", () => {
  assert.throws(() => boatSshCredentials(reply({ hostKey: undefined })), /host key in OpenSSH form/);
  assert.throws(() => boatSshCredentials(reply({ hostKey: "AAAAC3NzaC1lZDI1NTE5" })), /host key in OpenSSH form/);
  assert.throws(() => boatSshCredentials(reply({ sshUser: undefined })), /user to ssh as/);
  assert.throws(() => boatSshCredentials(reply({ machineIp: null })), /address to ssh to/);
});
