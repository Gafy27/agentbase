# boat: organizations, keys, private and shared sandboxes, leaving members

**Kind:** module
**Source:** boat public documents read 2026-12-02: [Teams and organizations](https://docs.boat.dev/organizations), [API keys and tokens](https://docs.boat.dev/api-keys), [Shared sandboxes](https://docs.boat.dev/organizations/shared-sandboxes), [Update organization settings](https://docs.boat.dev/api/reference/account/update-organization), [Security and isolation](https://docs.boat.dev/security). The Seats, limits and caps page was not read.
**Concerns:** the owner-stated boat behaviors that P9.1 D2, D4, D5 and D6 follow.
**Verdict axis:** dependency-candidate
**Status:** draft

**Question:** Which of the owner's boat behaviors (roles, keys that act as their creator, private sandboxes with a personal login, shared sandboxes with none, sandboxes returning to a leaver's personal account) do boat's public documents confirm?

## Answer in plain language

Most are confirmed. boat organizations have an owner, admins and members. The owner invites people by email, can transfer ownership, and the dashboard removes members and changes roles. API keys act as the person who created them and never reach more than that person can. A sandbox is shared only when it holds none of its creator's personal logins and its creator did not make it private; otherwise it is private, and teammates can see it and its usage but cannot use it. When a member leaves, the sandboxes they created go back to their personal billing. [S]

Two items stay owner-stated or incomplete. The public pages do not list what an admin may do beyond limiting environments and setting network policy and the default visibility of new sandboxes, so the full admin list is not documented in what was read. "Wallet" and "plan" are documented as billing terms; agentbase has no billing in scope. [G]

## Why it matters for this project

boat is the model for the three roles, for keys that act as a person, and for the rule that a sandbox with a personal login is private. Its sandbox-leaves-with-member rule does not transfer, because agentbase sandboxes live in the org's provider account. [I]

## How it works

A boat member creates a sandbox. If the environment passes the creator's Claude or Codex login, GitHub token or secrets, the sandbox is private: teammates see it and its usage and may stop it unless the creator made it private. If the creator shares it, boat stops sending the creator's logins to it, removes them from its disk at the next start, and the sandbox cannot get them again. A sandbox created without them is shared from the start. [S]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| The owner invites by email; owner commands include invite and transfer; members may see all org sandboxes | [Teams and organizations](https://docs.boat.dev/organizations) [S] |
| Removing members and changing roles is done in the dashboard; leavers' sandboxes go back to personal billing | [Teams and organizations](https://docs.boat.dev/organizations) [S] |
| Owners and admins can limit who uses an environment; owners change organization environments and credential profiles | [Teams and organizations](https://docs.boat.dev/organizations) [S] |
| An API key acts as its creator and never reaches more than the creator can; keys can be narrowed further | [Teams and organizations](https://docs.boat.dev/organizations); [API keys and tokens](https://docs.boat.dev/api-keys) [S] |
| Every new key expires (maximum 365 days) and has a scope; organization keys are refused account settings such as members and keys | [API keys and tokens](https://docs.boat.dev/api-keys) [S] |
| `shared` means no personal logins and not made private; `private` means it holds the creator's logins or was made private; private gives teammates view access to the sandbox and usage | [Shared sandboxes](https://docs.boat.dev/organizations/shared-sandboxes) [S] |
| Owners and admins set whether new sandboxes start private; the default is shared | [Update organization settings](https://docs.boat.dev/api/reference/account/update-organization) [S] |
| Why a sandbox with logins is private: anyone with a shell there could act as that person | [Shared sandboxes](https://docs.boat.dev/organizations/shared-sandboxes) [S] |
| Shared agents should use the team's own model keys, not one person's login | [Shared sandboxes](https://docs.boat.dev/organizations/shared-sandboxes) [S] |

## Limits and unknowns

Documents were read on the live web; the dashboard and account API behavior were not exercised. The page says its account API routes can change. The full admin permission list and per-member caps were not read. [G]

## Research recommendation

**Recommendation:** adapt: copy the three roles, creator-acting keys with expiry, and the private-when-it-holds-a-login rule; do not copy billing or the leaver-sandbox rule.
**Considered:** boat's creator-set share and unshare flags (proposed as option B in P9.1 D5, not recommended because the state can change under a team).
**Why / consequences:** a proven shape that matches the owner's goal. Cost: agentbase needs its own answer for leavers' machines (Q60).
**Do not copy:** account keys that span orgs, and boat's wallet and seat model.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| [Shared sandboxes](https://docs.boat.dev/organizations/shared-sandboxes) | Private and shared rules |
| [API keys and tokens](https://docs.boat.dev/api-keys) | Keys that act as a person |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Plans, seats, wallet pages | No billing in P9.1 |

### See also

[`HOPLITE_SUBSCRIPTION_MODEL.md`](HOPLITE_SUBSCRIPTION_MODEL.md) for the per-member subscription order.
