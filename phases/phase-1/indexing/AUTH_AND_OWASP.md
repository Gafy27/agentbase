# Authentication, password storage and sessions (OWASP)

**Kind:** synthesis
**Source:** [Authentication Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html), [Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html), [Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html), fetched 2026-12-02
**Concerns:** Phase 1 objective; how built-in login should store passwords and sessions
**Verdict axis:** proposal
**Status:** draft

Tags: [S] stated in the cited cheat sheet; [I] inference by this note.

**Question:** What do the OWASP Authentication, Password Storage and Session Management cheat sheets require of a small, built-in email-and-password login, and where would a v1 without mail or MFA have to depart?

## Answer in plain language

Passwords must be stored with a slow, memory-hard hash, not in the clear and not with a fast hash such as SHA-256. The first recommendation is Argon2id with a minimum of 19 MiB of memory, 2 iterations and 1 degree of parallelism, and a unique salt per password. Sessions must be unguessable opaque values; if the session store might be read, store a hash of the value, not the value itself. Browser sessions belong in an HttpOnly, Secure, SameSite=Strict cookie, not in web storage. Login and signup must not reveal whether an email exists, and repeated failures must be throttled, with failed-attempt counts tied to the account. [S]

The Authentication cheat sheet also says an email used as a username should be verified at sign-up, that passwords shorter than 15 characters are weak when MFA is off, and that password reset is a separate flow with its own generic messages. A v1 that has no mail sender cannot verify email or reset a password by email. That is a departure, not a contradiction of the hashing and session rules. [S] [I]

## Why it matters for this project

The owner asked for built-in login with no external identity provider (t496u). These three cheat sheets are the bar P1.4 should meet, and the place to record the mail-related cuts. [I]

## How it works

On signup the service hashes the password with Argon2id and stores the hash, the parameters and the salt. On login it verifies with a password-verify function, issues an opaque token, stores only a hash of that token, and either sets a cookie or, for the CLI, returns a token after a one-time code exchange. Failed attempts increment a counter on the account and, past a threshold, lock further tries for a time. [I]

## Key findings and evidence

- Argon2id minimum: 19 MiB, 2 iterations, 1 parallelism; unique salt; scrypt, bcrypt or PBKDF2 only as fallbacks; a pepper is optional defence in depth (Password Storage cheat sheet, recommendations). [S]
- Compare hashes with a framework verify function or a constant-time compare (Authentication cheat sheet, Compare Password Hashes). [S]
- Without MFA, passwords shorter than 15 characters are considered weak; maximum length at least 64; no composition rules; no silent truncation; block common and previously breached passwords (Authentication cheat sheet, Password Strength). [S]
- Email may be the username "provided the email is verified during sign-up" (Authentication cheat sheet, Usernames). [S]
- Login, reset and registration must use generic messages that do not distinguish unknown user, wrong password, or locked account. Count failed logins against the account, with a threshold, observation window and duration or exponential backoff (Authentication cheat sheet, Authentication and Error Messages; Login Throttling; Account Lockout). [S]
- Session values are meaningless opaque ids; generate them with a CSPRNG, at least 128 bits of entropy, preferably 160 or more; if read-only disclosure of the store is in the threat model, store a hash of a verifier (a fast hash is enough) and never the raw verifier (Session Management cheat sheet, Session ID Content; Server-Side Session Token Storage). [S]
- Prefer cookies with HttpOnly, Secure and SameSite=Strict. Do not put session tokens in `localStorage` or `sessionStorage`. Enforce expiry and logout on the server; deleting the cookie is not enough. Use TLS for the whole session, not only the login request (Session Management cheat sheet, cookies, transport, and the web-storage warning). [S]

## Limits and unknowns

The cheat sheets were read on 2026-12-02 from the official Cheat Sheet Series site. They do not pick a concrete session lifetime, a concrete lockout threshold, or a particular common-password list. They do not design a CLI localhost handoff. Nothing was implemented or tested. The 15-character minimum cites NIST SP 800-63B as the cheat sheet does; this note does not re-read NIST.

## Research recommendation

**Recommendation:** adopt the hashing, session-storage, cookie, generic-error and throttling rules in P1.4. Depart only on email verification and password reset, and say so, because v1 has no mail sender.
**Considered:** requiring verification and reset in v1 (forces a mail service into the minimal product); an external identity provider (ruled out by the owner).
**Why / consequences:** a stolen database should not yield passwords or live session values; a typo in an unverified email cannot be proven.
**Do not copy:** the cheat sheet's registration wording that a confirmation link "has been emailed" while v1 sends no mail.

## Technical references

### Source documentation

- https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html
- https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html
- https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html

### See also

- [P1.4 Users and built-in authentication](../PHASE1_P1.4_USERS_AND_AUTH.md).
