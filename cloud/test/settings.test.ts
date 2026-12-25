import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { SettingsError, loadSettings } from "../src/settings";
import fixture from "./fixture.json";
import type { Env } from "../src/env";

describe("settings (zod)", () => {
  it("loads every setting from a complete environment", () => {
    const settings = loadSettings(env);
    expect(settings.PUBLIC_URL).toBe("http://localhost:8787");
    expect(settings.VAULT_KEY_ID).toBe("test-1");
    expect(settings.ENVIRONMENT).toBe("development");
  });

  it("strips a trailing slash from PUBLIC_URL", () => {
    expect(loadSettings({ ...env, PUBLIC_URL: "http://localhost:8787///" }).PUBLIC_URL).toBe("http://localhost:8787");
  });

  it("names every missing setting", () => {
    const partial: Env = { ...env, OWNER_PASSWORD_HASH: undefined, ENVIRONMENT: undefined };
    try {
      loadSettings(partial);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(SettingsError);
      expect((error as SettingsError).names).toEqual(["OWNER_PASSWORD_HASH", "ENVIRONMENT"]);
    }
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
