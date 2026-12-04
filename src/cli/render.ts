// What `chat` prints for one event (P11.1 D2-D4, D7), in the Claude Code layout. It returns text and writes nothing, so it is
// tested without a terminal. Its state is only what the layout needs: whether the cursor is mid-line, whether an assistant
// text block is open, and the name of each call, so a result that arrives out of order can say which call it belongs to.

import { type Event, MessagePayload, ToolCallPayload, ToolResultPayload, TurnCompletedPayload, TurnFailedPayload } from "../storage/entities.ts";

/** Used when the terminal does not report its width, as in a pipe. */
export const DEFAULT_WIDTH = 80;

const MARK = "  ⎿  ";
const ALIGN = " ".repeat(MARK.length);
/** A call made by a subagent (D6) is indented one level under its parent. Deeper levels print at this same depth. */
const NEST = "  ";
/** Each style opens and closes with its SGR codes (D4). */
const STYLE = { bullet: ["32", "39"], dim: ["2", "22"], red: ["31", "39"], prompt: ["36", "39"] } as const;

/** Color is applied only when `on`, so a pipe or a log gets the same text without escape codes. */
export const styled = (on: boolean) => (style: keyof typeof STYLE, text: string) =>
  on ? `\x1b[${STYLE[style][0]}m${text}\x1b[${STYLE[style][1]}m` : text;

export interface RenderOptions {
  /** Every line of each tool result. Off, a result is one line that says how to expand it (`expand`), as in Claude Code. */
  full: boolean;
  /** How the person expands results: a key in the terminal view, a command on a plain line. */
  expand: string;
  color: boolean;
  width: number;
  /** Lines the user typed that the server has not echoed yet. An echo of one is not printed a second time. */
  sent: string[];
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text);

/** `options` is read at each event, so a change to `full`, `width` or `sent` takes effect on the next one. */
export function renderer(options: RenderOptions) {
  const { color } = options;
  const style = styled(color);
  let midLine = false; // the last text written did not end a line
  let inText = false; // an assistant text block is open, so its bullet is already printed
  const names = new Map<string, string>(); // call id to tool name
  let lastCall = ""; // id of the call printed last

  const write = (s: string) => {
    if (s) midLine = !s.endsWith("\n");
    return s;
  };
  /** A line break when the cursor is mid-line, so a bullet or a result always starts on its own line. */
  const fresh = () => (midLine ? "\n" : "");
  /** `Name(summary)`: the first string argument on one line, cut to fit the width (D2). */
  const call = (name: string, input: Record<string, unknown>) => {
    const first = Object.values(input).find((v): v is string => typeof v === "string") ?? JSON.stringify(input);
    return `${name}(${cut(first.replace(/\s+/g, " "), options.width - name.length - 4)})`;
  };
  /** A payload that does not parse prints its kind, dimmed, and the chat goes on (D7). */
  const kindOnly = (e: Event) => write(`${fresh()}${style("dim", e.kind)}\n`);

  return (e: Event): string => {
    const inBlock = inText;
    inText = false;
    switch (e.kind) {
      case "message": {
        const parsed = MessagePayload.safeParse(e.payload);
        if (!parsed.success) return kindOnly(e);
        const m = parsed.data;
        if ("delta" in m) {
          inText = true;
          return write((inBlock ? "" : `${fresh()}${style("bullet", "●")} `) + m.delta);
        }
        if ("author" in m) {
          const mine = options.sent.indexOf(m.text);
          if (mine >= 0) {
            options.sent.splice(mine, 1);
            return "";
          }
          return write(`${fresh()}> ${m.text}\n`);
        }
        return write(`${fresh()}${style("bullet", "●")} ${m.text}\n`);
      }
      case "tool_call": {
        const parsed = ToolCallPayload.safeParse(e.payload);
        if (!parsed.success) return kindOnly(e);
        const { id, name, input, parent_id } = parsed.data;
        names.set(id, name);
        lastCall = id;
        return write(`${fresh()}${parent_id ? NEST : ""}${style("bullet", "●")} ${call(name, input)}\n`);
      }
      case "tool_result": {
        const parsed = ToolResultPayload.safeParse(e.payload);
        if (!parsed.success) return kindOnly(e);
        const { id, output, is_error } = parsed.data;
        const lines = output.split("\n");
        /** Collapsed: the line count, or an error's first line, and how to expand it. Nothing is hidden when there is nothing more. */
        const summary = () => {
          if (output === "") return "(no output)";
          if (is_error && lines.length === 1) return output;
          return `${is_error ? lines[0] : `${lines.length} line${lines.length === 1 ? "" : "s"}`} (${options.expand} to expand)`;
        };
        const rows = options.full ? lines : [summary()];
        const name = id === lastCall ? undefined : names.get(id); // a result out of order says which call it is for
        const label = name ? `${name}: ` : "";
        const tone = is_error ? "red" : "dim";
        return write(fresh() + rows.map((row, i) => `${i === 0 ? MARK + label : ALIGN}${style(tone, row)}\n`).join(""));
      }
      case "turn_completed": {
        const parsed = TurnCompletedPayload.safeParse(e.payload);
        if (!parsed.success) return kindOnly(e);
        return write(fresh() + parsed.data.denied.map((d) => `${MARK}denied: ${call(d.name, d.input)}\n`).join(""));
      }
      case "turn_failed": {
        const parsed = TurnFailedPayload.safeParse(e.payload);
        if (!parsed.success) return kindOnly(e);
        return write(`${fresh()}${style("red", `! turn failed: ${parsed.data.reason}`)}\n`);
      }
      default:
        return ""; // turn_started, and session_status, which the chat handles itself
    }
  };
}
