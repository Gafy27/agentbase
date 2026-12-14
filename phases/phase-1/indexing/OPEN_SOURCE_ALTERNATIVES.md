# Open-source alternatives: Omnara, Omnigent, engrams, OpenComputer

**Kind:** synthesis
**Source:** READMEs fetched through the GitHub API on 2026-12-01: omnara-ai/omnara at `7b840ca`, omnigent-ai/omnigent at `e0cbed5`, cortexapps/engrams at `acc32cb`, diggerhq/opencomputer at `bc17907`. OpenComputer source was later read at `5b536c946fb04359cd1bacbaef925b97f5dd7fe6`; see the phase-3 source note.
**Concerns:** Phase 1 objective; which architecture to follow and what to borrow
**Verdict axis:** dependency-candidate
**Status:** draft

Tags: [S] stated in the cited README; [I] inference by this note.

**Question:** Which open-source projects do what Brainbase does, and how do they differ from agentbase's plan?

## Answer in plain language

Four projects are close, but only two run a third-party harness inside a provider sandbox the way Brainbase does. **Omnigent** (Apache-2.0, alpha) is a "meta-harness" over Claude Code, Codex, OpenCode and many others, and its server can provision a cloud sandbox per session on Modal, Daytona, E2B, Kubernetes and others. **engrams** (AGPL-3.0, 0.x) runs Claude Code or Codex in Firecracker microVMs on your own Kubernetes cluster, with an egress filter and snapshots of idle VMs. [S]

**Omnara** (Apache-2.0) is a managed-agent platform with its own agent loop. Its workers call the model and run tools; machines, including sandboxes from twelve providers, are tools the agent uses through a daemon. So the harness does not run inside the sandbox. **OpenComputer** (Apache-2.0) is a Slack coding agent whose VM host runs Claude Code or Codex in rootless Podman, with the rest on Cloudflare Workers and Durable Objects. Its top-level README also names OpenCode in that Podman path; the source at `5b536c9` does not start OpenCode from Calvin. OpenCode is hosted in a separate Worker / Durable Object. [S]

## Why it matters for this project

agentbase's plan (harness inside a provider sandbox, control plane outside, no self-managed VMs) matches Omnigent's managed hosts and Brainbase, not Omnara's loop. An earlier chat answer grouped Omnara with Brainbase; that was wrong on this point. Omnara is still the best reference for the Postgres event log and the API, CLI and YAML shape. [I]

## How it works

Omnara: an `agent.yaml` names the model and a machine pool; `omnara agents launch` starts it and `omnara agents chat` chats in the terminal; every step is saved in Postgres so any stateless worker can resume after a crash. engrams: `engrams session create --image … --harness claude --prompt …`, then `session logs` and `session prompt`; idle VMs are snapshotted into content-addressed chunks and restored on the next prompt. [S]

## Key findings and evidence

- Omnara: "Postgres. Every step of every agent is saved here… any worker can pick an agent back up after a crash"; workers "build the model context, call the model, and run tools"; machines run the `omnarad` daemon; sandboxes from Agent37, Arker, Blaxel, boxd, CreateOS, Daytona, E2B, Freestyle, Modal, Superserve, Tenki, Unikraft (Omnara README). [S]
- Omnigent: sandboxes on Modal, Daytona, Blaxel, Islo, E2B, Gensee, CoreWeave, Kubernetes, OpenShell, Boxlite, microsandbox, Databricks, "provisioned by the server per session (managed hosts)"; policies for approvals, spend caps and tool limits; status alpha (Omnigent README). [S]
- engrams: AGPL-3.0, with the harness SDK crates under Apache-2.0; Firecracker, KVM isolation, filtering egress proxy, Terraform plus Helm on GKE or EKS; "not a hosted service… If you want someone else to run the sandboxes, E2B and Modal do that well" (engrams README). [S]
- OpenComputer: one VM runs the Calvin host; each session in rootless Podman; the rest on Cloudflare Workers and Durable Objects (OpenComputer README). The README's claim that Calvin starts OpenCode in Podman is not matched by the runner source; see the source note. [S]

## Limits and unknowns

For Omnara, Omnigent and engrams, only READMEs were read, not source. Omnigent's managed-host code and Omnara's failure-handling docs were not opened. Licenses come from the GitHub API. OpenComputer source was read in a later pass; findings and file citations are in the phase-3 note, not repeated here.

## Research recommendation

**Recommendation:** reimplement, borrowing ideas: Omnara's Postgres-as-state and CLI shape, Omnigent's per-session managed hosts, engrams' egress filter for later.
**Considered:** building on Omnigent (alpha, large surface, Python), or on engrams (AGPL, self-managed VMs, which the owner ruled out).
**Why / consequences:** the owner chose to build from scratch (t470u); these projects confirm the shape is workable.
**Do not copy:** Omnara's own agent loop; engrams' self-run VM fleet in v1.

## Technical references

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| https://github.com/omnara-ai/omnara | Postgres event log, CLI chat, YAML |
| https://github.com/omnigent-ai/omnigent | Harness inside per-session sandboxes |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| https://github.com/cortexapps/engrams | Egress filter and idle snapshots |
| https://github.com/diggerhq/opencomputer | Gateway plus Durable Objects shape (README only; source study is the phase-3 note) |

### See also

- [Brainbase and UAP](BRAINBASE_AND_UAP.md).
- [OpenComputer source notes](../../phase-3/indexing/OPENCOMPUTER_SOURCE_NOTES.md).
