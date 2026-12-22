// The turn log read in chunks (src/sandbox/log-read.ts): a chunk can end inside a line, a line can be longer than a chunk, and a
// partial last line waits for the next poll. The fake reads a buffer the way `tail -c +N | head -c N` does.
import { describe, expect, it } from "vitest";
import { readNewLines } from "../../src/sandbox/log-read";

/** Serves `text` from an offset, at most `size` bytes a call, and counts the calls. */
function fileOf(text: string, size: number) {
  const bytes = Buffer.from(text, "utf8");
  const calls: number[] = [];
  const read = async (offset: number) => {
    calls.push(offset);
    return bytes.subarray(offset, offset + size);
  };
  return { read, calls };
}

describe("readNewLines", () => {
  it("returns the complete lines of a chunk that holds a newline, and leaves a partial line for the next poll", async () => {
    const { read } = fileOf("aaaa\nbbb", 8);
    expect((await readNewLines(read, 0, 8)).toString()).toBe("aaaa\n");
  });

  it("reads on past a chunk with no newline, so a line longer than a chunk is read whole", async () => {
    const line = `${"x".repeat(20)}\n`;
    const { read, calls } = fileOf(`${line}tail`, 8);
    expect((await readNewLines(read, 0, 8)).toString()).toBe(line);
    expect(calls).toEqual([0, 8, 16]);
  });

  it("starts each read at the offset plus the bytes already read", async () => {
    const { read, calls } = fileOf("0123\nabcd", 4);
    await readNewLines(read, 10, 4);
    expect(calls).toEqual([10]);
    await readNewLines(read, 0, 4); // "0123" has no newline, so it reads on to "\nabc"
    expect(calls).toEqual([10, 0, 4]);
  });

  it("a file with no complete line yet consumes nothing, and a file that ends in a short chunk stops the read", async () => {
    const { read, calls } = fileOf("no newline yet", 4);
    expect((await readNewLines(read, 0, 4)).length).toBe(0);
    expect(calls.length).toBeGreaterThan(1);
  });

  it("an empty file consumes nothing and is read once", async () => {
    const { read, calls } = fileOf("", 4);
    expect((await readNewLines(read, 0, 4)).length).toBe(0);
    expect(calls).toEqual([0]);
  });

  it("a multi-byte character cut by a chunk is not consumed, since the bytes stop at a newline", async () => {
    // "é" is two bytes; a chunk of 3 bytes ends inside "ú", so the bytes read end before the partial character.
    const { read } = fileOf("é\nú\n", 3);
    const lines = (await readNewLines(read, 0, 3)).toString("utf8");
    expect(lines).toBe("é\n");
    expect(Buffer.byteLength(lines, "utf8")).toBe(3);
  });
});
