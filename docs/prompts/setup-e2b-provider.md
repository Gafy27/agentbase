# Prompt: set up E2B as a sandbox provider

Paste this into a Claude Code session opened in the agentbase repo.

---

Set up E2B as a sandbox provider for this agentbase install. Do the steps in order and stop at any step that needs me.

1. **Check the current state.** Run `agentbase provider list` and `agentbase machines list`. Report what is already configured. Do not delete anything.

2. **Read the E2B adapter.** Open `src/sandbox/e2b.ts`. Confirm it creates sandboxes with `lifecycle: { onTimeout: "pause" }`, so an idle sandbox is paused and keeps its files instead of being killed. Report whether that is still true. If it is not, stop and tell me.

3. **Add the E2B key.** Ask me for my E2B API key. Do not write it into any file in the repo or print it back. Then run `agentbase provider add e2b` and let me paste the key at the prompt.

4. **Create a machine.** Run `agentbase machines create dev --provider e2b`. Report the state it returns. Use `npm run cli -- ...` only if the `agentbase` command is not on the PATH, and pass `--` before the agentbase arguments so npm does not swallow the flags.

5. **Confirm the limits before relying on it.** E2B's free Hobby plan has a one-time credit, a one-hour continuous runtime per sandbox, and 20 concurrent sandboxes. Check the current numbers on https://e2b.dev/docs/pricing and report them. Do not assume them.

6. **Known gap: `agentbase claude` is InstaBox-only today.** `src/session/interactive.ts` refuses any machine whose provider is not `instabox`, and `src/cli/claude-shell.ts` connects over ssh through the InstaBox SDK. Do not change this without asking me. Tell me what it would take (an E2B pty path in `openSshSession`, or a different attach path), and wait for my decision.

Stop before step 6 and report the results of steps 1 to 5. Do not commit anything.
