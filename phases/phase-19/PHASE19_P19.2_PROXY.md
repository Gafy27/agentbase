# P19.2 Proxy: one socket per run, the auth header swapped, nothing else

**Status:** draft (pass 8, 2026-12-12). Not reviewed.
**Depends on:** P19.1 (process), P19.4 (the credential).
**Realizes:** build order step 1.

## Design

The proxy takes a request that arrived on this run's socket, drops the label, sets the real auth header, forwards it to the one upstream and streams the answer back. The socket is the only identity: nothing in the request names a session, a credential or a destination.

```
sandbox: claude ──► 127.0.0.1:<port> ──ssh -R (P19.3)──► <run dir>/model.sock
  1. limit: requests per minute for this run
  2. path in the allowlist, else 404
  3. strip auth and proxy headers, set the real auth header, forward, stream back
  └► https://api.anthropic.com
```

## Invariants

- **X1** A request reaches the model only if it arrived on this run's socket.
- **X2** The real credential goes into exactly one header, the one its kind names.
- **X3** The upstream is fixed. No request field, header, path or config value changes it.
- **X4** No log line, error, or response body contains the credential.

## Decisions

- **D1 — Upstream is fixed.** Both model kinds go to `https://api.anthropic.com`. `claude-subscription`: `authorization: Bearer`. `anthropic-api-key`: `x-api-key`. Only these two kinds exist; anything else cannot be stored (P19.4).
- **D1a — Path allowlist is recorded, not guessed.** Beta calls arrive as `/v1/messages?beta=true`, so the match is on path with the query stripped. The allowlist is frozen from a recording: before the build is accepted, one session runs against a logging proxy that allows every path. Its paths are recorded for one week of use, and the allowlist is the set recorded. A `PROXY_RECORD=1` config flag reopens recording mode; it is never on in a release build.
- **D2 — Forwarding.** The outgoing request keeps the sandbox's headers except `host`, `authorization`, `x-api-key`, `proxy-*` and hop-by-hop headers. Redirects are not followed; a 3xx becomes 502. Bodies stream both ways.
- **D3 — Limit.** A requests-per-minute cap per run, from config. A refused request gets 429 with `retry-after`. Default: Q2.
- **D4 — Logs.** The proxy logs status, path, and byte counts. Nothing else.

## Tests that gate the build

- **T1 — no credential in the sandbox.** Run a session with a marker credential and a fake upstream. Grep the sandbox's environment, argv, files, the provider's recorded metadata, the terminal transcript and every log of this process. The marker may appear only in what the fake upstream received. Written first.
- **T2 — cut at exit.** Start a streamed response, exit the run mid-stream. The stream is cut and a later request to the old socket gets nothing.
- **T3 — redaction.** Send the marker through every refusal path (bad path, over limit, upstream 401, redirect). It appears in no log and no error body.
