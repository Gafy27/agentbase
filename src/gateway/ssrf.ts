// The SSRF guard (P15.1 D4, L3, L4). One module for every user-supplied address: the API checks it when a connection is added, and the
// gateway core checks it on every request, after DNS and for an IP literal, and connects to the address it checked. It refuses private,
// loopback, link-local, shared, documentation and metadata addresses in IPv4 and IPv6, in their mapped and embedded forms too, and the
// names that point at this host or at a cloud's metadata service. Its lists are zod data (GuardPolicy), not code.

import dns from "node:dns/promises";
import net from "node:net";
import { z } from "zod";

/** The addresses a name resolves to. Injected, so tests never reach live DNS (P15.1 D4). */
export type Resolver = (name: string) => Promise<{ address: string; family: 4 | 6 }[]>;

/** The system's answer: every A and AAAA address the name has. */
export const systemResolver: Resolver = async (name) =>
  (await dns.lookup(name, { all: true, verbatim: true })).map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));

const Subnet = z.string().refine((s) => /^[^/]+\/\d{1,3}$/.test(s) && net.isIP(s.split("/")[0]!) !== 0, "must be an address and a prefix length");

/** The blocked ranges and names. The defaults are the policy; a caller that wants another list passes its own, parsed here. */
export const GuardPolicy = z.object({
  ipv4: z.array(Subnet).default([
    "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24",
    "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
  ]),
  ipv6: z.array(Subnet).default(["::/128", "::1/128", "100::/64", "2001::/32", "2001:db8::/32", "fc00::/7", "fe80::/10", "fec0::/10", "ff00::/8"]),
  /** Names blocked exactly: the loopback name and the metadata names of the common clouds. */
  names: z.array(z.string().min(1)).default(["localhost", "metadata", "metadata.google.internal"]),
  /** Names under one of these suffixes are blocked. */
  suffixes: z.array(z.string().startsWith(".")).default([".localhost", ".internal"]),
});
export type GuardPolicy = z.output<typeof GuardPolicy>;

export type Pinned = { ok: true; address: string; family: 4 | 6 } | { ok: false; reason: "name" | "address" | "unresolved" };

/** A user-supplied upstream: https, with no user name or password in it (P15.1 D1, L7). */
export const UserUrl = z.url({ protocol: /^https$/ }).max(2048).refine((text) => {
  try {
    const url = new URL(text);
    return url.username === "" && url.password === "";
  } catch {
    return false; // the base check reports a text that is not a URL
  }
}, "must not carry a user name or password");

/** An IPv6 address as 128 bits, or null. A zone index is dropped; a dotted IPv4 tail is read as two groups. */
export function parseV6(text: string): bigint | null {
  const addr = text.split("%")[0]!;
  if (!net.isIPv6(addr)) return null;
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
  let s = addr;
  if (tail) {
    const [a, b, c, d] = tail[1]!.split(".").map(Number) as [number, number, number, number];
    s = `${addr.slice(0, tail.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const groups = (part: string): number[] => (part === "" ? [] : part.split(":").map((g) => parseInt(g, 16)));
  const halves = s.split("::");
  const head = groups(halves[0]!);
  const rest = halves.length === 2 ? groups(halves[1]!) : [];
  const all = halves.length === 2 ? [...head, ...Array<number>(8 - head.length - rest.length).fill(0), ...rest] : head;
  if (all.length !== 8) return null;
  return all.reduce((acc, g) => (acc << 16n) | BigInt(g), 0n);
}

/** The IPv4 address an IPv6 address carries, for the forms that embed one: mapped, compatible, NAT64 and 6to4. Otherwise null. */
function embeddedV4(value: bigint): string | null {
  const top96 = value >> 32n;
  let v4: bigint | null = null;
  if (top96 === 0xffffn || top96 === 0n) v4 = value & 0xffffffffn; // ::ffff:a.b.c.d and ::a.b.c.d
  else if (top96 === 0x0064ff9bn << 64n) v4 = value & 0xffffffffn; // 64:ff9b::/96 (NAT64)
  else if (value >> 112n === 0x2002n) v4 = (value >> 80n) & 0xffffffffn; // 2002::/16 (6to4)
  if (v4 === null) return null;
  return [24n, 16n, 8n, 0n].map((shift) => Number((v4 >> shift) & 0xffn)).join(".");
}

/** A guard for one policy. The default is `guard`; tests build their own from a policy of their choosing. */
export function createGuard(policy: GuardPolicy = GuardPolicy.parse({})) {
  const v4 = new net.BlockList();
  const v6 = new net.BlockList();
  for (const subnet of policy.ipv4) {
    const [addr, bits] = subnet.split("/") as [string, string];
    v4.addSubnet(addr, Number(bits), "ipv4");
  }
  for (const subnet of policy.ipv6) {
    const [addr, bits] = subnet.split("/") as [string, string];
    v6.addSubnet(addr, Number(bits), "ipv6");
  }
  const names = new Set(policy.names.map((n) => n.toLowerCase()));
  const suffixes = policy.suffixes.map((s) => s.toLowerCase());

  /** Whether an address (IPv4, or IPv6 in any form) is one the guard refuses. An address that does not parse is refused. */
  const blockedAddress = (address: string): boolean => {
    if (net.isIPv4(address)) return v4.check(address, "ipv4");
    const value = parseV6(address);
    if (value === null) return true;
    const embedded = embeddedV4(value);
    if (embedded !== null && v4.check(embedded, "ipv4")) return true;
    return v6.check(address.split("%")[0]!, "ipv6");
  };

  /** Whether a name is one the guard refuses: an exact name, or one under a blocked suffix. */
  const blockedName = (name: string): boolean => {
    const bare = name.toLowerCase().replace(/\.$/, "");
    return names.has(bare) || suffixes.some((suffix) => bare.endsWith(suffix));
  };

  return {
    blockedAddress,
    blockedName,
    /**
     * Decides where a request to `hostname` may go (P15.1 D4, L3). A name is refused by its text, then resolved, and every address it has
     * is checked: one blocked address refuses the name. An IP literal is checked without any lookup. The returned address is the one
     * the connection is made to, so a second answer from DNS cannot change the target.
     */
    async pin(hostname: string, resolve: Resolver): Promise<Pinned> {
      const host = hostname.replace(/^\[|\]$/g, "");
      if (blockedName(host)) return { ok: false, reason: "name" };
      if (net.isIP(host)) {
        if (blockedAddress(host)) return { ok: false, reason: "address" };
        return { ok: true, address: host, family: net.isIPv6(host) ? 6 : 4 };
      }
      let found: Awaited<ReturnType<Resolver>>;
      try {
        found = await resolve(host);
      } catch {
        return { ok: false, reason: "unresolved" };
      }
      if (found.length === 0) return { ok: false, reason: "unresolved" };
      if (found.some((f) => blockedAddress(f.address))) return { ok: false, reason: "address" };
      return { ok: true, address: found[0]!.address, family: found[0]!.family };
    },
  };
}

/** The guard with the default policy. */
export const guard = createGuard();
