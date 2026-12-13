# Plan: one control plane, no model proxy

Status: proposed. Nothing here is implemented yet.

## Decisions

1. **Provider keys are sealed per user, not forgotten.** The control plane needs the key to create and destroy sandboxes. A forgotten key leaves boxes running and uncleanable. Users paste a scoped key, not a root key. A "forget now" action purges the key and states plainly that the control plane can no longer create or destroy that user's boxes.
2. **Egress control is a declared provider capability, and it chooses the credential mode.**
   - A provider that enforces an egress allowlist gets the **inherited model login**: the credential is provisioned into the box at creation.
   - A provider that cannot enforce one gets a **short-lived token** (or the proxy, if a short-lived token is not possible for that model). The box is open there, so a long-lived credential must not go in.
   - The capability is declared per provider in code. The UI shows which mode a sandbox uses.
3. **Each sandbox gets a device identity** minted at creation and bound to its session. It authenticates the box to the control plane for state, events and approvals. The only inbound surface is the control plane's API, over a tunnel or websocket. No SSH.
4. **GitHub is a GitHub App.** An installation token is minted per session and expires in one hour.
5. **Model credential** is provisioned into the box once, at creation, and inherited by the CLI. Rotating it means recreating the box.

## What this removes

- `src/proxy/` (`main.ts`, `proxy.ts`), and `npm run proxy`.
- `src/harness/proxied.ts` (`PROXIED`, `harnessReady`). Its harness-readiness check moves to the provider capability.
- Placeholder minting in `src/session/launch.ts` (`planLaunch`), and the `model_tokens` table (`schema.sql`, `store.ts`, `queue.ts`, `endTurn`).
- The connector gateways in `src/gateway/core.ts` and `src/gateway/definition.ts`. Each connector's hooks (`src/connectors/*/hooks.ts`) instead return a token that is minted per session.
- `AGENTBASE_MODEL_PROXY_URL` and the `*_URL` gateway settings.

## What this keeps

- The sandbox adapters (`src/sandbox/`), the harness adapters (`src/harness/claude-code.ts`, `codex.ts`), and the shell-based start, poll and kill in `adapter.ts`.
- The vault (`src/credentials/vault.ts`), now used for the provider key and the model credential, sealed per user.
- The device daemon and its token (`src/api/device.ts`), reused for the per-sandbox identity.
- Turn and event storage, with the lease logic (see `docs/` notes from the earlier worker discussion).

## Phases

**Phase 1: provider capability and sealed keys**
- Add an `egress` capability to each provider in `src/sandbox/` (`declared: true | false`). Verify each provider's actual support before setting it. Record the source in the code comment.
- Store the provider key per user, sealed with the vault key. Add the "forget now" action and its UI text.
- Tests: a provider without egress support never receives the model credential in its create call.

**Phase 2: credential modes**
- Inherited mode: provision the model credential at creation (`create` in each driver, or an exec of `agentbase login`-equivalent writes into the box). The sandbox then runs the CLI with it.
- Token mode: mint a short-lived token and write it to the box, refreshed through the control plane's device identity.
- Tests: each mode delivers the credential and no other mode does.

**Phase 3: per-sandbox device identity**
- Mint a device token at creation, bound to the session and machine row. Store only its hash.
- The box calls the control plane with that token for state and events. Revoke on destroy.
- Reuse `src/api/device.ts` for the command path.

**Phase 4: GitHub App tokens per session**
- Mint an installation token per session, expiring in one hour, and write it to the box.
- Remove the GitHub hooks' dependency on the proxy.

**Phase 5: keep the proxy for providers that need it**
- InstaBox is a proxy provider, so the proxy stays. Keep `src/proxy/`, `PROXIED`, the placeholder code and `model_tokens` for those providers only.
- The proxy holds each user's subscription token on the control plane, which the earlier custody decision avoided. Record this in the README: InstaBox users' subscription tokens are held by the proxy.
- Remove the connector gateways only if the connectors can move to per-session tokens (phase 4).
- Update `README.md` and `deploy/README.md` to say which providers use which mode.

## Risks

- **Prompt injection can read the model credential** in inherited mode. Egress allowlists limit where it can go, but a subscription token is the whole account, not a scoped key.
- **Subscription terms.** If the credential is a subscription token, placing it in shared sandboxes needs a check against Anthropic's terms. API keys avoid this.
- **Egress support is unverified** for E2B, Daytona, InstaBox and Freestyle. Phase 1 must settle it before any mode depends on it.
- **Rotation** means recreating the box in inherited mode.
- **Orphans.** A forgotten key leaves boxes that can't be destroyed. "Forget now" must warn about this, and the sweep must report boxes it cannot reach.

## Model credential type: Claude subscriptions

Decision: the model credential is the user's **Claude subscription** token (the existing `agentbase login claude` connection), inherited into the box as the plan describes.

Risk, recorded and accepted: Anthropic's consumer terms reportedly restrict subscription OAuth tokens to Claude Code and Claude.ai, and prohibit third-party harnesses using them (reported by [The Register, Feb 2026](https://www.theregister.com/2026/02/20/anthropic_clarifies_ban_third_party_claude_access); the current clause is not verified against [the consumer terms](https://www.anthropic.com/legal/consumer-terms)). Running this product on subscription tokens may breach those terms and could get users' accounts suspended. Re-check the terms before launch, and before taking payment.

Consequences:
- Each user's token is sealed per user, and only that user's sandboxes receive it.
- Rotation and revocation happen through the user's Anthropic account. Recreating a box does not revoke the token.
- The "forget now" action purges the token from the control plane. It does not revoke it at Anthropic.

## Credential mode per provider (from the provider analysis)

With API keys, the egress capability still decides the mode.

| Mode | Providers | Reason |
|---|---|---|
| Inherited key | E2B, Daytona, Modal, Vercel Sandbox, Freestyle, Cloudflare Sandbox | Deny by default, enforced outside the guest |
| Proxy | InstaBox (decided), Runloop, Fly Machines, Blaxel | Subscription tokens cannot be made short-lived, so a token mode does not apply. InstaBox matches addresses, not hostnames. Runloop's policy is unverified. Fly has no hostname control. Blaxel depends on the tool's proxy settings |

Because a subscription token cannot be shortened, the "short-lived token" mode is removed from the plan. Providers that fail the inherited-key test use the proxy.

Two caveats the plan must carry:
- Where a provider terminates TLS to match a hostname (Daytona, Modal's HTTPS routes, Blaxel, Freestyle's terminated rules), the provider sees the key on the wire. Inherited mode on those providers trusts the provider with the key.
- An allowlist limits where the key can go; it does not stop the box from sending the key to any host that is allowed.

## Open questions

- Does the "forget now" purge also destroy existing boxes, or leave them for the user?
- Freestyle's allowlist is declarative and strict; Cloudflare's is code you write. Which rule format does the capability declaration use?
