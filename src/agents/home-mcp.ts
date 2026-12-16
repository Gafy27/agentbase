// The one merge of an agent's user-scope MCP config (AgentProvider.homeMcp): it sets or removes the one entry agentbase manages and keeps the
// rest of the file. JSON is edited in place by a JSON-with-comments editor, so every other byte stays where it was. TOML has no such editor
// here, so the managed table's lines are replaced as text and the file is parsed before and after: a file that does not parse is refused,
// and so is an edit whose result does not parse back to the same content apart from the managed entry. Nothing here knows an agent's name.

import { parse as parseJsonc, parseTree, type Node, type ParseError } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { createHash } from "node:crypto";
import type { HomeMcp } from "./agent.ts";

/** A config file that cannot be edited safely: it does not parse, or the edit would change more than the managed entry. The message says why. */
export class HomeFileError extends Error {}

type Doc = Record<string, unknown>;
const isDoc = (v: unknown): v is Doc => typeof v === "object" && v !== null && !Array.isArray(v);

/** A JSON value with its object keys sorted, as a string: two entries with the same content compare equal whatever their key order. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isDoc(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  return JSON.stringify(value);
}

/** The hash of an entry's canonical form: what agentbase records as the entry it placed. It never holds the credential itself. */
export const entryHash = (entry: unknown): string => createHash("sha256").update(canonical(entry), "utf8").digest("hex");

/** The entry as the file has it: undefined when the file has none (or no file), the raw value otherwise. Throws when the file does not parse. */
export function entryIn(spec: HomeMcp, text: string | null, name: string): unknown {
  if (text === null || text.trim() === "") return undefined;
  const doc = spec.format === "json" ? parseJsonDoc(text) : parseTomlDoc(text);
  return entryAt(doc, spec.path, name);
}

/**
 * The file's text with the managed entry set to `value`, or removed when `value` is null. `text` is null for a file that does not exist yet.
 * Every other key, table and comment is kept. Throws HomeFileError when the file does not parse or the edit would change anything else.
 */
export function withEntry(spec: HomeMcp, text: string | null, name: string, value: Record<string, unknown> | null): string {
  const before = text === null || text.trim() === "" ? {} : spec.format === "json" ? parseJsonDoc(text) : parseTomlDoc(text);
  const out = spec.format === "json" ? editJson(spec, text, name, value) : editToml(spec, text, name, value);
  const after = spec.format === "json" ? parseJsonDoc(out) : parseTomlDoc(out);
  const got = entryAt(after, spec.path, name);
  if (value === null ? got !== undefined : canonical(got) !== canonical(value)) throw new HomeFileError("the edit did not set the entry it was asked for");
  if (canonical(withoutEntry(before, spec.path, name)) !== canonical(withoutEntry(after, spec.path, name))) {
    throw new HomeFileError("the edit would change content other than the managed entry");
  }
  return out;
}

const entryAt = (doc: Doc, path: readonly string[], name: string): unknown => {
  let node: unknown = doc;
  for (const key of path) {
    if (!isDoc(node)) return undefined;
    node = node[key];
  }
  if (!isDoc(node)) return undefined;
  return node[name];
};

/**
 * A copy of the document without the managed entry, for the check that nothing else changed. A container the removal leaves empty is dropped
 * too: an empty `mcpServers` a removal leaves is the same as the file never having one.
 */
function withoutEntry(doc: Doc, path: readonly string[], name: string): Doc {
  const copy = structuredClone(doc);
  const chain: [Doc, string][] = [];
  let node: unknown = copy;
  for (const key of path) {
    if (!isDoc(node)) return copy;
    chain.push([node, key]);
    node = node[key];
  }
  if (!isDoc(node)) return copy;
  delete node[name];
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const [parent, key] = chain[i]!;
    const child = parent[key];
    if (!isDoc(child) || Object.keys(child).length > 0) break;
    delete parent[key];
  }
  return copy;
}

function parseJsonDoc(text: string): Doc {
  const errors: ParseError[] = [];
  const value = parseJsonc(text, errors);
  if (errors.length > 0 || !isDoc(value)) throw new HomeFileError("the agent's config file is not a JSON object");
  return value;
}

function parseTomlDoc(text: string): Doc {
  try {
    return parseToml(text) as Doc;
  } catch {
    throw new HomeFileError("the agent's config file is not valid TOML");
  }
}

/**
 * JSON is edited by splicing the text at the offsets the parser gives: the one member is inserted, replaced or removed, and every other byte
 * stays where it was. A general editor would re-format the object it changes, and the person's other servers with it.
 */
function editJson(spec: HomeMcp, text: string | null, name: string, value: Record<string, unknown> | null): string {
  // A file that is missing or blank starts as an empty object: the edit then creates the path it needs.
  const base = text === null || text.trim() === "" ? "{}\n" : text;
  parseJsonDoc(base);
  const root = parseTree(base);
  if (root === undefined || root.type !== "object") throw new HomeFileError("the agent's config file is not a JSON object");
  const parent = objectNodeAt(root, spec.path);
  const member = parent?.children?.find((p) => p.children?.[0]?.value === name);
  if (value === null) return member === undefined || parent === null ? base : removeMember(base, parent, member);
  if (member !== undefined) return replaceMember(base, member, value);
  return insertJson(base, [...spec.path, name], value);
}

/** The indentation of the line a position is on, or null when something other than blanks comes before it on that line. */
function lineIndent(text: string, offset: number): string | null {
  const from = text.lastIndexOf("\n", offset - 1) + 1;
  const pre = text.slice(from, offset);
  return /^[ \t]*$/.test(pre) ? pre : null;
}

/** The member without its comma and the space before or after it. An object left empty is `{}`. */
function removeMember(text: string, obj: Node, member: Node): string {
  const members = obj.children ?? [];
  const i = members.indexOf(member);
  if (members.length === 1) return `${text.slice(0, obj.offset + 1)}${text.slice(obj.offset + obj.length - 1)}`;
  if (i > 0) {
    const prev = members[i - 1]!;
    return text.slice(0, prev.offset + prev.length) + text.slice(member.offset + member.length);
  }
  return text.slice(0, member.offset) + text.slice(members[1]!.offset);
}

/** The member's value replaced, the member's key and everything else kept. */
function replaceMember(text: string, member: Node, value: unknown): string {
  const old = member.children![1]!;
  const indent = lineIndent(text, member.offset) ?? "";
  return text.slice(0, old.offset) + jsonAt(value, indent) + text.slice(old.offset + old.length);
}

/** The object node at a path of a JSON document, or null when the path is not there. Throws when something on it is not an object. */
function objectNodeAt(root: Node, path: readonly string[]): Node | null {
  let node: Node | undefined = root;
  for (const key of path) {
    const prop: Node | undefined = node?.children?.find((p) => p.children?.[0]?.value === key);
    node = prop?.children?.[1];
    if (node === undefined) return null;
    if (node.type !== "object") throw new HomeFileError(`the agent's config has ${key} where an object is expected`);
  }
  return node ?? null;
}

/** The text of a value written as the file's own lines, indented to sit at `indent`. */
const jsonAt = (value: unknown, indent: string): string => JSON.stringify(value, null, 2).split("\n").join(`\n${indent}`);

/** `value` set at `path`, where the path's last key is new: its object is found (or the first missing one is created) and the key is spliced in. */
function insertJson(text: string, path: readonly string[], value: unknown): string {
  const root = parseTree(text);
  if (root === undefined || root.type !== "object") throw new HomeFileError("the agent's config file is not a JSON object");
  // The deepest object that exists on the path; the rest of the path is created inside it.
  let depth = 0;
  let parent: Node = root;
  while (depth < path.length - 1) {
    const next = objectNodeAt(root, path.slice(0, depth + 1));
    if (next === null) break;
    parent = next;
    depth += 1;
  }
  let nested: unknown = value;
  for (let i = path.length - 1; i > depth; i -= 1) nested = { [path[i]!]: nested };
  const key = path[depth]!;
  const outer = lineIndent(text, parent.offset) ?? "";
  const inner = `${outer}  `;
  const member = `${JSON.stringify(key)}: ${jsonAt(nested, inner)}`;
  const children = parent.children ?? [];
  if (children.length > 0) {
    const last = children[children.length - 1]!;
    const at = last.offset + last.length;
    return `${text.slice(0, at)},\n${lineIndent(text, last.offset) ?? inner}${member}${text.slice(at)}`;
  }
  const close = parent.offset + parent.length - 1;
  return `${text.slice(0, parent.offset + 1)}\n${inner}${member}\n${outer}${text.slice(close)}`;
}

/** A TOML key as written: bare when it can be, quoted otherwise. */
const tomlKey = (key: string): string => (/^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key));

/** A TOML value: strings as JSON strings (a valid TOML basic string), tables as inline tables. A null has no TOML form. */
function tomlValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(", ")}]`;
  if (isDoc(value)) {
    const pairs = Object.entries(value).map(([k, v]) => `${tomlKey(k)} = ${tomlValue(v)}`);
    return pairs.length === 0 ? "{}" : `{ ${pairs.join(", ")} }`;
  }
  throw new HomeFileError("a value has no TOML form");
}

/** The lines of one table: its header, then one line per key. */
const renderTable = (path: readonly string[], value: Doc): string[] => [
  `[${path.map(tomlKey).join(".")}]`,
  ...Object.entries(value).map(([k, v]) => `${tomlKey(k)} = ${tomlValue(v)}`),
];

/** A table header's path, or null for a line that is not one (comments, pairs, array-of-tables headers). */
function headerPath(line: string): string[] | null {
  const m = /^\s*\[(?!\[)([^\]]+)\]\s*(?:#.*)?$/.exec(line);
  if (!m) return null;
  return m[1]!.split(".").map((part) => part.trim().replace(/^"(.*)"$/, "$1"));
}

function editToml(spec: HomeMcp, text: string | null, name: string, value: Record<string, unknown> | null): string {
  const source = text ?? "";
  parseTomlDoc(source);
  const lines = source === "" ? [] : source.replace(/\n$/, "").split("\n");
  const tablePath = [...spec.path, name];
  // Header lines, skipping the body of a multi-line string (a line inside one may look like a header).
  const headers: { at: number; path: string[] }[] = [];
  let inString: string | null = null;
  lines.forEach((line, at) => {
    if (inString === null) {
      const path = headerPath(line);
      if (path) headers.push({ at, path });
    }
    for (const delim of ['"""', "'''"]) {
      const count = line.split(delim).length - 1;
      if (count % 2 === 1) inString = inString === null ? delim : inString === delim ? null : inString;
    }
  });
  const managed = headers.filter((h) => h.path.length >= tablePath.length && tablePath.every((k, i) => h.path[i] === k));
  // A managed table's lines run to the next header; the comments just above that header belong to it, not to the managed table.
  const sections = managed.map(({ at }) => {
    const next = headers.find((h) => h.at > at);
    let end = next ? next.at : lines.length;
    while (end > at + 1 && /^\s*(#.*)?$/.test(lines[end - 1]!)) end -= 1;
    return { start: at, end };
  });
  if (sections.length === 0 && value !== null && entryAt(parseTomlDoc(source), spec.path, name) !== undefined) {
    throw new HomeFileError("the entry is written in a form agentbase does not edit (not as its own table)");
  }
  if (value === null) {
    if (sections.length === 0) return source;
    // The blank line that separated the entry from what came before it goes with it, so adding and removing the entry round-trips. With no
    // blank line before it (the entry opens the file), the blank lines after it go instead, so the next table does not start the file.
    const drop = new Set(sections.flatMap((s) => {
      const lead = s.start > 0 && lines[s.start - 1]!.trim() === "";
      let to = s.end;
      if (!lead) while (to < lines.length && lines[to]!.trim() === "") to += 1;
      const from = lead ? s.start - 1 : s.start;
      return Array.from({ length: to - from }, (_, i) => from + i);
    }));
    const kept = lines.filter((_, i) => !drop.has(i));
    // A file that did not start with a blank line does not start with one after the removal.
    while (kept.length > 0 && kept[0]!.trim() === "" && lines[0]!.trim() !== "") kept.shift();
    return joinLines(kept);
  }
  const rendered = renderTable(tablePath, value);
  if (sections.length === 0) {
    const sep = lines.length > 0 && lines[lines.length - 1]!.trim() !== "" ? [""] : [];
    return joinLines([...lines, ...sep, ...rendered]);
  }
  // The first section takes the rendered table; any later section of the same entry goes.
  const first = sections[0]!;
  const drop = new Set(sections.slice(1).flatMap((s) => Array.from({ length: s.end - s.start }, (_, i) => s.start + i)));
  const out: string[] = [];
  lines.forEach((line, i) => {
    if (i === first.start) out.push(...rendered);
    else if (i >= first.start && i < first.end) return;
    else if (!drop.has(i)) out.push(line);
  });
  return joinLines(out);
}

const joinLines = (lines: string[]): string => (lines.length === 0 ? "" : `${lines.join("\n")}\n`);
