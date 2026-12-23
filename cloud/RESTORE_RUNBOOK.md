# Restore runbook (P6.3)

Restores one user's data from a daily backup. Use it after a user's object is lost or corrupted. A backup is not a copy of the
user's sandboxes: it holds the control plane's rows only.

## What a backup is

- One file per user per UTC day: `backups/<user_id>/<YYYY-MM-DD>.sealed` in the environment's R2 bucket
  (`agentbase-cloud-backups-staging` or `agentbase-cloud-backups-production`, named in `wrangler.jsonc`).
- Written by the user's own object once a day. Each backup is the whole object: every table, including sessions and tokens.
- The whole file is sealed under the active vault key. Nothing in it is readable without a key in `VAULT_KEYS`: not the email,
  not a sandbox name, not a provider key. Keep those keys outside Cloudflare, as the owner does.
- Kept for `BACKUP_RETENTION_DAYS` days (default 30). The object deletes older ones when it writes the next backup.
- Keep every key a backup was sealed under in `VAULT_KEYS` for as long as that backup can be restored. A key removed too early
  leaves its backups unreadable.
- Deleted with the account (`DELETE /account`).

## Restore one user

1. Find the backup's date in the bucket: Cloudflare dashboard, R2, the bucket, `backups/<user_id>/`.
2. Run the restore. The script asks you to type the user id, then calls the Worker:

   ```bash
   AGENTBASE_URL=https://<worker-origin> AGENTBASE_OPERATOR_KEY=<key> node scripts/restore.ts <user_id> <YYYY-MM-DD>
   ```

   `AGENTBASE_OPERATOR_KEY` is the Worker's `OPERATOR_KEY` setting. It is the only credential the restore takes.
3. Read the answer:

   | Status | Meaning | What to do |
   |---|---|---|
   | 200 `{"restored": true}` | The object now holds the backup's data. | Go to step 4. |
   | 409 `a turn is running` | A turn was running; nothing changed. | Wait for the turn to end, then run again. |
   | 409 `the account is being deleted` | Deletion has begun; nothing changed. | Do not restore. |
   | 409 `the backup has a ... this schema lacks` | The backup was made by an older schema. | Stop and fix the schema first. Nothing changed. |
   | 404 | No backup for that user and date. | Check the date in the bucket. |
   | 422 | The file is not a snapshot of that user. | Do not use that file. |
   | 401 | The operator key is wrong or unset. | Check `OPERATOR_KEY`. |

4. Every device must sign in again. The restore revokes all tokens, so an old backup cannot bring back a token that was revoked
   later. Tell the user to run `agentbase login`.
5. Sandboxes may have been destroyed since the backup. A machine whose sandbox is gone reports that when it is checked
   (`POST /machines/:id/check`). Recreate such machines by hand.

## Staging drill (before launch)

Run this once on staging, and once on production with a test account, before launch. The drill wipes an object and restores it, so
it uses the account's real deletion and the real restore. Deletion also deletes the account's backups, so the drill keeps a copy first.

1. Sign in a test user on staging (`agentbase login`). Create a machine, and add a provider key.
2. Take a backup now. The date comes back in the answer.

   ```bash
   curl -s -X POST "$AGENTBASE_URL/operator/backup" -H "authorization: Bearer $AGENTBASE_OPERATOR_KEY" \
     -H "content-type: application/json" -d '{"user_id":"<user_id>"}'
   ```

3. Copy the backup out of R2, because the next step deletes it:

   ```bash
   npx wrangler r2 object get agentbase-cloud-backups-staging/backups/<user_id>/<date>.sealed --remote --file drill-backup.sealed
   ```

4. Delete the account with the user's admin token. This wipes the object and deletes its backups. Expect `backups_left: []`.

   ```bash
   curl -s -X DELETE "$AGENTBASE_URL/account" -H "authorization: Bearer <admin token>" \
     -H "content-type: application/json" -d '{"confirm":"<account email>"}'
   ```

5. Put the copy back, then restore:

   ```bash
   npx wrangler r2 object put agentbase-cloud-backups-staging/backups/<user_id>/<date>.sealed --remote --file drill-backup.sealed
   AGENTBASE_URL=$AGENTBASE_URL AGENTBASE_OPERATOR_KEY=$AGENTBASE_OPERATOR_KEY node scripts/restore.ts <user_id> <date>
   ```

6. Sign in again, then check that the machines and provider keys are back. The CLI's machine and provider tests must pass against
   staging. Delete the drill's copy, `drill-backup.sealed`, from the working directory.

Done when step 6 passes on staging and on production. Record the date and the environment in the phase doc.
