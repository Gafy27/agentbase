# Open questions

Each decision the brief did not give is listed here in the kit's gate format (`policy/decisions.md`). The specs mark the affected clauses "pending Qn". None of these has been picked: each needs Gabriel's answer before its clause can become BINDING. Blocker ids (B-n) are in the specs.

**Q1. Where does the job row live: on the machine row, or in its own table?** (P1.2 D5, B-4)
- A — On `machines`: add an `intent` column, and the status plus intent is the job. Cost: two more columns on the six-table schema.
- B — A separate jobs table. Cost: a seventh or eighth table, and a join on every claim.
- **Recommend A**, because one machine has at most one open job (P1.2 L2), so a separate table only adds a join and a consistency rule.

**Q2. Is ciphertext of the model credential at rest, until the provisioner claims it, acceptable under "never stored server-side"?** (P1.1 D3, P1.2 D3, B-2)
- A — Yes. It is sealed at the edge to the provisioner's public key, kept in a short-lived `machine_bootstraps` table, deleted at `ready`, at `failed` or at its TTL. Cost: a stored ciphertext and one more table.
- B — No. The desktop delivers the credential directly to the machine once it is reachable. Cost: a desktop-to-machine channel, which is close to the PTY and attach infrastructure F8 rules out.
- **Recommend A**, because an asynchronous provisioner (F3) cannot receive a per-request secret any other way without the edge calling it synchronously (forbidden by F2).

**Q3. Add lease and attempt columns to `machines`?** (P1.2 D4, B-3)
- A — Add `status_at`, `lease_until` and `attempts` (appendix Part B). Cost: deviates from the briefed column list.
- B — Derive stuckness from the latest status event. Cost: a heavier cron query and no real lease, so a slow provisioner and a dead one look the same.
- **Recommend A**, because crash recovery needs a lease the claim can test atomically.

**Q4. Re-send the model credential on every resume?** (P1.1 D3)
- A — Yes, in a fresh sealed bootstrap. Cost: the credential crosses the edge once per resume.
- B — No; rely on the machine's disk keeping it. Cost: a stale or rotated login after a long pause, and behavior that varies by provider.
- **Recommend A**, because the keychain holds the current login and a resume already needs a new bootstrap for the machine token.

**Q5. May the edge call third parties inline for OAuth callbacks, git mint and Composio connect links?** (P1.3 ⚑ routes, P1.4 D3)
- A — Yes, for exactly those three. Each is short, stateless and writes at most one row. Cost: "verify, validate, insert a job row, return" gets three named exceptions.
- B — Route them through job rows, with the desktop or helper polling. Cost: OAuth codes expire within minutes, and a git push would wait on a poll.
- **Recommend A**, because an OAuth code exchange and a mid-run token refresh cannot wait for a queue.

**Q6. Where do GitLab and Bitbucket refresh tokens live, given "no credential vault is built"?** (P1.4 D1)
- A — In Supabase Vault (an existing Supabase feature), with `credential_ref` as the secret id. Cost: we depend on Vault's encryption and key management.
- B — Encrypted with an edge-held key in our own table. Cost: that is building a credential vault, which is excluded.
- **Recommend A**, because it uses F1's platform and builds nothing.

**Q7. The Composio identity mapping is a seventh table. Amend "six tables"?** (P1.5 D3)
- A — Yes: `composio_identities`, as the brief's own Composio rule requires. Cost: seven tables, or eight with Q2.
- B — Use our user id as the Composio user id, with no table. Cost: breaks the brief's "keep our own table" rule and ties our id to Composio's.
- **Recommend A**, because the brief requires the mapping and the OSS code already has it.

**Q8. Automatic idle pause?** (P1.2 D2 step 5)
- A — None in this phase: pause is user-driven, plus the provider's own safety-net timeout. Cost: machines run (and cost money) until paused.
- B — The cron enqueues a pause after an idle signal. Cost: no activity signal exists yet in the cloud tier.
- **Recommend A**, until the provisioner work defines an activity signal.

**Q9. Delete machines paused longer than a set age?** (P1.2 D6 job 7)
- A — Never automatically; write an event and show a banner. Cost: storage cost at the provider.
- B — Auto-delete after a configured number of days. Cost: data loss with no pricing or retention policy to point to.
- **Recommend A**, until a retention policy exists.

**Q10. Does anything consume job rows before the provisioner is designed?** (P1.2 B-5)
- A — Nothing: creates end in `requested`, then `failed` after the configured wait. Cost: no end-to-end cloud machine yet.
- B — A temporary consumer reusing the OSS adapter. Cost: that is provisioning, which Gabriel deferred.
- **Recommend A** for this design; revisit when provisioning is reopened.

**Q11. How does a person work on a cloud machine (agent sessions, turns, terminal) when F8 builds no PTY infrastructure?** (P1.1 D4)
- A — Out of this phase: Phase 1 covers machine management, git and tools. Sessions get their own design after provisioning. Cost: Phase 1 alone does not run an agent turn.
- B — The desktop drives sessions directly over the provider's native access. Cost: it depends on the deferred provider choice.
- **Recommend A**, with the next phase as "cloud sessions".

**Q12. Make create idempotent with a machine id the client generates?** (P1.2 D4, P1.3)
- A — Yes: the desktop sends a fresh UUID, and a retry is a no-op. Cost: the server must refuse an id that already belongs to another user.
- B — The server picks the id, and an idempotency key header is stored. Cost: one more stored value per request.
- **Recommend A**, because it needs no extra storage.

**Q13. How is the `users` row created?**
- A — A database trigger on Supabase sign-up. Cost: SQL that lives outside the edge.
- B — An upsert by the edge on the first request. Cost: every route must tolerate a missing row.
- **Recommend A**, so that every foreign key holds from the first request.

**Q14. Allow owners to write `tool_grants` directly through RLS?**
- A — No: edge-only writes, as the appendix is written. Cost: one route per change.
- B — Yes. Cost: a second validation boundary, and a slug the config does not know could be stored.
- **Recommend A**, to keep one validation boundary.

**Q15. `GIT_TOKEN` when a machine has more than one forge?** (P1.4 D2)
- A — Per-forge variables named from the registry, with the helper choosing by host. `GIT_TOKEN` is kept as the name when exactly one forge is connected. Cost: a naming rule to document.
- B — One forge per machine. Cost: a limit on users of several forges.
- **Recommend A.**

**Q16. Self-managed forges (GitHub Enterprise Server, GitLab self-managed, Bitbucket Data Center) in the cloud tier?** (P1.4)
- A — Public forges only in this phase. Cost: enterprise users stay on self-hosted mode.
- B — Support them. Cost: an App or OAuth registration per instance, and network reachability from the edge.
- **Recommend A.**

**Q17. The Composio credential written to the machine reaches the whole Composio project (B-1). How do we contain it?** (P1.5)
- A — Create sessions with a scoped project API key that has only the session tool-execution permission. Keep `composio.sessionHorizonSeconds` short so the cron rotates sessions. Run single-user only, and gate the second user on Composio confirming a session-scoped credential or an equivalent. Cost: multi-user waits on a vendor answer.
- B — One Composio project per user. Cost: a key per user to manage, which is close to a credential vault.
- C — Proxy MCP through our edge so the machine never sees the key. Cost: that is an MCP gateway, excluded by F8.
- **Recommend A**, and ask Composio first; it is the only option that stays inside F5 and F8.

**Q18. How does the Worker reach Postgres?** (P1.3)
- A — Supabase's HTTPS data API with the service role, with each multi-row write (machine, job, bootstrap, event) as one Postgres function called once. Cost: transaction logic lives in SQL functions.
- B — A direct Postgres connection from the Worker (Hyperdrive or TCP sockets). Cost: a Cloudflare product the brief neither lists nor forbids.
- **Recommend A**, because it needs no product outside F1 and F2.
