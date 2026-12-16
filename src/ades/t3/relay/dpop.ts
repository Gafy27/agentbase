// The relay's DPoP session with T3 (RFC 9449). Each sandbox has its own P-256 key, and every request and WebSocket upgrade carries a
// fresh proof made with it. Nothing here logs a key, a proof or a token.

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";

/** A new key, as its PKCS#8 document in base64: the form the credential store keeps. */
export function newKey(): string {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
}

function keyObject(stored: string): KeyObject {
  return createPrivateKey({ key: Buffer.from(stored, "base64"), format: "der", type: "pkcs8" });
}

/**
 * `htu`: the URL without its query and fragment. A WebSocket URL names the HTTP request T3 sees, so `wss` reads as `https` and `ws` as `http`.
 */
function htu(url: string): string {
  const parsed = new URL(url.replace(/^wss:/, "https:").replace(/^ws:/, "http:"));
  parsed.search = "";
  parsed.hash = "";
  return parsed.href;
}

/** `ath`: the SHA-256 of the access token, base64url. */
function ath(accessToken: string): string {
  return createHash("sha256").update(accessToken).digest("base64url");
}

const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A proof for `method` on `url`, made with the stored key and bound to `accessToken` when one is given. */
export function proof(stored: string, method: string, url: string, accessToken?: string): string {
  const key = keyObject(stored);
  const { kty, crv, x, y } = createPublicKey(key).export({ format: "jwk" });
  const header = { typ: "dpop+jwt", alg: "ES256", jwk: { kty, crv, x, y } };
  const payload = {
    htm: method.toUpperCase(),
    htu: htu(url),
    iat: Math.floor(Date.now() / 1000),
    jti: randomUUID(),
    ...(accessToken === undefined ? {} : { ath: ath(accessToken) }),
  };
  const input = `${encode(header)}.${encode(payload)}`;
  const signature = sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" });
  return `${input}.${signature.toString("base64url")}`;
}
