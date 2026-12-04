// P15.1 D4, G3: the SSRF guard. Every test injects its resolver, so no test reaches live DNS.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createGuard, GuardPolicy, guard, parseV6, UserUrl, type Resolver } from "./ssrf.ts";

const never: Resolver = async () => { throw new Error("DNS must not be asked for an IP literal"); };
const answers = (...addresses: string[]): Resolver => async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

test("refused IPv4: loopback, private, link-local and metadata, shared, documentation, multicast and reserved", () => {
  for (const address of ["127.0.0.1", "127.255.0.9", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "0.0.0.0",
    "100.64.0.1", "192.0.2.7", "198.51.100.9", "203.0.113.9", "224.0.0.1", "240.0.0.1", "255.255.255.255"]) {
    assert.equal(guard.blockedAddress(address), true, address);
  }
});

test("allowed IPv4: public addresses on either side of the private ranges", () => {
  for (const address of ["8.8.8.8", "93.184.216.34", "172.15.255.255", "172.32.0.1", "11.0.0.1", "100.128.0.1"]) {
    assert.equal(guard.blockedAddress(address), false, address);
  }
});

test("refused IPv6: loopback, unspecified, unique-local (including the cloud's IPv6 metadata), link-local, site-local, multicast, documentation and discard", () => {
  for (const address of ["::1", "::", "fe80::1", "fc00::1", "fd00:ec2::254", "fec0::1", "ff02::1", "2001:db8::1", "100::1", "2001::1"]) {
    assert.equal(guard.blockedAddress(address), true, address);
  }
});

test("allowed IPv6: a public address", () => {
  assert.equal(guard.blockedAddress("2606:4700:4700::1111"), false);
  assert.equal(guard.blockedAddress("2a00:1450:4001::200e"), false);
});

test("mapped and embedded IPv4 forms are judged by the IPv4 address they carry (G3)", () => {
  for (const address of ["::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:169.254.169.254", "::ffff:10.0.0.1", "::127.0.0.1", "::a9fe:a9fe",
    "64:ff9b::a9fe:a9fe", "64:ff9b::7f00:1", "2002:7f00:1::", "2002:a9fe:a9fe::1"]) {
    assert.equal(guard.blockedAddress(address), true, address);
  }
  for (const address of ["::ffff:8.8.8.8", "::ffff:808:808", "64:ff9b::808:808", "2002:808:808::1"]) {
    assert.equal(guard.blockedAddress(address), false, address);
  }
});

test("an IPv6 address with a zone index is judged by its address; an unparseable one is refused", () => {
  assert.equal(guard.blockedAddress("fe80::1%eth0"), true);
  assert.equal(guard.blockedAddress("2606:4700:4700::1111%eth0"), false);
  assert.equal(guard.blockedAddress("not-an-address"), true);
  assert.equal(parseV6("1:2:3:4:5:6:7:8"), (1n << 112n) | (2n << 96n) | (3n << 80n) | (4n << 64n) | (5n << 48n) | (6n << 32n) | (7n << 16n) | 8n);
});

test("names: localhost, the metadata names and the blocked suffixes are refused, whatever their case or trailing dot (G3)", () => {
  for (const name of ["localhost", "LOCALHOST.", "metadata", "metadata.google.internal", "app.localhost", "svc.internal"]) {
    assert.equal(guard.blockedName(name), true, name);
  }
  for (const name of ["example.com", "mcp.example.org", "localhost.example.com", "internal.example.com"]) {
    assert.equal(guard.blockedName(name), false, name);
  }
});

test("an IP literal is checked without any lookup (G3)", async () => {
  assert.deepEqual(await guard.pin("127.0.0.1", never), { ok: false, reason: "address" });
  assert.deepEqual(await guard.pin("[::1]", never), { ok: false, reason: "address" });
  assert.deepEqual(await guard.pin("[::ffff:169.254.169.254]", never), { ok: false, reason: "address" });
  assert.deepEqual(await guard.pin("8.8.8.8", never), { ok: true, address: "8.8.8.8", family: 4 });
});

test("a blocked name is refused before any lookup (G3)", async () => {
  assert.deepEqual(await guard.pin("localhost", never), { ok: false, reason: "name" });
  assert.deepEqual(await guard.pin("metadata.google.internal", never), { ok: false, reason: "name" });
});

test("a name that resolves to a public address is pinned to it", async () => {
  assert.deepEqual(await guard.pin("mcp.example.test", answers("93.184.216.34")), { ok: true, address: "93.184.216.34", family: 4 });
});

test("a name with any blocked address among its answers is refused, even when another answer is public (G3)", async () => {
  assert.deepEqual(await guard.pin("mixed.example.test", answers("93.184.216.34", "10.0.0.5")), { ok: false, reason: "address" });
  assert.deepEqual(await guard.pin("v6.example.test", answers("::ffff:127.0.0.1")), { ok: false, reason: "address" });
});

test("a name that does not resolve, or whose lookup fails, is refused (G3)", async () => {
  assert.deepEqual(await guard.pin("nowhere.example.test", answers()), { ok: false, reason: "unresolved" });
  const failing: Resolver = async () => { throw new Error("ENOTFOUND"); };
  assert.deepEqual(await guard.pin("nowhere.example.test", failing), { ok: false, reason: "unresolved" });
});

test("a later DNS answer that points at a private address is refused on the request that asks (G3, a rebinding answer)", async () => {
  let asked = 0;
  const rebinding: Resolver = async () => (++asked === 1 ? [{ address: "93.184.216.34", family: 4 }] : [{ address: "10.0.0.9", family: 4 }]);
  assert.equal((await guard.pin("rebind.example.test", rebinding)).ok, true, "the first request is allowed");
  assert.deepEqual(await guard.pin("rebind.example.test", rebinding), { ok: false, reason: "address" }, "the next one is refused");
});

test("the policy is zod data: a caller's own lists replace the defaults, and a bad list is refused", () => {
  const narrow = createGuard(GuardPolicy.parse({ ipv4: ["203.0.113.0/24"], ipv6: [], names: [], suffixes: [] }));
  assert.equal(narrow.blockedAddress("10.0.0.1"), false, "the default private range is not in this policy");
  assert.equal(narrow.blockedAddress("203.0.113.5"), true);
  assert.equal(narrow.blockedName("localhost"), false);
  assert.throws(() => GuardPolicy.parse({ ipv4: ["10.0.0.0"] }), "a subnet needs a prefix length");
  assert.throws(() => GuardPolicy.parse({ suffixes: ["internal"] }), "a suffix starts with a dot");
});

test("UserUrl: https only, with no user name or password (P15.1 D1)", () => {
  assert.equal(UserUrl.safeParse("https://mcp.example.com/mcp").success, true);
  assert.equal(UserUrl.safeParse("http://mcp.example.com/mcp").success, false);
  assert.equal(UserUrl.safeParse("https://user:pass@mcp.example.com/mcp").success, false);
  assert.equal(UserUrl.safeParse("https://user@mcp.example.com/").success, false);
  assert.equal(UserUrl.safeParse("file:///etc/passwd").success, false);
  assert.equal(UserUrl.safeParse("not a url").success, false);
});
