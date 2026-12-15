# ade

Opens an ADE (such as Herdr) in a sandbox that the server already has, from this terminal. It reads the server's machines and provider keys from the server's database and config, and writes nothing to them.

```
node apps/ade/cli.ts ades                          # the ADEs there are
node apps/ade/cli.ts machines                      # the server's machines that have a sandbox
node apps/ade/cli.ts open e2b-dev2 --ade herdr     # start it, install the ADE, open it in this terminal
node apps/ade/cli.ts down e2b-dev2                 # pause it
```

Create the machine in agentbase first. This module opens and pauses existing sandboxes; it doesn't create them.

## Layout

- `ades.ts`: the ADE records. Adding an ADE is one entry in `ADES`: a name, a label the desktop app shows, an install command and a launch command.
- `state.ts`: reads machines and sealed provider keys from the server's database, using the server's seal key. Read-only.
- `ops.ts`: start, pause and install, through the sandbox driver.
- `terminal.ts`: the terminal. A provider with SSH credentials gets `ssh -t`; a provider with a pty gets its pty. Anything else is refused.
- `cli.ts`: the commands. It runs only when executed directly, so tests can import it.

## Tests

```
node --test apps/ade/*.test.ts
npx tsc -p apps/ade/tsconfig.json
```

The tests use a fake driver, so they don't touch real sandboxes.

## Not done yet

- The pty terminal doesn't follow window resizes.
- Herdr's installer runs without the SHA-256 check that instaADE does.
- The SSH key is written to a 0700 run dir for the length of the session, then removed.
- Only the E2B pty path has been run live. The SSH path has not.
- The local pairing store (`~/.config/agentbase/store.json`) still has an invalid `unknown` entry. The module doesn't read it, but other `agentbase` commands that read it will fail until it's removed.
