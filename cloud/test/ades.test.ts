// The Worker's sandbox calls for the service ADEs (src/ades.ts): each call reaches the driver with the key, the sandbox and the idle timeout,
// the root step is wrapped as the local adapter wraps it, and a provider without a port publish has none.
import { afterEach, describe, expect, it, vi } from "vitest";
import { adeOpsOf } from "../src/ades";
import type { SandboxDriver } from "../src/e2b";
import { asRoot } from "../../src/sandbox/shell.ts";

const WAIT = { timeoutMs: 5_000, pollMs: 1 };

/** A driver that records every call it gets. Only the calls the ADE flows use are filled in. */
function fakeDriver(extra: Partial<SandboxDriver> = {}) {
  const calls: unknown[][] = [];
  const driver = {
    resume: async (...args: unknown[]) => {
      calls.push(["resume", ...args]);
    },
    run: async (...args: unknown[]) => {
      calls.push(["run", ...args]);
      return "out";
    },
    ...extra,
  } as unknown as SandboxDriver;
  return { driver, calls };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("adeOpsOf", () => {
  it("runs a command with the key, the sandbox and the machine's idle timeout", async () => {
    const { driver, calls } = fakeDriver();
    const ops = adeOpsOf(driver, "key", 30, WAIT);
    expect(await ops.run("sbx", "echo hi")).toBe("out");
    expect(calls).toEqual([["run", "key", "sbx", "echo hi", 30]]);
  });

  it("resumes the sandbox with the same key and timeout", async () => {
    const { driver, calls } = fakeDriver();
    await adeOpsOf(driver, "key", 30, WAIT).resume("sbx");
    expect(calls).toEqual([["resume", "key", "sbx", 30]]);
  });

  it("runs a root step through asRoot, so a user without root gets the same message the local adapter gives", async () => {
    const { driver, calls } = fakeDriver();
    await adeOpsOf(driver, "key", 30, WAIT).runAsRoot("sbx", "mkdir -p /opt/x");
    expect(calls).toEqual([["run", "key", "sbx", asRoot("mkdir -p /opt/x"), 30]]);
    expect(calls[0]![3]).toContain("sudo -n sh -c");
  });

  it("publishes a port at the provider's address, as a PortAddress", async () => {
    const publishPort = vi.fn(async () => "https://4321-sbx.e2b.app");
    const { driver } = fakeDriver({ publishPort });
    const ops = adeOpsOf(driver, "key", 30, WAIT);
    expect(await ops.publishPort!("sbx", 4321)).toEqual({ url: "https://4321-sbx.e2b.app", port: 4321 });
    expect(publishPort).toHaveBeenCalledWith("key", "sbx", 4321, 30);
  });

  it("has no port publish for a provider that cannot publish one, so the flow refuses by name", () => {
    const { driver } = fakeDriver();
    expect(adeOpsOf(driver, "key", 30, WAIT).publishPort).toBeUndefined();
  });

  it("waits until the published URL answers, and only a network failure keeps it waiting", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(new Response("not found", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    const { driver } = fakeDriver();
    await adeOpsOf(driver, "key", 30, WAIT).awaitReachable!("https://4321-sbx.e2b.app/pair");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
