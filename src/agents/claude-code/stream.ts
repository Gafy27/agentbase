// Claude Code's `stream-json` output, one JSON object per line, turned into events (P21.3 step 5). The top-level shapes system/init,
// system/status, assistant and result are the ones the P21.1 capture recorded. The user line and the tool blocks follow the stream-json
// format and are not in a capture yet. A line or block this file does not read is passed over, not an error.

import { z } from "zod";
import { EventKind, RunStatus, StopReason, ToolKind, ToolStatus, type NewEvent } from "../../agent/events.ts";

const LineType = z.enum(["system", "assistant", "user", "result"]);
const SystemSubtype = z.enum(["init", "status"]);
const BlockType = z.enum(["text", "thinking", "tool_use", "tool_result"]);
/** The result's `stop_reason` values that end a turn early, and the result subtype for hitting the turn limit. */
const ClaudeStop = z.enum(["max_tokens", "refusal"]);
const ClaudeSubtype = z.enum(["success", "error_max_turns"]);
/** The tool that writes a plan, and the server-side name a plan gets. Claude's tool name, so it is written as Claude names it. */
const PLAN_TOOL = "TodoWrite";

const TextBlock = z.object({ type: z.literal(BlockType.enum.text), text: z.string() });
const KnownBlock = z.discriminatedUnion("type", [
  TextBlock,
  z.object({ type: z.literal(BlockType.enum.thinking), thinking: z.string() }),
  z.object({ type: z.literal(BlockType.enum.tool_use), id: z.string(), name: z.string(), input: z.record(z.string(), z.unknown()).default({}) }),
  z.object({ type: z.literal(BlockType.enum.tool_result), tool_use_id: z.string(), content: z.unknown().optional(), is_error: z.boolean().optional() }),
]);
type Block = z.infer<typeof KnownBlock>;

const Line = z.looseObject({
  type: z.string(),
  subtype: z.string().optional(),
  status: z.string().optional(),
  error: z.string().optional(),
  api_error: z.string().nullish(),
  is_error: z.boolean().optional(),
  stop_reason: z.string().nullish(),
  result: z.string().optional(),
  message: z.looseObject({ content: z.array(z.unknown()).default([]) }).optional(),
});
type Line = z.infer<typeof Line>;

/** The ACP kind of each Claude Code tool. A name not listed is `other`. MCP tools are `other` too. */
const KIND_OF: Record<string, ToolKind> = {
  Read: ToolKind.enum.read,
  Edit: ToolKind.enum.edit,
  MultiEdit: ToolKind.enum.edit,
  Write: ToolKind.enum.edit,
  NotebookEdit: ToolKind.enum.edit,
  Bash: ToolKind.enum.execute,
  Grep: ToolKind.enum.search,
  Glob: ToolKind.enum.search,
  LS: ToolKind.enum.search,
  WebSearch: ToolKind.enum.search,
  WebFetch: ToolKind.enum.fetch,
};

const STOP_OF: Record<string, StopReason> = {
  [ClaudeStop.enum.max_tokens]: StopReason.enum.max_tokens,
  [ClaudeStop.enum.refusal]: StopReason.enum.refusal,
  [ClaudeSubtype.enum.error_max_turns]: StopReason.enum.max_turn_requests,
};

const EditInput = z.object({ file_path: z.string(), old_string: z.string().optional(), new_string: z.string().optional(), content: z.string().optional() });
const TodoInput = z.object({ todos: z.array(z.object({ content: z.string(), status: z.string() })).default([]) });
const OutputText = z.array(TextBlock).catch([]);

/** A tool result's content as plain text: a string, or the text blocks in it. Command output is never a terminal. */
const outputOf = (content: unknown): string =>
  typeof content === "string" ? content : OutputText.parse(content).map((b) => b.text).join("\n");

/** The ACP kind of a tool by its Claude Code name. A name not listed is `other`. */
export const toolKindOf = (name: string): ToolKind => KIND_OF[name] ?? ToolKind.enum.other;

/** For an edit, the change as a diff. A write has no old text. */
const diffOf = (name: string, input: Record<string, unknown>) => {
  if (toolKindOf(name) !== ToolKind.enum.edit) return undefined;
  const edit = EditInput.safeParse(input);
  if (!edit.success) return undefined;
  return { path: edit.data.file_path, oldText: edit.data.old_string ?? "", newText: edit.data.new_string ?? edit.data.content ?? "" };
};

const blocksOf = (line: Line): Block[] =>
  (line.message?.content ?? []).flatMap((raw) => {
    const block = KnownBlock.safeParse(raw);
    return block.success ? [block.data] : [];
  });

/** Events for one assistant block. A plan is the todo list of the plan tool, not a tool call. */
function fromAssistant(block: Block): NewEvent[] {
  switch (block.type) {
    case BlockType.enum.text:
      return [{ kind: EventKind.enum.text, text: block.text }];
    case BlockType.enum.thinking:
      return [{ kind: EventKind.enum.thinking, text: block.thinking }];
    case BlockType.enum.tool_use: {
      if (block.name === PLAN_TOOL) {
        const plan = TodoInput.safeParse(block.input);
        return plan.success ? [{ kind: EventKind.enum.plan, entries: plan.data.todos }] : [];
      }
      return [{
        kind: EventKind.enum.tool_start, tool_id: block.id, name: block.name, tool_kind: toolKindOf(block.name),
        input: block.input, diff: diffOf(block.name, block.input),
      }];
    }
    case BlockType.enum.tool_result:
      return [];
  }
}

/**
 * Turns one line of Claude Code's output into events. The normalizer keeps one fact across lines: whether an error was already written for
 * the turn, so a failed turn stores one error, not the same one twice (the assistant line and the result line both carry it).
 */
export function createNormalizer(): (line: string) => NewEvent[] {
  let errored = false;
  const error = (code: string, message: string): NewEvent[] => {
    if (errored) return [];
    errored = true;
    return [{ kind: EventKind.enum.error, code, message }];
  };

  return (raw: string): NewEvent[] => {
    const parsed = Line.safeParse(parseJson(raw));
    if (!parsed.success) return [];
    const line = parsed.data;
    switch (line.type) {
      case LineType.enum.system: {
        if (line.subtype === SystemSubtype.enum.init) return [{ kind: EventKind.enum.status, status: RunStatus.enum.started }];
        if (line.subtype === SystemSubtype.enum.status && line.status) return [{ kind: EventKind.enum.status, status: line.status }];
        return [];
      }
      case LineType.enum.assistant: {
        // An assistant line that carries `error` is a failed model call; its text is what the user should read.
        if (line.error) return error(line.api_error ?? line.error, blocksOf(line).flatMap((b) => (b.type === BlockType.enum.text ? [b.text] : [])).join("\n") || line.error);
        return blocksOf(line).flatMap(fromAssistant);
      }
      case LineType.enum.user:
        return blocksOf(line).flatMap((b) => (b.type === BlockType.enum.tool_result
          ? [{ kind: EventKind.enum.tool_end, tool_id: b.tool_use_id, status: b.is_error ? ToolStatus.enum.failed : ToolStatus.enum.completed, output: outputOf(b.content) } as NewEvent]
          : []));
      case LineType.enum.result: {
        if (line.is_error) return error(line.api_error ?? line.subtype ?? "error", line.result ?? "");
        const reason = STOP_OF[line.stop_reason ?? ""] ?? STOP_OF[line.subtype ?? ""] ?? StopReason.enum.end_turn;
        return [{ kind: EventKind.enum.turn_end, reason }];
      }
      default:
        return [];
    }
  };
}

/** A line of JSON, or undefined when it is not JSON. Shared with the mailbox reader (src/agent/turns.ts). */
export function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
