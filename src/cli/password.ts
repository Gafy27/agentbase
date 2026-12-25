// Reading a secret the user types. A terminal gets a hidden prompt; a pipe gets its first line, so a script can sign in without a
// terminal: echo "$PASSWORD" | agentbase login.
import { createInterface } from "node:readline";
import { CliError } from "./config.ts";

/** One line typed on the terminal, not echoed. Refuses when stdin is not a terminal. */
export function hiddenLine(question: string): Promise<string> {
  if (!process.stdin.isTTY) throw new CliError("this needs a terminal, so the key is entered hidden");
  const { stdin } = process;
  process.stdout.write(question);
  return new Promise((resolve, reject) => {
    let typed = "";
    const finish = (settle: () => void) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\n");
      settle();
    };
    const onData = (chunk: Buffer) => {
      for (const ch of chunk.toString("utf8")) {
        if (ch === "\r" || ch === "\n") return finish(() => resolve(typed));
        if (ch === "\u0003") return finish(() => reject(new CliError("cancelled")));
        typed = ch === "\u007f" || ch === "\b" ? typed.slice(0, -1) : typed + ch;
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}

/**
 * The owner's password: hidden on a terminal, the first line of stdin otherwise. An empty answer resolves to "" and the caller
 * refuses it. The line is taken before the reader closes, so a line is never lost to the close.
 */
export function passwordFromInput(question: string): Promise<string> {
  if (process.stdin.isTTY) return hiddenLine(question);
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin });
    let answered = false;
    rl.once("line", (line) => {
      answered = true;
      resolve(line);
      rl.close();
    });
    rl.once("close", () => {
      if (!answered) resolve("");
    });
  });
}
