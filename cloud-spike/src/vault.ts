// WebCrypto port of src/credentials/vault.ts. Same stored layout: iv (12 bytes), GCM tag (16 bytes), ciphertext.
// WebCrypto returns ciphertext and tag joined, so seal and open rearrange them to match the Node format byte for byte.

const IV_BYTES = 12;
const TAG_BYTES = 16;

export async function importKey(base64: string): Promise<CryptoKey> {
  const raw = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  if (raw.length !== 32) throw new Error("sealKey must be 32 random bytes, base64-encoded");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function seal(key: CryptoKey, plain: string): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const joined = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, tagLength: TAG_BYTES * 8 }, key, new TextEncoder().encode(plain)));
  const body = joined.subarray(0, joined.length - TAG_BYTES);
  const tag = joined.subarray(joined.length - TAG_BYTES);
  const out = new Uint8Array(IV_BYTES + TAG_BYTES + body.length);
  out.set(iv, 0);
  out.set(tag, IV_BYTES);
  out.set(body, IV_BYTES + TAG_BYTES);
  return out;
}

export async function open(key: CryptoKey, sealed: Uint8Array): Promise<string> {
  const iv = sealed.subarray(0, IV_BYTES);
  const tag = sealed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const body = sealed.subarray(IV_BYTES + TAG_BYTES);
  const joined = new Uint8Array(body.length + TAG_BYTES);
  joined.set(body, 0);
  joined.set(tag, body.length);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, tagLength: TAG_BYTES * 8 }, key, joined);
  return new TextDecoder().decode(plain);
}
