// The T3 relay. T3 Code holds a WebSocket open to the sandbox's published port, and the sandbox provider counts that connection as use, so
// a sandbox with T3 Code open never pauses. The relay sits between them instead: T3 Code pairs with a server on 127.0.0.1, and the relay
// holds the connection to the sandbox only while the user is active.
//
// - Pairing: the relay asks the sandbox for a pairing credential (`t3 auth pairing create`) and trades it for a DPoP session. It keeps the
//   session's key and token sealed in the agentbase store, one key per sandbox, and renews the token before it ends, while it holds the
//   sandbox awake. T3 Code is given the relay's own tokens; the sandbox's token never leaves the relay.
// - Holding: while T3 Code is connected and a person acted, or T3's orchestration state changed, within `idleMs`, the relay holds one
//   upstream WebSocket per downstream one, passes frames both ways, and pings each one every `pingMs`. A socket silent for `silenceMs`
//   is dead. T3 Code's own calls (reports, background probes, subscriptions, reads) and its pings do not count (classify.ts).
// - Releasing: after `idleMs` with no user action and no orchestration change, the relay asks T3 for its shell and releases the sandbox
//   unless a thread is at work (checked again after `busyRecheckMs`). Releasing closes every upstream socket and keeps the downstream
//   ones open. Nothing is sent to the sandbox while it is released (no polling, heartbeats or probes), so the sandbox can pause.
// - Waking: a request for work from T3 Code, a write over HTTP, or a new WebSocket calls the sandbox's `resume`, reopens the upstream
//   sockets, and closes the downstream ones once their calls finish, so T3 Code reconnects and resyncs. A call T3 Code makes on its own
//   is answered as offline while the sandbox sleeps, and does not wake it.
// - Reads while released are answered from what T3 said when the relay last held the sandbox (the descriptor and the session). Reads that
//   need the sandbox, and any call while the sandbox cannot be resumed, answer "Sandbox offline" with what to do.
//
// Deliberately absent: replaying recorded chats, settings and other state while the sandbox sleeps, the way InstaADE's proxy does. A
// read the sandbox must answer fails with "Sandbox offline" instead. Only what the relay can answer from its own cache is served.
//
// Numbers (the port base, the idle, ping and silence times, the lifetimes) and the tested versions come from config (`ades.t3.relay`).
// The T3 paths, token shapes and the pairing command are in protocol.ts.

export { startRelay, type Relay, type RelayOps } from "./relay.ts";
export { RelayHub } from "./hub.ts";
