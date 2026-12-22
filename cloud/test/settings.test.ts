import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { SettingsError, loadSettings } from "../src/settings";
import fixture from "./fixture.json";
import type { Env } from "../src/env";

describe("settings (zod)", () => {
  it("loads every setting from a complete environment", () => {
    const settings = loadSettings(env);
    expect(settings.VAULT_KEY_ID).toBe("test-1");
    expect(settings.ENVIRONMENT).toBe("development");
    expect(settings.OWNER_USERNAME).toBe("owner-test");
  });

  it("the owner login defaults to owner when it is not set", () => {
    expect(loadSettings({ ...env, OWNER_USERNAME: undefined }).OWNER_USERNAME).toBe("owner");
  });

  it("ENCRYPTION_KEY alone is the vault: a base64 key is used as it is, under the default key id", () => {
    const key = fixture.key64;
    const settings = loadSettings({ ...env, VAULT_KEYS: undefined, VAULT_KEY_ID: undefined, ENCRYPTION_KEY: key });
    expect(settings.VAULT_KEY_ID).toBe("default");
    expect(settings.VAULT_KEYS.default).toEqual(Buffer.from(key, "base64"));
  });

  it("ENCRYPTION_KEY as a passphrase of 32 characters derives a 32-byte key, the same each time", () => {
    const phrase = "correct horse battery staple, twice over";
    const first = loadSettings({ ...env, VAULT_KEYS: undefined, VAULT_KEY_ID: undefined, ENCRYPTION_KEY: phrase }).VAULT_KEYS.default;
    const again = loadSettings({ ...env, VAULT_KEYS: undefined, VAULT_KEY_ID: undefined, ENCRYPTION_KEY: phrase }).VAULT_KEYS.default;
    expect(first).toEqual(again);
    expect(first.length).toBe(32);
    expect(first.toString("utf8")).not.toContain("correct horse");
  });

  it("a passphrase under 32 characters, or no vault at all, names ENCRYPTION_KEY and never its value", () => {
    for (const env2 of [
      { ...env, VAULT_KEYS: undefined, ENCRYPTION_KEY: "too short to be a passphrase" },
      { ...env, VAULT_KEYS: undefined, ENCRYPTION_KEY: undefined },
    ]) {
      try {
        loadSettings(env2);
        expect.unreachable();
      } catch (error) {
        expect((error as SettingsError).names).toEqual(["ENCRYPTION_KEY"]);
        expect((error as Error).message).not.toContain("too short");
      }
    }
  });

  it("VAULT_KEYS wins over ENCRYPTION_KEY, so rotation keeps working", () => {
    const settings = loadSettings({ ...env, ENCRYPTION_KEY: "x".repeat(40) });
    expect(settings.VAULT_KEY_ID).toBe("test-1");
  });

  it("names every missing setting", () => {
    const partial: Env = { ...env, OWNER_PASSWORD: undefined, ENVIRONMENT: undefined };
    try {
      loadSettings(partial);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(SettingsError);
      expect((error as SettingsError).names).toEqual(["OWNER_PASSWORD", "ENVIRONMENT"]);
    }
  });

  it("refuses an owner password under 12 characters, and names it without its value", () => {
    try {
      loadSettings({ ...env, OWNER_PASSWORD: "short" });
      expect.unreachable();
    } catch (error) {
      expect((error as SettingsError).names).toEqual(["OWNER_PASSWORD"]);
      expect((error as Error).message).not.toContain("short");
    }
  });

  it("refuses an owner login with a space in it", () => {
    expect(() => loadSettings({ ...env, OWNER_USERNAME: "two words" })).toThrow(/OWNER_USERNAME/);
  });

  it("refuses a VAULT_KEYS that is not JSON, and a key that is not 32 bytes", () => {
    expect(() => loadSettings({ ...env, VAULT_KEYS: "not json" })).toThrow(SettingsError);
    expect(() => loadSettings({ ...env, VAULT_KEYS: JSON.stringify({ "test-1": btoa("short") }) })).toThrow(/VAULT_KEYS/);
  });

  it("refuses an ENVIRONMENT outside the three names", () => {
    expect(() => loadSettings({ ...env, ENVIRONMENT: "prod" })).toThrow(/ENVIRONMENT/);
  });

  it("the names in an error never include a value", () => {
    try {
      loadSettings({ ...env, VAULT_KEYS: JSON.stringify({ "test-1": "bad" }) });
    } catch (error) {
      expect((error as Error).message).not.toContain(fixture.key64);
      expect((error as Error).message).not.toContain("bad");
    }
  });
});
