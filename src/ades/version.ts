// The version of a paired app, and how two of them compare. A leaf module: the local flows (core.ts), the contract the desktop app reads and the
// Worker all use it, so it imports nothing but zod.

import { z } from "zod";

export const Version = z.string().regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/, "must be a version such as 0.1.12 or 0.1.11-nightly.20261118.4903");
export type Version = z.infer<typeof Version>;

/** The semver comparison: negative, zero or positive as `a` is older, equal or newer than `b`. A release is newer than its pre-releases. */
export function compareVersions(a: Version, b: Version): number {
  const split = (v: string): [string, string] => {
    const i = v.search(/[-+]/);
    return i < 0 ? [v, ""] : [v.slice(0, i), v.slice(i + 1)];
  };
  const [coreA, preA] = split(a);
  const [coreB, preB] = split(b);
  const na = coreA.split(".").map(Number);
  const nb = coreB.split(".").map(Number);
  for (let i = 0; i < Math.max(na.length, nb.length); i++) {
    const x = na[i] ?? 0;
    const y = nb[i] ?? 0;
    if (x !== y) return Math.sign(x - y);
  }
  if (preA === preB) return 0;
  if (preA === "") return 1;
  if (preB === "") return -1;
  const ia = preA.split(".");
  const ib = preB.split(".");
  for (let i = 0; i < Math.min(ia.length, ib.length); i++) {
    const x = ia[i]!;
    const y = ib[i]!;
    if (x === y) continue;
    const dx = /^\d+$/.test(x);
    const dy = /^\d+$/.test(y);
    if (dx && dy) return Math.sign(Number(x) - Number(y));
    if (dx !== dy) return dx ? -1 : 1; // a number sorts before text
    return x < y ? -1 : 1;
  }
  return Math.sign(ia.length - ib.length);
}

export function parseVersion(out: string): Version | null {
  for (const token of out.split(/\s+/)) {
    const parsed = Version.safeParse(token.startsWith("v") ? token.slice(1) : token);
    if (parsed.success) return parsed.data;
  }
  return null;
}
