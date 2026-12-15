// `agentbase acp --check` (P21.5 step 5): how a call that did not answer is shown. Each one is the same text the adapter shows on a thread.

import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../cli/api.ts";
import { callText } from "./check.ts";
import { textOf } from "./failures.ts";

const MACHINE = "build-box";

test("a refused token, a server that is down, and an unknown machine are each their one text", () => {
  assert.equal(callText(new ApiError(401, undefined), MACHINE), textOf("token_refused"));
  assert.equal(callText(new TypeError("fetch failed"), MACHINE), textOf("server_down"));
  assert.equal(callText(new ApiError(404, { error: "no machine", cause: "unknown_machine" }), MACHINE), `No machine named "${MACHINE}". See: agentbase machines list`);
});

test("a provider that did not answer shows the provider's message, and a missing login names the machine and its agent", () => {
  assert.equal(
    callText(new ApiError(503, { error: "the sandbox provider did not answer e2b in 60s", cause: "provider_down" }), MACHINE),
    "the sandbox provider did not answer e2b in 60s. The work is safe; send the message again.",
  );
  assert.equal(
    callText(new ApiError(409, { error: "no grok login", cause: "login_missing", agent: "grok" }), MACHINE),
    `No grok login is stored for "${MACHINE}". Run: agentbase login grok`,
  );
  // A cause about an agent that names none is a server bug: refused, not shown with a blank where the agent goes.
  assert.throws(() => callText(new ApiError(409, { error: "no login", cause: "login_missing" }), MACHINE), /names its agent/);
});

test("an error with no cause keeps the server's own message, and a config error is not a server error", () => {
  assert.equal(callText(new ApiError(500, { error: "internal error" }), MACHINE), "internal error");
  assert.throws(() => callText(new Error("no config at /x: run agentbase init"), MACHINE), /no config/);
});
