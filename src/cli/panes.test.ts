import { test } from "node:test";
import assert from "node:assert/strict";
import { Panes, paneRects, parseInput } from "./panes.ts";
import type { OpenPty, PtySize } from "../sandbox/pty.ts";

const encode = (text: string) => new TextEncoder().encode(text);

test("one pane takes the screen above the hint row", () => {
  const [{ header, body }] = paneRects(1, 80, 24);
  assert.deepEqual(header, { x: 0, y: 0, width: 80, height: 1 });
  assert.deepEqual(body, { x: 0, y: 1, width: 80, height: 22 });
});

test("panes sit side by side with one column between them", () => {
  const [left, right] = paneRects(2, 81, 24);
  assert.equal(left.body.width, 40);
  assert.equal(right.body.x, 41);
  assert.equal(right.body.width, 40);
});

test("widths split evenly and the remainder goes to the first panes", () => {
  const rects = paneRects(3, 80, 24);
  assert.deepEqual(
    rects.map((r) => [r.body.x, r.body.width]),
    [
      [0, 26],
      [27, 26],
      [54, 26],
    ],
  );
});

test("plain input goes to the focused pane as bytes", () => {
  assert.deepEqual(parseInput(encode("ls"), false), { inputs: [{ kind: "bytes", data: encode("ls") }], armed: false });
});

test("ctrl-b then a letter is a command", () => {
  assert.deepEqual(parseInput(Uint8Array.of(0x02, 0x6e), false), { inputs: [{ kind: "key", key: "next" }], armed: false });
});

test("ctrl-b ctrl-b sends one ctrl-b to the pane", () => {
  assert.deepEqual(parseInput(Uint8Array.of(0x02, 0x02), false), { inputs: [{ kind: "bytes", data: Uint8Array.of(0x02) }], armed: false });
});

test("a prefix at the end of a chunk waits for the next one", () => {
  const first = parseInput(Uint8Array.of(0x61, 0x02), false);
  assert.deepEqual(first, { inputs: [{ kind: "bytes", data: Uint8Array.of(0x61) }], armed: true });
  assert.deepEqual(parseInput(encode("c"), first.armed), { inputs: [{ kind: "key", key: "new" }], armed: false });
});

test("an unknown key after the prefix is dropped", () => {
  assert.deepEqual(parseInput(Uint8Array.of(0x02, 0x7a), false), { inputs: [], armed: false });
});

test("bytes around a command keep their order", () => {
  const { inputs } = parseInput(Uint8Array.of(0x61, 0x02, 0x78, 0x62), false);
  assert.deepEqual(inputs, [
    { kind: "bytes", data: Uint8Array.of(0x61) },
    { kind: "key", key: "close" },
    { kind: "bytes", data: Uint8Array.of(0x62) },
  ]);
});

test("a pane opens claude, draws what the terminal sends, and closes on ctrl-b x", async () => {
  const columns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
  const rows = Object.getOwnPropertyDescriptor(process.stdout, "rows");
  const write = process.stdout.write;
  const drawn: string[] = [];
  const typed: string[] = [];
  let emit: (chunk: Uint8Array) => void = () => {};
  let closed = () => {};
  let wasClosed = false;
  const sizes: PtySize[] = [];
  Object.defineProperty(process.stdout, "columns", { value: 80, configurable: true });
  Object.defineProperty(process.stdout, "rows", { value: 24, configurable: true });
  process.stdout.write = ((chunk: string) => (drawn.push(chunk), true)) as typeof write;
  try {
    const openPty: OpenPty = async (_id, size, onData) => {
      sizes.push(size);
      emit = onData;
      return {
        write: async (data) => void typed.push(new TextDecoder().decode(data)),
        resize: async () => {},
        close: async () => {
          wasClosed = true;
          closed();
        },
        exited: new Promise<void>((resolve) => (closed = resolve)),
      };
    };
    const panes = new Panes(openPty, "sandbox-1");
    await panes.open();
    assert.deepEqual(sizes, [{ cols: 80, rows: 22 }]);
    assert.deepEqual(typed, ["claude\r"]);

    emit(new TextEncoder().encode("hello from claude"));
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(drawn.join("").includes("hello from claude"));
    assert.ok(drawn.join("").includes("1 claude"));

    drawn.length = 0;
    panes.input(Uint8Array.of(0x02, 0x78)); // ctrl-b x
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(wasClosed);
    assert.equal(drawn.join("").includes("1 claude"), false);
  } finally {
    process.stdout.write = write;
    if (columns) Object.defineProperty(process.stdout, "columns", columns);
    if (rows) Object.defineProperty(process.stdout, "rows", rows);
  }
});
