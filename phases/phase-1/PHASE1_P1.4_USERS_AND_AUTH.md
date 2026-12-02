# P1.4 Users and built-in authentication: email, password and server-side sessions

Status: draft (architecture pass 1, 2026-12-02). Not reviewed. No D is BINDING. Gates Q19–Q21 open. Blocker B-27 open.
Depends on: [P1.2](PHASE1_P1.2_STORAGE_AND_KEYS.md), [P1.3](PHASE1_P1.3_SESSION_API.md), [P4.1](../phase-4/PHASE4_P4.1_CLI.md); research [Authentication, password storage and sessions (OWASP)](indexing/AUTH_AND_OWASP.md).

## Design explained

A person signs up with an email address and a password. That creates a user and a new organization, and the user is that organization's owner. There is no Clerk, Auth0, WorkOS or other external identity provider. The service stores the password with Argon2id, never in the clear, and authenticates later requests with a server-side session or a CLI token, each an opaque random value stored only as a hash ([D1](#d1--built-in-email-and-password-no-external-idp), [D2](#d2--signup-creates-the-user-and-a-new-organization), [D3](#d3--passwords-are-stored-with-argon2id), [D4](#d4--server-side-sessions-and-cli-tokens-are-opaque-and-stored-hashed)). [pass 1]

For example, a developer opens the CLI and runs `login`. The CLI starts a listener on the loopback interface and opens the service's small login page in the browser. The developer types their email and password, or creates an account on the same page if they are new. The service checks the password, creates a short-lived one-time code, and redirects the browser to the CLI's localhost callback with that code. The CLI exchanges the code for a CLI token, stores the token in its config file, and later sends it on every API call. A machine such as CI does not use this path: it keeps using an organization API key ([D5](#d5--the-cli-logs-in-through-a-browser-handoff-to-localhost), [D6](#d6--organization-api-keys-remain-for-machine-use)). [pass 1]

Web browser use of the API, when a web surface exists later, carries the session in an HttpOnly cookie. v1 does not ship a web product, but it does ship this login page because the CLI handoff needs it. Login attempts are rate limited and locked after repeated failures. Email verification, password reset, Google sign-in, SSO, MFA and inviting a second person are not in v1 ([D7](#d7--login-attempts-are-throttled-and-errors-are-generic)). [pass 1]

## Context and scope

P1.2 pass 1 kept auth to checking organization API keys and rejected self-serve signup as out of scope. The owner asked for user login, built in, with no external identity provider (t496u). This unit adds users, login sessions and CLI tokens. Chat sessions stay the entity named "session" in P1.2 and P1.3; login state uses the names **login session** and **CLI token** so the two are never confused.

The rules below follow the OWASP Authentication, Password Storage and Session Management cheat sheets (read 2026-12-02; links in the research note). Where v1 deliberately departs, the departure is named.

## Goals and non-goals

**Goals**

- **G1 —** A person can sign up, log in, use the CLI as themselves, and log out, without an external identity provider. [pass 1]
- **G2 —** A stolen database copy yields no password, no login-session value, no CLI token and no organization API key. [pass 1]

**Non-goals**

- Email verification, password reset and change-email flows (they need a mail sender v1 does not have; see [Email and recovery](#email-and-recovery)).
- Google sign-in, SSO, MFA, passkeys and federated identity.
- Inviting a second person into an organization (Q19). Roles other than "the one owner of this organization".
- A web product surface (chat UI, dashboard). The login page is only for signup and the CLI handoff.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Users | Email, password hash, organization, owner flag | Signup creates a user and an org; login succeeds or fails generically | P1.2 org row |
| Login sessions | Hash of an opaque token, expiry, revoked time, user | Cookie on the login page; revoked on logout or expiry | Users |
| CLI tokens | Hash of an opaque token, expiry, revoked time, user | Issued after the localhost callback (or a device-code flow, Q20); revoked on `logout` | Users |
| Auth API | Signup, login, logout, code exchange, revoke | Used by the login page and the CLI; not one of P1.3's six chat calls | P1.3 caller's org |
| Login throttle | Failed-attempt counters and lockouts | Limits guessing; same generic error when locked | Users |

## Decisions and rationale

### D1 — Built-in email and password, no external identity provider

Authentication is implemented in the service. There is no Clerk, Auth0, WorkOS or other identity provider in v1 or as a hidden dependency. The username is the email address, stored in a normal form (trimmed, lower-cased). The user's public id is a random identifier, not a sequential number, so ids are not guessable ([Authentication cheat sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html), User IDs). [pass 1]

### D2 — Signup creates the user and a new organization

Submitting a new email and a password creates a user row and a new organization in one transaction. That user is the organization's owner. This is the minimal way for a person to belong to an organization: there is no pre-created org to join, and no invite step in v1. There are no roles beyond that owner, and with one user per organization there is no member role to design. How a second person joins is Q19. An operator can still create or repair an organization directly in the database as an escape hatch (P1.2 D5). [pass 1]

### D3 — Passwords are stored with Argon2id

The password is never stored in the clear or encrypted so it can be decrypted. It is hashed with Argon2id, a unique random salt per password, at or above the OWASP minimum of 19 MiB of memory, 2 iterations and 1 degree of parallelism ([Password Storage cheat sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)). Verification uses the language or framework's password-verify function, or a constant-time comparison if that is all that is available ([Authentication cheat sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html), Compare Password Hashes). Parameters are stored with the hash so they can be raised later. [pass 1]

Length and composition follow the same cheat sheet and NIST guidance it cites: a minimum of 15 characters, because v1 has no MFA and shorter passwords are considered weak; a maximum of at least 64 characters, with no silent truncation; all characters including unicode and whitespace allowed; no composition rules that require a mix of classes. New passwords are rejected if they appear on a common- or breached-password blocklist. [pass 1]

### D4 — Server-side sessions and CLI tokens are opaque and stored hashed

After a successful password check, the service creates a login session (for the browser) or, after the CLI exchange, a CLI token. In both cases the value given to the client is an opaque random string from a cryptographic generator, with at least 128 bits of entropy and preferably 160 bits or more. The database stores a one-way hash of that value (a fast hash such as SHA-256 is enough for a high-entropy random verifier; a password hash is unnecessary) and never the raw value. Lookup uses a public identifier plus a constant-time compare of the verifier hash ([Session Management cheat sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html), Server-Side Session Token Storage). [pass 1]

A login session for the browser is sent as a cookie with HttpOnly, Secure and SameSite=Strict, a path of `/`, and a short, non-descriptive name (a `__Host-` prefix when the host can set it). Tokens are not stored in web storage. The session has a server-side expiry (Q21). Logout, expiry or an explicit revoke invalidates the row; deleting the cookie alone is not enough, because a stolen copy would still work until the server forgets it. A new login session is issued after authentication (the session is not reused from before login), which is the usual defence against session fixation. [pass 1]

A CLI token is the same kind of server-side credential, issued to the CLI instead of a cookie, with a longer lifetime (Q21) and revoked by `logout` or by the owner. The CLI stores the raw token in its config file, with permissions limited to the user, and sends it as a bearer token. It is not an organization API key. [pass 1]

### D5 — The CLI logs in through a browser handoff to localhost

The recommended CLI login is a browser handoff. The CLI binds a port on 127.0.0.1, opens the service login page with a redirect back to that listener, and waits. After a successful password check the service redirects the browser to the localhost callback with a one-time, short-lived authorization code. The CLI exchanges the code, over TLS to the API, for a CLI token. The browser cookie, if any, stays on the API host; it is not what the CLI uses, and it would not be sent to localhost anyway. [pass 1]

The login page is a small HTML form for signup and login only. It is not the web product surface listed as out of v1; it exists so the handoff has somewhere to type a password. [pass 1]

The alternative is a device-code flow: the CLI prints a URL and a short code; the person opens the URL on any device, logs in, and confirms; the CLI polls until a token is issued. That is better when there is no local browser (for example an SSH session). It is Q20, not the v1 default, because the expected user is on their own machine with a browser, and the handoff is one fewer step. [pass 1]

### D6 — Organization API keys remain for machine use

Every authenticated API call presents exactly one of: a login-session cookie, a CLI token, or an organization API key. A user credential acts as that user in their organization. An organization API key acts as the organization with no user, which is the path for CI and other machines. A subscription login for Claude or Codex belongs to the user who connected it, not to an API key (P3.3 D2). A run started with only an organization API key uses the organization's model key from the spec, not a person's plan. [pass 1]

If a process has both an organization API key in the environment and a CLI token in the config file, the environment key wins, so automation does not accidentally run as a person. [pass 1]

### D7 — Login attempts are throttled and errors are generic

Failed logins are counted against the account, not only the source address, and also rate limited per source address so unknown emails cannot be stuffed without limit ([Authentication cheat sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html), Login Throttling and Account Lockout). After a small number of failures in an observation window, further attempts on that account are refused for a lockout duration, or the delay grows exponentially. The same generic error and the same HTTP status are returned when the email is unknown, the password is wrong, or the account is locked: a message of the form "Login failed; Invalid user ID or password." Timing is kept similar, including a dummy password hash when the email is unknown, so the response does not enumerate accounts. Lockouts are logged. Care is taken so that locking accounts is not an easy denial-of-service; with no password-reset email in v1, an operator can clear a lockout. [pass 1]

Signup of an address that is already used also returns a generic failure ("could not create the account"), not "that email is taken." [pass 1]

## Email and recovery

The Authentication cheat sheet says users may use an email address as a username provided the email is verified during sign-up. Password reset also needs a mail sender, and the cheat sheet's safe messaging for reset and registration assumes an email is sent.

v1 has no mail sender, and the owner asked to keep the design minimal. Email verification and password reset are therefore **not in v1**. They are not required to ship a private, password-authenticated product, but skipping them has costs that must be accepted: a typo in the email cannot be proven; someone could sign up with an address they do not control; a forgotten password cannot be self-served. The escape hatch is an operator setting a new password hash (and clearing a lockout) directly. Adding verification and reset later means adding transactional email, and should follow the cheat sheet's generic wording for those messages. [pass 1]

## Invariants

- **L1 —** No password, login-session value, CLI token or organization API key is ever stored in the clear in Postgres, in an event, or in a log. [pass 1]
- **L2 —** A revoked or expired login session or CLI token fails at once and cannot be reused. [pass 1]
- **L3 —** There is no external identity provider in the path of signup or login. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q19 | One user per organization in v1 (proposed), or an owner can issue a one-time invite code (no email) that a second person redeems as a member | Invites by email need a mail sender, which v1 does not have. A second person needs at least an owner/member distinction | D2 | Owner gate: A one user per org, no invites, no member role; B invite codes and a member role |
| Q20 | CLI login by browser handoff to localhost (proposed), or by device code | Device code helps when there is no local browser (SSH). The expected v1 user is on their own machine | D5 | Owner gate: A localhost handoff; B device code; C both, more work |
| Q21 | Login-session lifetime of 12 hours idle and 7 days absolute, and a CLI token lifetime of 90 days or until logout (proposed) | The Session Management cheat sheet requires server-side expiry but does not pick these numbers | D4, D5 | Owner gate: accept the proposed lifetimes, or pick others |
| B-27 | Whether the host chosen in Q8 terminates TLS so that Secure cookies and HSTS can be set for the login page, as the Session Management cheat sheet requires for the whole session | Depends on Q8 | D4, D5 | Host TLS and cookie docs once Q8 is answered |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-02 | draft | G1–G2, D1–D7, L1–L3, Q19–Q21, B-27 | First pass: built-in email and password, signup creates an org, Argon2id, hashed server-side sessions and CLI tokens, localhost CLI handoff, API keys for machines, login throttling. Email verification, reset, Google, SSO and MFA out of v1 | External identity providers (Clerk, Auth0, WorkOS), as the owner ruled out (t496u). Device code as the v1 default (kept as Q20). Email invites in v1 (no mail sender). Putting real session values in Postgres | owner, t496u (built-in login, no IdP, users and orgs, hashed sessions, CLI handoff or device code, keep org API keys); D1–D7 proposed by designer, not reviewed |
| 2 | 2026-12-02 | draft, implemented | D1–D7 as cut below, Q21 | Implemented in `src/auth` with zod, and in `schema.sql`. Cut: browser login sessions and their cookie (no v1 surface reads them; add back with the web product); the owner flag (always true with one user per org); the org-name input (the org is named after the email); the separate login-code and CLI-token tables (one `tokens` table, with `kind`); separate account and address throttles (one `login_throttle` table, one rule). CLI tokens and login codes use the same secret format and hashing as org API keys, so L1 covers them. Q21 lifetimes used as proposed (code 60 s, CLI token 90 days). Not built: the common/breached password blocklist (D3), lockout logging (D7), device code (Q20). | Browser login sessions in v1; the owner column | owner, implementation request (zod, delete code and hardcoded values where possible) |
