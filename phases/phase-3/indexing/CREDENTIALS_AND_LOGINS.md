# Credentials and one-time subscription logins

**Kind:** synthesis
**Source:** official auth, legal, boat.dev and E2B pages listed in the 2026-12-01 pass (authentication, legal-and-compliance, Codex auth and non-interactive, OpenAI Terms of Use, Sign in with ChatGPT terms, boat.dev keys and AI credentials, gh environment, E2B environment variables). OpenComputer source at `5b536c946fb04359cd1bacbaef925b97f5dd7fe6` was read on 2026-12-02; see [OpenComputer source notes](OPENCOMPUTER_SOURCE_NOTES.md).
**Concerns:** Phase 3 objective; how a harness starts logged in, and what the vendors allow
**Verdict axis:** proposal
**Status:** draft

Tags: [S] stated in the cited source; [I] inference by this note.

**Question:** How can a sandboxed harness start already authenticated with an API key or a user's Claude or ChatGPT plan, and do the vendors allow a service to store and inject plan credentials?

## Answer in plain language

Technically it works. Claude Code takes a one-year subscription token from an environment variable; Claude Code's own `setup-token` command produces it through Anthropic's browser sign-in and prints it without saving it. Codex keeps a ChatGPT login in a credential file that it refreshes during use, and OpenAI documents copying that file to a headless machine. API keys go in as environment variables for both. boat.dev, the product the owner pointed to, does exactly this: a one-time sign-in in its dashboard, credentials injected into every sandbox, the Claude token variable set for Claude Code, and refresh before every prompt and sandbox start. [S]

The terms are the problem. Anthropic says running Claude Code in a product such as hosted sandboxes needs its Commercial Terms, each end user must authenticate with their own key or plan, and "developers may not collect, store, or intermediate Claude.ai credentials or session tokens", though an end user may sign in to the unmodified binary with their own plan on a hosting platform. OpenAI's Terms of Use forbid sharing credentials, and its Sign in with ChatGPT terms say stored tokens must be "local and under the user's control, not in a remote or managed environment". [S]

## Why it matters for this project

The owner asked for a one-time login stored by the service (t483u). The design can do it, but offering it to anyone beyond the owner conflicts with the plain reading of both vendors' terms, so P3.3 makes it a legal gate (Q14). [I]

## How it works

The user runs `login claude`. The CLI runs Claude Code's `setup-token` on the user's machine; Anthropic's page asks the user to approve; the token prints; the CLI sends it to the service, which stores it in the secret manager. At each Claude Code run in a sandbox, the worker passes it in the token variable. For Codex, the CLI runs Codex's login into a temporary Codex home, uploads the credential file, and the worker writes it into each sandbox's Codex home and reads it back after the run. [I]

## Key findings and evidence

- Claude token: one year, requires a Pro, Max, Ultra, Team or Enterprise plan, cannot start Remote Control or fetch claude.ai connectors; bare mode does not read it (authentication page). [S]
- Claude precedence: cloud provider, bearer token variable, API key variable, key helper, subscription token variable, profiles, then the browser login (authentication page). [S]
- Anthropic legal page: Commercial Terms for hosting; binary unmodified; no reselling; the "may not collect, store, or intermediate" sentence; end-user sign-in on a hosting platform allowed. [S]
- Codex: credential file in plaintext at the Codex home or the OS store; storage modes file, keyring, auto, ephemeral; automatic refresh; device-code login (beta, must be enabled in ChatGPT security settings); copying the file to headless machines documented (auth page). API key variable for exec; keep it out of environments running untrusted code (non-interactive page). [S]
- OpenAI: no sharing credentials (Terms of Use); tokens local and under user control, requests from a runtime only that user controls, one user's plan never for another's requests (SIWC terms, effective 2026-11-04). [S]
- boat.dev: subscriptions for Claude Pro or Max and ChatGPT Plus, Pro or Team; one-time sign-in; "The server refreshes the token before every prompt and every sandbox start"; Claude Code gets the subscription token variable; an optional proxy keeps real keys out of the sandbox (boat.dev keys and AI-credentials pages). [S]
- GitHub CLI reads its token variables (gh environment page). E2B: environment variables are readable by any code in the sandbox (E2B page). [S]

OpenComputer (source, 2026-12-02) captures a Claude `setup-token` (`sk-ant-oat01-`) or a fresh ChatGPT PKCE login on the user's machine, never reads the user's existing local login files, stores the secret encrypted, and spends it through a host model proxy so the runner sees only a placeholder. ChatGPT access tokens are refreshed on the control plane 60 seconds early, keeping the previous refresh token when a new one is not returned. The public tree does not include the hosted per-user routing overlay. This does not change the terms above. [S]

## Limits and unknowns

No vendor confirmation was sought. How boat.dev obtains the Claude credential and whether it has an Anthropic agreement are unknown. Codex refresh-token rotation and the Claude token's exact expiry are unknown. Nothing was run.

## Research recommendation

**Recommendation:** adapt boat.dev's and OpenComputer's capture pattern for the owner's own use only, and prefer OpenComputer's model-proxy injection (placeholder in the sandbox, real secret on the host) over putting the real value in the sandbox environment or a Codex credential file. API keys for everyone else until Anthropic and OpenAI confirm in writing.
**Considered:** sign-in inside each sandbox through the unmodified binary, which matches Anthropic's wording but needs a login per session.
**Why / consequences:** keeps the owner's workflow while not building a multi-user product on a disputed basis.
**Do not copy:** sharing one login across users or orgs.

### See also

- [OpenComputer source notes](OPENCOMPUTER_SOURCE_NOTES.md).
