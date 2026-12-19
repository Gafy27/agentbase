import { describe, expect, it } from "vitest";
import fixture from "./fixture.json";
import { importKey, open, seal } from "../src/vault";

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

describe("vault (WebCrypto) against the Node vault", () => {
  it("opens a value the Node control plane sealed", async () => {
    const key = await importKey(fixture.key64);
    expect(await open(key, b64(fixture.sealed64))).toBe(fixture.plain);
  });

  it("round-trips a value it sealed itself", async () => {
    const key = await importKey(fixture.key64);
    const sealed = await seal(key, "hello");
    expect(sealed.length).toBe(12 + 16 + 5);
    expect(await open(key, sealed)).toBe("hello");
  });

  it("rejects a tampered ciphertext (GCM check)", async () => {
    const key = await importKey(fixture.key64);
    const sealed = await seal(key, "secret");
    sealed[sealed.length - 1] ^= 0xff;
    await expect(open(key, sealed)).rejects.toThrow();
  });

  it("refuses a key that is not 32 bytes", async () => {
    await expect(importKey(btoa("short"))).rejects.toThrow("32 random bytes");
  });
});
