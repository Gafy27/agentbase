# P21.6 — Lifecycle, git return and credentials

**Goal:** a thread survives idle time; the work comes back as a pushed branch; private repositories clone without leaving a token behind.

## Steps

1. **Suspend and resume.** Suspend after the grace period with no running turn and no pending approval. The next prompt resumes the sandbox and emits one `Resuming sandbox` status.
2. **Gone and provider down.** `SandboxGoneError` ends the prompt with an error naming the branch and whether it was pushed. Provider timeouts retry polling with backoff; when retries are exhausted, the prompt fails with the provider-down text.
3. **Push.** After a turn with new commits, the server pushes `agentbase/<id>`. `--no-push` disables it. The adapter reports the branch in the thread.
4. **Private repos.** The existing GitHub or Bitbucket connection supplies the token to the server's clone, fetch and push execs only, through `GIT_ASKPASS`. Never written to a file or a remote URL. Other hosts are public-only.
5. **Login in the sandbox** (blocked on Q5). Place the login with `deliverSubscription`, remove it at `end`, show the credential mode in machine state, and deny the login path.
6. **Expired login.** Detected from the turn result; text per design section 9.

## Done when

- A thread resumes after a suspend; a destroyed sandbox gives the documented text.
- A test greps the sandbox after a clone and finds no token on disk or in `.git/config`.
- The session's login is gone from the sandbox after `end`.

## Notes

- The login is readable by anything that runs in the sandbox; the setup docs say so next to the steps.
