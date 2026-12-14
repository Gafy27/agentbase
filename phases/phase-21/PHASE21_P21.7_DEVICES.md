# P21.7 — Devices

**Goal:** the user's own computers run sessions through the same adapter; only the server's runner differs.

## Steps

1. **Device runner.** `ensure` checks that the daemon polled recently. `start`, `poll`, `kill`, `run` become jobs on `/device/poll` and `/device/result`. No suspend.
2. **Offline.** A device that does not answer in time fails the prompt with `Machine "<name>" is offline` and its start command. The session stays usable.
3. **Policy.** `--permissions all` is refused. Docs state that a device is not isolated and the daemon should run as its own OS user.

## Done when

- The P21.2 scripted client passes unchanged against a device.
- Taking the daemon down mid-turn gives the offline text; bringing it back resumes polling from the stored offset.

## Notes

- Isolation differs; the adapter does not.
