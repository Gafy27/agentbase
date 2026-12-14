# Claude subscription terms: stored plan tokens, shared tokens, parallel and unattended runs

**Kind:** module
**Source:** Anthropic public documents read 2026-12-02: [Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance), [Claude Code authentication](https://code.claude.com/docs/en/authentication), [Consumer Terms of Service](https://assets.claude.com/ed7f1f94a2ecb7657fb4be5af6f66c66b38fb148.pdf). Third-party commentary, not authority: [Zylos Research note](https://zylos.ai/research/2026-07-13-subscription-auth-boundaries-official-cli-agent-automation/), [Paperclip discussion 1163](https://github.com/paperclipai/paperclip/discussions/1163).
**Concerns:** the terms risk flagged in P9.1 D3, D7, D8 and Q63, which extends P3.3 Q14 and B-20. This is a research note, not legal advice.
**Verdict axis:** live
**Status:** draft

**Question:** What do Anthropic's published terms say that bears on storing a member's Claude plan token, sharing one, and running many parallel or unattended sandboxes on it?

## Answer in plain language

The published terms do not give a clear yes for this use. Four statements matter. The consumer terms bar access "through automated or non-human means, whether through a bot, script, or otherwise" except through an API key or where Anthropic explicitly permits it. Claude Code's documents describe a one-year plan token made for CI pipelines and scripts, which is an explicit permission for that token on the owner's own machine or pipeline. The legal page says advertised plan limits assume ordinary, individual usage. And it says developers building products may not collect, store or intermediate Claude.ai credentials or session tokens, while an end user may still sign in to the unmodified Claude Code binary with their own plan, including on a hosting platform. [S]

Putting these together, the safest reading is that a person's own plan, used through the unmodified binary, for their own work, is closest to what the documents allow. A service that stores plan tokens, shares one token among several people, or drives many parallel or unattended sessions on one plan is the pattern most likely outside it. No document read says this definitively. [I]

## Why it matters for this project

P9.1 keeps one plan to one person, defers shared plan tokens, prefers an org API key for unattended work, and caps concurrent turns per plan. It does not remove the Q14 question about storing the token at all. [I]

## How it works

A member runs the one-year token command on their machine. The service stores the token sealed and later puts it in the environment of the Claude Code run that the same member started. If a second member's run used the first member's token, or if many runs used one token at once, the plan would serve more than one person or more than "ordinary" use. [I]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| Consumer terms: no access through automated or non-human means except with an API key or where explicitly permitted | [Consumer Terms](https://assets.claude.com/ed7f1f94a2ecb7657fb4be5af6f66c66b38fb148.pdf) section 3 [S] |
| A one-year token from the setup command is documented for CI pipelines and scripts, and is set as an environment variable | [Authentication](https://code.claude.com/docs/en/authentication) [S] |
| Advertised Pro, Max and Ultra limits assume ordinary, individual usage | [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) [S] |
| Developers may not collect, store or intermediate Claude.ai credentials or session tokens, or route requests through plan credentials for their users | [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) [S] |
| An end user may sign in to the unmodified binary with their own plan, including where a platform hosts it | [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) [S] |
| Running Claude Code in a product or hosted sandbox needs the Commercial Terms; customers may not pay for or intermediate Claude usage on their end users' behalf; each end user authenticates with their own API key or plan | [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) [S] |
| Others who build on the subscription say no explicit written confirmation exists for unattended runs; one analysis calls near-continuous parallel sessions a gray zone | Zylos note; Paperclip discussion (commentary only) [S] |

## Limits and unknowns

Public pages only. No written answer from Anthropic exists in this space (P3.3 B-20). Whether an org's API key paying for its own members counts as paying on end users' behalf is not settled by the pages (B-60). No number for concurrent sessions is published (B-61). The consumer terms PDF was read from its search excerpt, not in full. [G]

## Research recommendation

**Recommendation:** adapt: one plan serves one person; no shared plan tokens in v1; unattended and CI work defaults to an org API key where one exists; a per-plan concurrency cap; ask Anthropic in writing before offering personal logins to customers.
**Considered:** a shared subscription as in Hoplite (deferred behind Q14); ignoring the risk (rejected).
**Why / consequences:** the design stays near what the documents describe. Cost: orgs need API credit for unattended work, and some members' parallel work is throttled.
**Do not copy:** treating the one-year token for CI as permission for a multi-user service.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) | Storing tokens, hosting, ordinary use |
| [Consumer Terms](https://assets.claude.com/ed7f1f94a2ecb7657fb4be5af6f66c66b38fb148.pdf) | The automated-access clause |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Bedrock and Vertex terms | The design uses plans or API keys only |

### See also

[P3.3](../../phase-3/PHASE3_P3.3_CREDENTIALS.md) cross-cutting concerns and Q14; [`HOPLITE_SUBSCRIPTION_MODEL.md`](HOPLITE_SUBSCRIPTION_MODEL.md) for a product that shares subscriptions.
