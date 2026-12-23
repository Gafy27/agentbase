// P2.2: the vault on node:crypto under nodejs_compat. The fixture was sealed by the Node control plane (src/credentials/vault.ts).
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { loadSettings, vaultKeyring } from "../src/settings";
import { VaultKey, openColumn, openWith, sealColumn, seal, open, type Keyring } from "../src/vault";
import fixture from "./fixture.json";

const keyFrom = (base64: string) => VaultKey.parse(base64);
const fixtureSealed = Buffer.from(fixture.sealed64, "base64");

describe("vault (node:crypto)", () => {
  it("rule 1: a value the Node vault sealed opens in the Worker with no key id", () => {
    const keyring = vaultKeyring(loadSettings(env));
    expect(openColumn(keyring, fixtureSealed, null)).toBe(fixture.plain);
  });

  it("keeps the layout iv | tag | ciphertext, and the key id is not in the blob", () => {
    const keyring = vaultKeyring(loadSettings(env));
    const { sealed, key_id } = sealColumn(keyring, "hello");
    expect(sealed.length).toBe(12 + 16 + 5);
    expect(key_id).toBe(keyring.active.id);
    expect(sealed.includes(Buffer.from(key_id))).toBe(false);
  });

  it("round-trips, and a fresh nonce makes every seal differ", () => {
    const key = keyFrom(fixture.key64);
    expect(open(key, seal(key, "sk-test-value"))).toBe("sk-test-value");
    expect(seal(key, "x").equals(seal(key, "x"))).toBe(false);
  });

  it("a changed byte is refused, never opened to garbage", () => {
    const keyring = vaultKeyring(loadSettings(env));
    const { sealed, key_id } = sealColumn(keyring, "secret");
    sealed[sealed.length - 1] ^= 0xff;
    expect(() => openColumn(keyring, sealed, key_id)).toThrow();
  });

  it("a value sealed under an old key opens after rotation, and new values use the new key", () => {
    const oldKey = keyFrom(fixture.key64);
    const newKey = keyFrom(Buffer.alloc(32, 9).toString("base64"));
    const before: Keyring = { active: { id: "old", key: oldKey }, all: [{ id: "old", key: oldKey }] };
    const sealedBefore = sealColumn(before, "rotated");

    const after: Keyring = {
      active: { id: "new", key: newKey },
      all: [
        { id: "new", key: newKey },
        { id: "old", key: oldKey },
      ],
    };
    expect(openColumn(after, sealedBefore.sealed, "old")).toBe("rotated");
    expect(sealColumn(after, "fresh").key_id).toBe("new");
  });

  it("a key id that names no key in the keyring opens nothing", () => {
    const keyring = vaultKeyring(loadSettings(env));
    const { sealed } = sealColumn(keyring, "x");
    expect(openWith(keyring, sealed, "missing")).toBeNull();
    expect(() => openColumn(keyring, sealed, "missing")).toThrow();
  });

  it("a key that is not 32 bytes does not parse", () => {
    expect(VaultKey.safeParse(Buffer.from("short").toString("base64")).success).toBe(false);
    expect(VaultKey.safeParse(Buffer.alloc(32).toString("base64")).success).toBe(true);
  });
});
