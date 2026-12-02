# P3.3 Credentials: API keys or a one-time subscription login, injected per run

Status: draft (architecture pass 3, 2026-12-02). Not reviewed. No D is BINDING. Gates Q13–Q16 open. Blockers B-13, B-17, B-18 and B-20–B-23 open. B-19 is narrowed, not closed. **Q14 is a legal gate: do not offer subscription login to anyone but the owner until it is answered.**
Depends on: [P1.1](../phase-1/PHASE1_P1.1_AGENT_SPEC.md), [P1.2](../phase-1/PHASE1_P1.2_STORAGE_AND_KEYS.md), [P1.4](../phase-1/PHASE1_P1.4_USERS_AND_AUTH.md), [P2.1](../phase-2/PHASE2_P2.1_TURN_WORKER.md), [P3.2](PHASE3_P3.2_HARNESS_ADAPTERS.md); research [credentials and subscription logins](indexing/CREDENTIALS_AND_LOGINS.md) and [OpenComputer source notes](indexing/OPENCOMPUTER_SOURCE_NOTES.md).

## Design explained

The harness inside a sandbox never logs in. It starts already authenticated, from a credential the service hands it for each run. There are two kinds of credential. **API keys** belong to the org: an Anthropic key, an OpenAI key for Codex, a GitHub token. **Subscription logins** belong to one person: a Claude plan or a ChatGPT plan, connected once through the CLI (owner, t480u, t483u). [pass 1]

Connecting a subscription happens once. For Claude, the CLI runs (or asks the user to run) Claude Code's own `setup-token` command on the user's machine. It opens Anthropic's browser sign-in and prints a token that lasts one year. The CLI sends that token to the service. For Codex, the CLI obtains a fresh ChatGPT login on the user's machine (a browser authorization-code plus PKCE flow, or Codex's own login into a temporary Codex home when that is what the chosen official client requires), then uploads the tokens (id, access and refresh) and does not keep a local copy. The CLI must not read the user's existing `~/.codex/auth.json` or Claude Code's own login files. In both cases the service stores the credential encrypted in the secret store, never in Postgres, and keeps only its name, owner and dates in Postgres ([D2](#d2--a-subscription-login-belongs-to-the-api-key-that-connected-it)). [pass 2]

At each harness run the worker fetches the right credential and makes it available for that run only. Real values stay on the control plane. The sandbox harness is configured with a placeholder and a route to a model proxy (or an equivalent egress injector) that attaches the real API key or subscription token to each outbound model request. Because the binding is applied for every run, a sandbox resumed after a pause still uses the current credential. ChatGPT access tokens are refreshed on the control plane, shortly before expiry, and a new refresh token returned by the issuer replaces the stored one; if none is returned, the previous refresh token is kept. The Claude setup-token cannot be refreshed; the service warns from 30 days before its expected one-year expiry and asks the user to run `login` again ([D3](#d3--a-model-proxy-holds-the-real-credential-the-sandbox-sees-only-a-placeholder)). [pass 2]

The one-time login matches what the owner pointed to in boat.dev ([boat.dev keys and subscriptions](https://docs.boat.dev/integrated-agents/keys), [boat.dev AI credentials](https://docs.boat.dev/ai-credentials)). The injection path is the one in OpenComputer's source: a placeholder in the sandbox, the real secret on the host, spent per request ([OpenComputer source notes](indexing/OPENCOMPUTER_SOURCE_NOTES.md)). Anthropic's and OpenAI's terms still limit storing plan credentials at all; see [Relevant cross-cutting concerns](#relevant-cross-cutting-concerns) and Q14. [pass 2]

## Context and scope

Claude Code reads an Anthropic API key, or a one-year subscription token from `setup-token`, from environment variables; on Linux a browser login is stored in a credentials file under the Claude config directory ([authentication docs](https://code.claude.com/docs/en/authentication)). Codex reads an API key from its API key variable for exec runs, and stores a ChatGPT login in a plaintext credential file in its home directory, refreshing tokens automatically during use; OpenAI documents copying that file to a headless machine ([Codex non-interactive](https://developers.openai.com/codex/noninteractive), [Codex authentication](https://developers.openai.com/codex/auth)). The GitHub CLI reads a token from its token variable ([gh environment](https://cli.github.com/manual/gh_help_environment)).

## Goals and non-goals

**Goals**

- **G1 —** No login ever happens inside a sandbox. [pass 1]
- **G2 —** No credential value is ever stored in Postgres, an event, a log or the base image. [pass 1]
- **G3 —** A subscription login serves only the person who connected it. [pass 1]

**Non-goals**

- An API for setting org secret values; operators write them into the secret manager.
- Building a full multi-tenant credential marketplace. Hiding model credentials from code inside the sandbox is now in v1, via the model proxy in D3; other secrets (for example a GitHub token used by tools in the sandbox) may still be visible to code in the sandbox.
- Users, teams and sharing a login across people.

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Secret store client | Paths, encryption, access | Get and put by org and name, or by key and harness | Secret manager (Q13) |
| Login service | Accepting a Claude setup-token or ChatGPT tokens (and refreshing the latter); dates | `login` succeeds or says why; expiry warnings | Secret store, P1.2 keys |
| Credential resolver | Which credential a run uses (D4) | A run gets exactly one model credential | P1.1 secrets list |
| Event scrubber | Known credential values | Values replaced before events are stored | P2.1 |

## Decisions and rationale

### D1 — Credential values live only in a secret manager

The secret manager holds org API keys under org and name, and subscription logins under user and harness. Postgres holds names, owners, creation and expected-expiry dates. Values are fetched by the worker just before a run, held in memory for that run only, never logged. [pass 1]

### D2 — A subscription login belongs to the user who connected it

A Claude or ChatGPT plan is connected by a logged-in user and is stored under that user and harness. It is used only for sessions that user creates, which keeps one person's plan from serving another's requests (G3). Deleting the user or revoking their ability to act removes those logins. Organization API keys no longer stand in for a person (P1.4 D6). [pass 3]

### D3 — A model proxy holds the real credential; the sandbox sees only a placeholder

The worker fetches the credential just before a run, as in D1, but it does not put the real value into the sandbox environment or write a Codex `auth.json` into the sandbox. The harness is given a placeholder and a path to a model proxy (a service-owned reverse proxy, or a provider egress injector with the same property) that strips the placeholder, attaches the real API key or subscription token, and forwards the request. OpenComputer's `oc-modelproxy` is the working example of this pattern ([source notes](indexing/OPENCOMPUTER_SOURCE_NOTES.md)). Because the secret never lives in the sandbox, a resume after pause is a re-bind of the current credential, not a stale file left from sandbox creation. [pass 2]

ChatGPT / Codex subscription tokens are refreshed on the control plane, about 60 seconds before expiry. If the issuer returns a new refresh token, it replaces the stored one; if it does not, the previous refresh token is kept (the rule OpenComputer implements). Parallel turns may share one control-plane credential, so refresh itself must be single-flight (Q16). The Claude setup-token cannot be refreshed; the service warns from 30 days before its expected one-year expiry and asks the user to run `login` again. [pass 2]

Putting the real value in an environment variable or a Codex credential file inside the sandbox remains a rejected fallback: it is simpler, but anything in the sandbox can read it, and two sandbox copies of one Codex file can race on refresh (the pass-1 design). [pass 2]

### D4 — Which credential a run uses

If the session was created by a user who has a subscription login for the agent's harness, the run uses it. Otherwise it uses the organization API key the spec names for that harness. A session created only with an organization API key (CI) never uses a person's plan. If neither exists, the session fails before a sandbox is created, with an error naming what to connect. See Q15. [pass 3]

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
| Q16 | Single-flight the control-plane ChatGPT refresh (proposed), or also serialize whole Codex turns, or allow parallel refreshes | Pass 1 assumed copies of `auth.json` inside sandboxes (B-19). With D3 the secret is refreshed in one place; OpenComputer still defers or waits a route while a refresh is running | D3 | Owner gate: A single-flight refresh only, turns may overlap; B serialize whole turns per login; C parallel refreshes |
| B-13 | Whether Claude Code in non-bare print mode uses an API key variable without an approval prompt | Docs say interactive mode asks once to approve the key; print-mode behavior not stated | D3, D4 | Claude Code docs or one test run |
| B-17 | Git over HTTPS using the GitHub token | The token variable is documented for the GitHub CLI only | D5 | Configure and test a credential helper in the base image |
| B-18 | The Claude token's exact expiry and whether the service can read it or detect revocation | Docs say one year; no expiry field or check documented | D3 | Claude Code docs or a test |
| B-19 | Whether OpenAI always returns a new refresh token, invalidating the previous one | Official docs were not read for rotation. OpenComputer keeps the previous refresh token when the response omits one, and no longer writes `auth.json` into the session, so an older sandbox copy is not part of the design. The issuer's rotation rule is still unverified | D3, Q16 | Codex or OpenAI auth docs, or a test. Narrowed by the OpenComputer source study, not closed |
| B-20 | Whether Anthropic permits this service to store a user's `setup-token` token | Legal page: developers may not collect, store or intermediate Claude.ai credentials; an end user may sign in to the unmodified binary on a hosting platform | Q14 | Written answer from Anthropic sales |
| B-21 | Whether OpenAI's Sign in with ChatGPT terms apply to a Codex CLI credential file stored by a service, and what OpenAI's Terms of Use allow for the owner's own hosted sandboxes | SIWC terms read; Codex docs allow copying the file to one's own headless machine | Q14 | Written answer from OpenAI |
| B-22 | Whether boat.dev has an agreement with Anthropic, and whether its capture matches `setup-token` | The technical capture is no longer known only from boat.dev: OpenComputer's CLI runs `claude setup-token`, accepts `sk-ant-oat01-`, and does not save the token on the client. boat.dev's own flow and any vendor agreement are still unknown | Context only | boat.dev or Anthropic answer. Technical half narrowed by the OpenComputer source study, not closed |
| B-23 | Whether E2B Secrets can be the v1 model proxy on E2B, or only a later alternative to a service-owned proxy | E2B's public page is still one sentence. OpenComputer shows a service-owned proxy works. D3 does not depend on E2B Secrets | D3 | E2B Secrets docs, if we want a provider-native injector on E2B |

## Relevant cross-cutting concerns

**Terms.** Anthropic's Claude Code legal page says running Claude Code inside a product, such as hosted sandboxes, needs Anthropic's Commercial Terms; each end user must authenticate with their own key or plan; and "developers may not collect, store, or intermediate Claude.ai credentials or session tokens", while an end user may still sign in to the unmodified binary with their own plan on a hosting platform ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)). OpenAI's Terms of Use forbid sharing account credentials ([Terms of Use](https://openai.com/policies/row-terms-of-use/)), and its Sign in with ChatGPT terms say stored tokens "must be local and under the user's control, not in a remote or managed environment" and that requests must come from a runtime only that user controls ([SIWC terms](https://openai.com/policies/sign-in-with-chatgpt-terms/)). Storing subscription credentials in the service's secret store conflicts with the plain reading of both. That is why Q14 recommends owner-only use until both companies confirm. API keys do not have this problem.

**Exposure inside the sandbox.** E2B says environment variables are not for secrets ([E2B environment variables](https://e2b.dev/docs/sandbox/environment-variables)). Under D3, model API keys and plan tokens are not placed in the sandbox environment or in a Codex credential file, so hooks or other code in the workspace cannot read them from there; they can still see a placeholder. Other secrets that must be in the sandbox for tools (for example a GitHub token, B-17) remain visible to code there. Claude Code's normal print mode can still run hooks from a cloned repository's settings (P3.2 D2). [pass 2]

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G3, D1–D6, Q13–Q16, B-13, B-17–B-23 | First pass | D1: encrypted column in Postgres, owner said never in Postgres. D3: set credentials only at sandbox creation, a resumed sandbox would keep a stale Codex file. Login inside each sandbox: matches Anthropic's wording better, but needs a login per session, which the owner ruled out | owner, t472u (secrets outside Postgres), t480u (no logins in the sandbox, env vars), t483u (one-time subscription login like boat.dev, API keys as alternative); D2–D6 proposed by designer, not reviewed |
| 2 | 2026-12-02 | draft | D3, Q16, B-19, B-22, B-23, design explained, non-goals, exposure | Amendment: D3 becomes a model proxy (placeholder in the sandbox, real secret on the control plane, ChatGPT refresh in one place). Q16 retargeted at single-flight refresh. B-19 and B-22 narrowed, not closed. B-13, Q14, B-20 and B-21 unchanged | Keeping pass-1 injection of real values into the sandbox environment and a Codex `auth.json` (leaves secrets readable and keeps the refresh race). Copying OpenComputer's hardcoded OpenAI client id | designer, t492u (OpenComputer source study); not reviewed |
| 3 | 2026-12-02 | draft | D1, D2, D4 | Amendment: a subscription login belongs to the user (P1.4), not to an organization API key | Keeping ownership on the API key after user accounts exist | owner, t496u; designer, not reviewed |
