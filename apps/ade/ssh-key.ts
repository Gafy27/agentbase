// An Ed25519 key made in memory and encoded in OpenSSH's own format (`openssh-key-v1`, no passphrase). The ADE terminal hands its
// public half to a provider that signs ssh certificates or authorizes the key on the sandbox (src/sandbox/attach.ts), and its private half
// to ssh for one connection.

import { generateKeyPairSync, randomBytes } from "node:crypto";

const str = (bytes: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(bytes.length);
  return Buffer.concat([len, bytes]);
};

export interface EphemeralKey {
  /** authorized_keys form, for the provider's sshCert. */
  publicKey: string;
  /** OpenSSH private key, PEM. Only ever in memory, or in a pipe on its way into the agent. */
  privatePem: string;
}

/** An Ed25519 key made in memory, encoded in OpenSSH's own format (`openssh-key-v1`, no passphrase). */
export function ephemeralKey(comment: string): EphemeralKey {
  const pair = generateKeyPairSync("ed25519");
  const pub = Buffer.from(pair.publicKey.export({ format: "jwk" }).x!, "base64url");
  const seed = Buffer.from(pair.privateKey.export({ format: "jwk" }).d!, "base64url");
  const type = Buffer.from("ssh-ed25519");
  const pubBlob = Buffer.concat([str(type), str(pub)]);
  const check = randomBytes(4);
  const priv = Buffer.concat([check, check, str(type), str(pub), str(Buffer.concat([seed, pub])), str(Buffer.from(comment))]);
  const padding = Buffer.from(Array.from({ length: (8 - (priv.length % 8)) % 8 }, (_, i) => i + 1));
  const body = Buffer.concat([
    Buffer.from("openssh-key-v1\0"),
    str(Buffer.from("none")),
    str(Buffer.from("none")),
    str(Buffer.alloc(0)),
    Buffer.from([0, 0, 0, 1]),
    str(pubBlob),
    str(Buffer.concat([priv, padding])),
  ]);
  const lines = body.toString("base64").match(/.{1,70}/g) ?? [];
  return {
    publicKey: `ssh-ed25519 ${pubBlob.toString("base64")} ${comment}`,
    privatePem: `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines.join("\n")}\n-----END OPENSSH PRIVATE KEY-----\n`,
  };
}
