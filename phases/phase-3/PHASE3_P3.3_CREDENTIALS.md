# P3.3 Credentials: API keys or a one-time subscription login, injected per run

Status: draft (architecture pass 1, 2026-12-01). Not reviewed. No D is BINDING. Gates Q13–Q16 open. Blockers B-13 and B-17–B-23 open. **Q14 is a legal gate: do not offer subscription login to anyone but the owner until it is answered.**
Depends on: [P1.1](../phase-1/PHASE1_P1.1_AGENT_SPEC.md), [P1.2](../phase-1/PHASE1_P1.2_STORAGE_AND_KEYS.md), [P2.1](../phase-2/PHASE2_P2.1_TURN_WORKER.md), [P3.2](PHASE3_P3.2_HARNESS_ADAPTERS.md); research [credentials and subscription logins](indexing/CREDENTIALS_AND_LOGINS.md).

## Design explained

The harness inside a sandbox never logs in. It starts already authenticated, from a credential the service hands it for each run. There are two kinds of credential. **API keys** belong to the org: an Anthropic key, an OpenAI key for Codex, a GitHub token. **Subscription logins** belong to one person: a Claude plan or a ChatGPT plan, connected once through the CLI (owner, t480u, t483u). [pass 1]

Connecting a subscription happens once. For Claude, the CLI runs (or asks the user to run) Claude Code's own `setup-token` command on the user's machine. It opens Anthropic's browser sign-in and prints a token that lasts one year. The CLI sends that token to the service. For Codex, the CLI runs Codex's own login on the user's machine, with device-code sign-in when there is no browser, into a temporary Codex home, then uploads the resulting credential file and deletes the local copy. In both cases the service stores the credential encrypted in the secret store, never in Postgres, and keeps only its name, owner and dates in Postgres ([D2](#d2--a-subscription-login-belongs-to-the-api-key-that-connected-it)). [pass 1]

At each harness run the worker fetches the right credential and passes it to that run only. Claude Code gets an environment variable: the subscription token variable or the API key variable. Codex gets its API key variable, or its credential file written into the private Codex home. Because credentials go with each run, not only at sandbox creation, a sandbox resumed after a pause always gets the current credential. Codex refreshes its own sign-in during use, so after each Codex run the worker reads the file back and stores it if it changed ([D3](#d3--credentials-are-passed-to-every-run-and-codex-refreshes-are-stored-back)). [pass 1]

This mirrors boat.dev, which the owner pointed to: users sign in to Claude or ChatGPT once in boat's dashboard, boat injects the credential into every sandbox, sets the Claude subscription token variable for Claude Code, and refreshes sign-ins before every prompt and sandbox start ([boat.dev keys and subscriptions](https://docs.boat.dev/integrated-agents/keys), [boat.dev AI credentials](https://docs.boat.dev/ai-credentials)). Anthropic's and OpenAI's terms limit this pattern; see [Relevant cross-cutting concerns](#relevant-cross-cutting-concerns) and Q14. [pass 1]

## Context and scope

Claude Code reads an Anthropic API key, or a one-year subscription token from `setup-token`, from environment variables; on Linux a browser login is stored in a credentials file under the Claude config directory ([authentication docs](https://code.claude.com/docs/en/authentication)). Codex reads an API key from its API key variable for exec runs, and stores a ChatGPT login in a plaintext credential file in its home directory, refreshing tokens automatically during use; OpenAI documents copying that file to a headless machine ([Codex non-interactive](https://developers.openai.com/codex/noninteractive), [Codex authentication](https://developers.openai.com/codex/auth)). The GitHub CLI reads a token from its token variable ([gh environment](https://cli.github.com/manual/gh_help_environment)).

## Goals and non-goals

**Goals**

- **G1 —** No login ever happens inside a sandbox. [pass 1]
- **G2 —** No credential value is ever stored in Postgres, an event, a log or the base image. [pass 1]
- **G3 —** A subscription login serves only the person who connected it. [pass 1]

**Non-goals**

- An API for setting org secret values; operators write them into the secret manager.
- Hiding credentials from code inside the sandbox (provider egress injection is later).
- Users, teams and sharing a login across people.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Secret store client | Paths, encryption, access | Get and put by org and name, or by key and harness | Secret manager (Q13) |
| Login service | Accepting a Claude token or a Codex credential file; dates | `login` succeeds or says why; expiry warnings | Secret store, P1.2 keys |
| Credential resolver | Which credential a run uses (D4) | A run gets exactly one model credential | P1.1 secrets list |
| Event scrubber | Known credential values | Values replaced before events are stored | P2.1 |

## Decisions and rationale

### D1 — Credential values live only in a secret manager

The secret manager holds org API keys under org and name, and subscription logins under API key and harness. Postgres holds names, owners, creation and expected-expiry dates. Values are fetched by the worker just before a run, held in memory for that run only, never logged. [pass 1]

### D2 — A subscription login belongs to the API key that connected it

v1 has no user accounts (P1.2 D5), so the API key stands for the person. A login connected with one key is used only for sessions created with that same key, which keeps one person's plan from serving another's requests (G3). Revoking the key removes its logins. [pass 1]

### D3 — Credentials are passed to every run, and Codex refreshes are stored back

API keys and the Claude token are passed as environment variables on the harness command, not set once on the sandbox. The Codex credential file is written into the private Codex home before each run and read back after; a changed file replaces the stored one. Two Codex runs on the same login at once could both refresh it (B-19), so v1 runs at most one Codex turn per login at a time (Q16). The Claude token cannot be refreshed; the service warns from 30 days before its expected one-year expiry and asks the user to run `login` again. [pass 1]

### D4 — Which credential a run uses

If the session's API key has a subscription login for the agent's harness, the run uses it. Otherwise it uses the org API key the spec names for that harness. If neither exists, the session fails before a sandbox is created, with an error naming what to connect. See Q15. [pass 1]

### D5 — The GitHub token goes in as the GitHub CLI's token variable

A spec that lists a GitHub token secret gets it as the GitHub CLI's token variable. Plain git over HTTPS needs a credential helper set up in the base image to use it (B-17). [pass 1]

### D6 — Known values are scrubbed from events

Before storing an event, the worker replaces any exact occurrence of a credential value passed to that run. This catches an agent printing its environment; it does not catch transformed values. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q13 | Secret store: a cloud secret manager (proposed, for example AWS Secrets Manager or Google Secret Manager, matching the Q8 host), or Infisical or Doppler | None checked for pricing or limits | D1 | Owner gate: pick one |
| Q14 | **Legal gate.** Ship store-and-inject subscription login only for the owner's own use (proposed), or for any customer, or not at all | Anthropic forbids third-party developers to collect or store Claude.ai credentials, and OpenAI's Sign in with ChatGPT terms require tokens to stay under the user's control (see cross-cutting concerns) | D2, D3 | Owner gate after reading the terms: A owner-only until Anthropic and OpenAI confirm in writing; B offer to customers, legal risk; C API keys only |
| Q15 | Prefer a subscription login over an org API key when both exist (proposed), or let the spec choose | boat.dev uses whichever credential the user selected | D4 | Owner gate: A subscription first; B spec field, one more field |
| Q16 | At most one Codex turn per login at a time (proposed), or allow parallel runs and accept refresh races | Codex refresh behavior with several copies of one credential file not documented (B-19) | D3 | Owner gate: A serialize; B parallel |
| B-13 | Whether Claude Code in non-bare print mode uses an API key variable without an approval prompt | Docs say interactive mode asks once to approve the key; print-mode behavior not stated | D3, D4 | Claude Code docs or one test run |
| B-17 | Git over HTTPS using the GitHub token | The token variable is documented for the GitHub CLI only | D5 | Configure and test a credential helper in the base image |
| B-18 | The Claude token's exact expiry and whether the service can read it or detect revocation | Docs say one year; no expiry field or check documented | D3 | Claude Code docs or a test |
| B-19 | Whether Codex rotates the refresh token so that an older copy stops working | Docs say Codex refreshes during use and recommend keeping the updated file | D3, Q16 | Codex CI auth guide (not read) or a test |
| B-20 | Whether Anthropic permits this service to store a user's `setup-token` token | Legal page: developers may not collect, store or intermediate Claude.ai credentials; an end user may sign in to the unmodified binary on a hosting platform | Q14 | Written answer from Anthropic sales |
| B-21 | Whether OpenAI's Sign in with ChatGPT terms apply to a Codex CLI credential file stored by a service, and what OpenAI's Terms of Use allow for the owner's own hosted sandboxes | SIWC terms read; Codex docs allow copying the file to one's own headless machine | Q14 | Written answer from OpenAI |
| B-22 | How boat.dev obtains and refreshes the Claude sign-in, and whether it has an agreement with Anthropic | boat.dev docs show the result, not the flow | Context only | boat.dev or Anthropic answer |
| B-23 | E2B Secrets, which inject keys into outbound HTTPS requests outside the sandbox | One sentence on the E2B environment-variables page | Later hardening | E2B Secrets docs |

## Relevant cross-cutting concerns

**Terms.** Anthropic's Claude Code legal page says running Claude Code inside a product, such as hosted sandboxes, needs Anthropic's Commercial Terms; each end user must authenticate with their own key or plan; and "developers may not collect, store, or intermediate Claude.ai credentials or session tokens", while an end user may still sign in to the unmodified binary with their own plan on a hosting platform ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)). OpenAI's Terms of Use forbid sharing account credentials ([Terms of Use](https://openai.com/policies/row-terms-of-use/)), and its Sign in with ChatGPT terms say stored tokens "must be local and under the user's control, not in a remote or managed environment" and that requests must come from a runtime only that user controls ([SIWC terms](https://openai.com/policies/sign-in-with-chatgpt-terms/)). Storing subscription credentials in the service's secret store conflicts with the plain reading of both. That is why Q14 recommends owner-only use until both companies confirm. API keys do not have this problem.

**Exposure inside the sandbox.** Any code in the sandbox can read environment variables and the Codex credential file; E2B says environment variables are not for secrets ([E2B environment variables](https://e2b.dev/docs/sandbox/environment-variables)). Claude Code's normal print mode can run hooks from a cloned repository's settings (P3.2 D2). A malicious repository could therefore read the credential. v1 accepts this for the owner's own use; provider egress injection is on the roadmap.

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G3, D1–D6, Q13–Q16, B-13, B-17–B-23 | First pass | D1: encrypted column in Postgres, owner said never in Postgres. D3: set credentials only at sandbox creation, a resumed sandbox would keep a stale Codex file. Login inside each sandbox: matches Anthropic's wording better, but needs a login per session, which the owner ruled out | owner, t472u (secrets outside Postgres), t480u (no logins in the sandbox, env vars), t483u (one-time subscription login like boat.dev, API keys as alternative); D2–D6 proposed by designer, not reviewed |
