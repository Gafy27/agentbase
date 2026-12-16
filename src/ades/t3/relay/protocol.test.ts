import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { newKey, proof } from "./dpop.ts";
import { parsePairingOutput, TokenAnswer } from "./protocol.ts";

test("the pairing output must hold a credential, or it is refused", () => {
  assert.equal(parsePairingOutput('Pairing created\n{"credential":"abc"}\n'), "abc");
  for (const bad of ["Token: abc", '{"credential":""}', '{"other":1}', "{not json", ""]) {
    assert.throws(() => parsePairingOutput(bad), `refused: ${JSON.stringify(bad)}`);
  }
});

test("a token answer is only a DPoP token", () => {
  assert.equal(TokenAnswer.safeParse({ access_token: "t", token_type: "Bearer", expires_in: 3600 }).success, false);
  assert.equal(TokenAnswer.safeParse({ access_token: "t", token_type: "DPoP", expires_in: 3600 }).success, true);
});

test("a proof is three parts, and its access-token hash is the SHA-256 of the token, base64url", () => {
  const made = proof(newKey(), "POST", "https://box.example.test/oauth/token?x=1", "tok");
  assert.equal(made.split(".").length, 3);
  const claims = JSON.parse(Buffer.from(made.split(".")[1], "base64url").toString());
  assert.equal(claims.htm, "POST");
  assert.equal(claims.htu, "https://box.example.test/oauth/token");
  assert.equal(claims.ath, createHash("sha256").update("tok").digest("base64url"));
});
