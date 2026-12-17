import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { BoatApi, type SshKeyOperationRequest } from "@boatdev/sdk";
import { Config } from "../../config.ts";
import { attachKindOf } from "../attach.ts";
import { boatDriver } from "./driver.ts";

const HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const cfg = Config.parse({});

test("Boat's terminal is the ssh category: its driver offers sshCredentials and no pty", () => {
  assert.equal(attachKindOf(boatDriver(cfg, "key", "base")), "ssh");
});

test("a Boat ssh attach authorizes the CLI's key on the sandbox and returns where to connect", async () => {
  const sent: SshKeyOperationRequest[] = [];
  const sshKey = mock.method(BoatApi.prototype, "sshKey", async (req: SshKeyOperationRequest) => {
    sent.push(req);
    return { ok: true, type: "ssh_key", machineIp: "203.0.113.7", sshUser: "user", hostKey: HOST_KEY };
  });
  try {
    const driver = boatDriver(cfg, "key", "base");
    const creds = await driver.sshCredentials!("sbx_1", "ssh-ed25519 AAAA agentbase", 3600);
    assert.deepEqual(sent, [{ sandboxId: "sbx_1", sshKeyRequest: { key: "ssh-ed25519 AAAA agentbase" } }]);
    assert.deepEqual(creds, { host: "203.0.113.7", port: 22, username: "user", knownHostsLine: `203.0.113.7 ${HOST_KEY}` });
  } finally {
    sshKey.mock.restore();
  }
});
