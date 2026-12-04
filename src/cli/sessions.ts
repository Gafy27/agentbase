// The session list the chat shows and picks from (P13.1 D4, D5). The server filters what the caller may see; this file asks for the
// rows, names them, and turns a picked row or a typed id or title into one session.

import { z } from "zod";
import { SESSION_PAGE_MAX, SessionListing } from "../storage/entities.ts";
import { api } from "./api.ts";
import { CliError } from "./config.ts";

const Id = z.uuid();
/** The title is cut to this width in the picker; the whole first line is kept by the server. */
const TITLE_WIDTH = 60;

/** The server's list, newest activity first. `mine` narrows it to the caller's own sessions; `limit` sets the page. */
export function listSessions(options: { mine?: boolean; limit?: number } = {}): Promise<SessionListing[]> {
  const query = new URLSearchParams(Object.entries(options).map(([key, value]) => [key, String(value)]));
  return api("GET", `/sessions?${query}`, z.array(SessionListing));
}

/** A session id, or the part of one of the caller's titles that names exactly one session. */
export async function resolveSession(ref: string): Promise<string> {
  if (Id.safeParse(ref).success) return ref;
  const needle = ref.toLowerCase();
  const [only, ...more] = (await listSessions({ limit: SESSION_PAGE_MAX })).filter((s) => s.title?.toLowerCase().includes(needle));
  if (!only) throw new CliError(`no session matches "${ref}"`);
  if (more.length > 0) throw new CliError(`${more.length + 1} sessions match "${ref}": use a session id`);
  return only.id;
}

/** One line of the picker. A session that is not the caller's shows no title (P9.1 D5). */
export function describe(s: SessionListing): string {
  const title = (s.title ?? "(not yours)").slice(0, TITLE_WIDTH);
  return `${title}  ${s.agent ?? "no automation"}  ${s.status}  ${s.last_activity.slice(0, 16).replace("T", " ")}`;
}
