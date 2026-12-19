// The labels SandboxPlease cannot keep for us: the machine tag of each sandbox, and the image name of each snapshot. The rows are in
// the database (schema.sql sandbox_labels). The server binds its database once, before it serves (src/api/server.ts).

import type { Db } from "../../storage/store.ts";

export type LabelKind = "sandbox" | "snapshot";
const PROVIDER = "sandboxplease";

let bound: Db | undefined;

/** Binds the database the labels are kept in. The server calls it once, before it serves. */
export function bindLabels(db: Db): void {
  bound = db;
}

function store(): Db {
  if (!bound) throw new Error("the sandboxplease labels are not bound: the server binds them at start");
  return bound;
}

export function setLabel(kind: LabelKind, id: string, label: string): void {
  store().run("INSERT OR REPLACE INTO sandbox_labels (provider, kind, object_id, label) VALUES (?, ?, ?, ?)", [PROVIDER, kind, id, label]);
}

export function dropLabel(kind: LabelKind, id: string): void {
  store().run("DELETE FROM sandbox_labels WHERE provider = ? AND kind = ? AND object_id = ?", [PROVIDER, kind, id]);
}

/** Forgets every object of this kind that carries the label: an expired snapshot's name is given to the one that replaces it. */
export function forgetLabelled(kind: LabelKind, label: string): void {
  store().run("DELETE FROM sandbox_labels WHERE provider = ? AND kind = ? AND label = ?", [PROVIDER, kind, label]);
}

/** Each object's label, by id, for one kind. */
export function labelsOf(kind: LabelKind): Map<string, string> {
  const rows = store().query("SELECT object_id, label FROM sandbox_labels WHERE provider = ? AND kind = ?", [PROVIDER, kind]) as { object_id: string; label: string }[];
  return new Map(rows.map((row) => [row.object_id, row.label]));
}

/** The ids of the objects of this kind that carry the label. */
export function idsLabelled(kind: LabelKind, label: string): string[] {
  const rows = store().query("SELECT object_id FROM sandbox_labels WHERE provider = ? AND kind = ? AND label = ?", [PROVIDER, kind, label]) as { object_id: string }[];
  return rows.map((row) => row.object_id);
}
