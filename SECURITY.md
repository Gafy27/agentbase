# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Report it privately with GitHub's **Report a vulnerability** button on this repository's Security tab
(private vulnerability reporting). Include what you found, how to reproduce it, and which version or commit
you ran. You should get an answer within a few days. Once a fix is released we credit reporters who want to be
credited.

## Supported versions

agentbase is pre-1.0. Only the latest commit on `main` gets security fixes.

## What agentbase protects, and what it does not

- **The API is single-user.** It listens on `127.0.0.1` by default and accepts one bearer token, the
  `token` in `config.json`. Anyone with that token, or with read access to the data directory, has full
  control. Keep `config.json` at mode 0600 (agentbase refuses a looser file).
- **Stored secrets are sealed** with AES-256-GCM under `sealKey` from `config.json`: sandbox provider keys,
  agent logins and connector tokens. Back up `sealKey` with the database; without it they cannot be opened.
- **Sandboxes are the isolation boundary.** Agents run with whatever the sandbox allows. Git forge tokens are
  placed inside the sandbox (owner-only files) so `git` and `gh` work; an agent in that sandbox can read them.
  Use tokens scoped to the repositories the agent needs.
- **Gateway connectors (Firecrawl, MCP)** never put the real key in the sandbox: the sandbox gets a placeholder
  that the gateway swaps for the sealed key. The gateway refuses private, loopback and metadata addresses
  (see `ssrf` in docs/configuration.md).
- **Device machines are not isolated.** A device runs commands as the OS user running the daemon. Use a
  dedicated user.

See docs/architecture.md for the full security model.
