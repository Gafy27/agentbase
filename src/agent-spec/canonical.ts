// Canonical form and version id (P1.1 D4).
//
// Two specs with the same meaning produce the same bytes, so the same SHA-256 hex digest.
// Key order is fixed by sorting. Lists whose order carries no meaning (MCP servers,
// secrets, permission rules) are sorted. The instructions list keeps its order, because
// blocks are applied in sequence. This canonical form is ours (Q1 option A): it is not
// UAP's digest, so UAP's canonical rules (B-1) do not apply here.

import { createHash } from "node:crypto";
import type { AgentSpec, Connectors, Rule } from "./schema.ts";
import { registry } from "../gateway/registry.ts";

/** Deterministic JSON: object keys sorted at every depth, no insignificant whitespace. */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isInteger(value)) throw new Error(`canonical form takes whole numbers only, got ${value}`);
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const members = Object.keys(record)
      .sort()
      .map((key) => {
        if (record[key] === undefined) throw new Error(`canonical form cannot hold undefined at ${key}`);
        return `${JSON.stringify(key)}:${canonicalJson(record[key])}`;
      });
    return `{${members.join(",")}}`;
  }
  throw new Error(`canonical form cannot hold ${typeof value}`);
}

/**
 * Returns the spec with unordered lists sorted, ready for canonicalJson. An automation has no sandbox (P14.1 D7); an absent run or
 * permissions block is left out, so the defaults apply to it and not to a copy of them.
 */
export function toCanonicalObject(spec: AgentSpec): Record<string, unknown> {
  return {
    agent: spec.agent,
    ...(spec.run ? { run: spec.run } : {}),
    instructions: spec.instructions,
    mcp_servers: [...spec.mcp_servers].sort((a, b) => compare(a.name, b.name)),
    ...(spec.permissions ? { permissions: { allow: sortRules(spec.permissions.allow), deny: sortRules(spec.permissions.deny) } } : {}),
    secrets: [...spec.secrets].sort((a, b) => compare(a.name, b.name)),
    env: spec.env,
    // P12.1 D13: an automation without the field keeps the canonical form it had before the field existed.
    ...(spec.connectors ? { connectors: canonicalConnectors(spec.connectors) } : {}),
  };
}

/** Each connector's options put in their canonical form (a repository list has no meaningful order, so a connector sorts it). */
function canonicalConnectors(c: Connectors): Connectors {
  return Object.fromEntries(Object.entries(c).map(([name, value]) => {
    const def = registry.find((d) => d.name === name);
    return [name, def?.hooks({}).options?.(value) ?? value];
  })) as Connectors;
}

export interface CanonicalSpec {
  /** The canonical JSON text. This is what the digest covers and what is stored as JSONB. */
  text: string;
  /** The version id: lower-case SHA-256 hex of `text` (64 characters). */
  versionId: string;
}

export function canonicalSpec(spec: AgentSpec): CanonicalSpec {
  const text = canonicalJson(toCanonicalObject(spec));
  return { text, versionId: versionIdOf(text) };
}

export function versionIdOf(canonicalText: string): string {
  return createHash("sha256").update(canonicalText, "utf8").digest("hex");
}

function sortRules(rules: Rule[]): Rule[] {
  return [...rules].sort((a, b) => compare(a.tool, b.tool) || compare(a.match ?? "", b.match ?? ""));
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
