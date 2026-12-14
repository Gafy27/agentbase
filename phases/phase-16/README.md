# Phase 16 — Device sandboxes

**Objective:** A person runs a daemon on a computer they already have and that computer becomes a sandbox provider, `device`. Sessions start on it with the same CLI, API and events as any other provider. No image, no Claude login on the computer.

**Status:** draft (pass 2, 2026-12-04). Next: independent architecture review.

| File | Role |
|------|------|
| `PHASE16_P16.1_DEVICE_SANDBOXES.md` | **draft** P16.1 — the `device` provider, its token, the command queue, the daemon |

**Boundaries:** the proxy and gateway are unchanged; the turn loop gains one error case (P16.1 D5). No isolation beyond a per-machine folder.
