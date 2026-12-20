// `POST /import` (P3.3): a local account copied into the signed-in cloud account. The CLI opens each sealed value with the local sealKey
// and sends the plaintext once, over HTTPS. This Worker checks every row before it writes any, so one bad row stores nothing. Each value
// is then sealed under the active key, and the rows are written in one transaction in the user's object. A row whose name the account
// already holds is skipped and reported, so a second import writes nothing. Nothing here logs a row or echoes a value.
import { z } from "zod";
import { jsonBody } from "./http";
import { principalOf, userObject, type RouteContext } from "./access";
import { DRIVERS } from "./machines";
import { ACCESS, ForgeDetails, ForgeName } from "./connections";
import { CONNECTION_NAME, LOGIN_PROVIDERS, MAX_KEY_LENGTH, MAX_LOGIN_BYTES, PROVIDER_NAMES, keyringOf, loginFileIssue, type LoginProvider, type ProviderName } from "./providers";
import { sealColumn, type SealedColumn } from "./vault";

/** The most rows of one kind a single import carries. A larger account is imported in parts. */
const MAX_ROWS = 1000;
/** The longest image name a machine may name, as the local install allows. */
const MAX_IMAGE_LENGTH = 200;
/** The longest account a git connection may be stored under. */
const MAX_ACCOUNT_LENGTH = 255;

const ISO_TIME = z.iso.datetime({ offset: true });

// --- Rows as the CLI sends them. The schemas are strict: a field the cloud does not keep (a sandbox id, a session) is refused. ---

const MachineRow = z
  .strictObject({
    name: CONNECTION_NAME,
    provider: PROVIDER_NAMES,
    connection: CONNECTION_NAME.nullable(),
    image: z.string().min(1).max(MAX_IMAGE_LENGTH).nullable(),
    timeout_minutes: z.number().int(),
  })
  .superRefine((row, ctx) => {
    const { min, max } = DRIVERS[row.provider].timeout;
    if (row.timeout_minutes < min || row.timeout_minutes > max) {
      ctx.addIssue({ code: "custom", path: ["timeout_minutes"], message: `must be from ${min} to ${max} for ${row.provider}` });
    }
  });

const SandboxKeyRow = z.strictObject({ provider: PROVIDER_NAMES, name: CONNECTION_NAME, key: z.string().min(1).max(MAX_KEY_LENGTH) });

const LoginRow = z
  .strictObject({
    provider: LOGIN_PROVIDERS,
    credentials: z.string().min(1).max(MAX_LOGIN_BYTES),
    expires_at: ISO_TIME,
  })
  .superRefine(loginFileIssue);

const ConnectionRow = z
  .strictObject({
    connector: ForgeName,
    account: z.string().max(MAX_ACCOUNT_LENGTH),
    details: ForgeDetails,
    access: ACCESS,
    key: z.string().min(1).max(MAX_KEY_LENGTH),
    expires_at: ISO_TIME.nullable(),
    renewal: z.string().min(1).max(MAX_KEY_LENGTH).nullable(),
  })
  .superRefine((row, ctx) => {
    if (row.details.provider !== row.connector) {
      ctx.addIssue({ code: "custom", path: ["details", "provider"], message: "must name the connector" });
    }
  });

/** The body of `POST /import`: one list per table the import copies. */
const ImportBody = z.strictObject({
  machines: z.array(MachineRow).max(MAX_ROWS),
  sandbox_connections: z.array(SandboxKeyRow).max(MAX_ROWS),
  subscriptions: z.array(LoginRow).max(MAX_ROWS),
  connections: z.array(ConnectionRow).max(MAX_ROWS),
});

// --- What the User object writes, and what it reports back. ---

const IMPORT_KINDS = z.enum(["machines", "sandbox_connections", "subscriptions", "connections"]);
export type ImportKind = z.infer<typeof IMPORT_KINDS>;

/** One row the report names: its table, and its name there (a provider's key is named provider/name). */
const ImportItem = z.object({ kind: IMPORT_KINDS, name: z.string() });
export type ImportItem = z.infer<typeof ImportItem>;

const ImportReport = z.object({ imported: z.array(ImportItem), skipped: z.array(ImportItem) });
export type ImportReport = z.infer<typeof ImportReport>;

/** The rows with their values sealed, ready for the User object. */
export interface SealedImport {
  machines: z.infer<typeof MachineRow>[];
  sandbox_connections: { provider: ProviderName; name: string; sealed: SealedColumn }[];
  subscriptions: { provider: LoginProvider; expires_at: string; sealed: SealedColumn }[];
  connections: {
    connector: z.infer<typeof ForgeName>;
    account: string;
    details: ForgeDetails;
    access: z.infer<typeof ACCESS>;
    expires_at: string | null;
    sealed: SealedColumn;
    renewal: SealedColumn | null;
  }[];
}

/** `POST /import`. access.ts has checked the admin scope. Every row is parsed before anything is sealed or written. */
export async function importAccount(ctx: RouteContext): Promise<Response> {
  const principal = principalOf(ctx);
  const body = await jsonBody(ctx.request, ImportBody);
  const keyring = keyringOf(ctx.env);
  const sealed: SealedImport = {
    machines: body.machines,
    sandbox_connections: body.sandbox_connections.map((row) => ({ provider: row.provider, name: row.name, sealed: sealColumn(keyring, row.key) })),
    subscriptions: body.subscriptions.map((row) => ({ provider: row.provider, expires_at: row.expires_at, sealed: sealColumn(keyring, row.credentials) })),
    connections: body.connections.map((row) => ({
      connector: row.connector,
      account: row.account,
      details: row.details,
      access: row.access,
      expires_at: row.expires_at,
      sealed: sealColumn(keyring, row.key),
      renewal: row.renewal === null ? null : sealColumn(keyring, row.renewal),
    })),
  };
  return Response.json(await userObject(ctx.env, principal.user_id).importRows(principal.user_id, sealed));
}
