// Operator-only commands (P1.2 D5, P9.1 D6). The operator acts outside any org, so this is how an org gets its first owner.
//   DATABASE_URL=postgres://... npm run bootstrap -- <org name>           create an org, its first key and an owner invite
//   DATABASE_URL=postgres://... npm run bootstrap -- invite <org name>    an owner invite for an org that already exists
// The key and the invite code are shown once; only their hashes are stored. Whoever signs up with the code owns the org.

import pg from "pg";
import { z } from "zod";
import { DEFAULT_KEY_DAYS } from "./entities.ts";
import { createInvite, createKey, createOrg, many, migrate, NotFoundError, type Db } from "./store.ts";

const INVITE_DAYS = 7;
const { DATABASE_URL } = z.object({ DATABASE_URL: z.url() }).parse(process.env);

async function ownerInvite(db: Db, org: string): Promise<string> {
  const { code, expires_at } = await createInvite(db, org, null, "owner", null, INVITE_DAYS);
  return `owner invite ${code}\nIt works once, until ${expires_at}: sign up with it at the login page, in the invite code field.`;
}

const db = new pg.Pool({ connectionString: DATABASE_URL });
try {
  await migrate(db);
  const [first, ...rest] = process.argv.slice(2);
  if (first === "invite") {
    const [org] = await many(db, z.object({ id: z.uuid() }), "SELECT id FROM orgs WHERE name = $1", [rest.join(" ")]);
    if (!org) throw new NotFoundError(`no org named ${rest.join(" ")}`);
    console.log(await ownerInvite(db, org.id));
  } else {
    const org = await createOrg(db, process.argv[2] ?? "");
    const { key } = await createKey(db, org.id, null, DEFAULT_KEY_DAYS);
    console.log(`org ${org.id}\nkey ${key}\nThe key is shown once; only its hash is stored. It expires in ${DEFAULT_KEY_DAYS} days.\n${await ownerInvite(db, org.id)}`);
  }
} finally {
  await db.end();
}
