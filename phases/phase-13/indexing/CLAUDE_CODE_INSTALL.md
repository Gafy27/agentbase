# How Claude Code is installed: native installer and a global package

**Kind:** module
**Source:** Anthropic documents read 2026-12-02: [Setup](https://code.claude.com/docs/en/setup), [Week 16 notes](https://code.claude.com/docs/en/whats-new/2026-w16). Registry check: the public package index returned not found for the name `agentbase` on 2026-12-02.
**Concerns:** the Phase 13 objective: a global install so the person runs `agentbase` directly.
**Verdict axis:** live
**Status:** draft

**Question:** How does Claude Code put a `claude` command on the path, and what of that can agentbase copy?

## Answer in plain language

The recommended path is a native installer: a script the person runs in a Unix shell, in Windows PowerShell, or in Windows CMD. It places a self-contained per-system binary and does not require a language runtime. Homebrew and WinGet are also first-class, and Linux package managers are documented. Native installs update in the background. [S]

A global package install is still documented. The package pulls a per-system optional dependency and a post-install step links the same native binary, so the installed command does not start Node. Anthropic warns against a privileged global install, and says to upgrade by installing the package again at its latest tag, not with a generic global update. As of an April 2026 note, the command spawned that native binary instead of bundled JavaScript. [S]

## Why it matters for this project

[P13.1](../PHASE13_P13.1_CLI_TUI_AND_GLOBAL_INSTALL.md) D10 follows this pair: a published package with a binary entry, and a standalone install script that drops a single binary. P4.1 Q18 asked the owner to pick one; this phase answers both, because the owner does not want to launch through a package runner. [I]

## How it works

The person runs one install command, opens a new terminal, and runs the program with a version flag to confirm it is on the path. If the shell cannot find it, a troubleshooting page explains how to add the local binary directory. [S]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| Recommended install is a native script per system; Homebrew and WinGet are listed next | Setup [S] |
| The global package install places the same native binary through optional dependencies; the command does not start Node | Setup; Week 16 notes [S] |
| Do not use a privileged global install; upgrade the package at its latest tag | Setup [S] |
| The public package index had no package named `agentbase` on 2026-12-02 | Registry lookup, not a reservation [S] |

## Limits and unknowns

Agentbase has no compile step, no release host and no registry login (P13.1 B-100, B-101, B-103). The package name can be taken later. [G]

## Research recommendation

**Recommendation:** adopt both paths; adapt the local binary directory and the "no privileged global install" rule; defer Homebrew and WinGet.
**Considered:** package only (still needs a package tool); binary only (people who expect a package install wait).
**Why / consequences:** `agentbase` is a command on the path, from either path.
**Do not copy:** auto-update in v1, or a privileged global install.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| Setup | Installer, package install, path, upgrades |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Desktop app download | Not the CLI |

### See also

[P13.1](../PHASE13_P13.1_CLI_TUI_AND_GLOBAL_INSTALL.md) D10, D11; [P4.1](../../phase-4/PHASE4_P4.1_CLI.md) Q18.
