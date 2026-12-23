// The approval hook: the sandbox script that Claude Code runs before each tool call a turn's policy does not allow on its own (P5.2).
// It is a string, as the git helper is (src/connectors/git/sandbox.ts), so the local server and the Worker place the same text with no file
// read at runtime. The test runs it with sh (approval-hook.test.ts). Its arguments, and what it writes and reads, are the script's own.
export const APPROVAL_HOOK = String.raw`#!/bin/sh
# The PreToolUse hook of a headless turn. Claude Code runs it before each tool call, with the call as JSON on stdin, and reads the
# decision from stdout. Arguments: the approvals folder, the turn id, the tools allowed without asking (space-separated), and the deadline in
# seconds. A tool on the allow list is allowed at once. Any other call is appended to the turn's mailbox, and the hook waits for the answer
# file <request>.ans.json, which the server writes. The mailbox line carries the deadline (epoch seconds), so the server and the hook
# agree on it. No answer by the deadline is a deny. The hook trusts any answer file it finds: the sandbox
# is the boundary, not this hook (docs/architecture.md, "Security model").

dir=$1 turn=$2 allowed=$3 timeout=$4
call=$(cat)
tool=$(printf %s "$call" | jq -r '.tool_name')

decide() {
  jq -nc --arg d "$1" --arg r "$2" '{hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: $d, permissionDecisionReason: $r}}'
}

case " $allowed " in
  *" $tool "*) decide allow "allowed without asking"; exit 0 ;;
esac

id=$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
end=$(( $(date +%s) + timeout ))
printf %s "$call" | jq -c --arg id "$id" --argjson deadline "$end" '{id: $id, tool: .tool_name, input: .tool_input, deadline: $deadline}' >> "$dir/$turn.req.jsonl" || exit 2

while [ ! -s "$dir/$id.ans.json" ]; do
  if [ "$(date +%s)" -ge "$end" ]; then
    decide deny "no answer before the timeout"
    exit 0
  fi
  sleep 0.2
done

if [ "$(jq -r '.decision // empty' "$dir/$id.ans.json" 2>/dev/null)" = allow ]; then
  decide allow "approved"
else
  decide deny "rejected"
fi
`;
