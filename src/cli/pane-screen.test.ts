import { test } from "node:test";
import assert from "node:assert/strict";
import { Screen } from "./pane-screen.ts";

const encode = (text: string) => new TextEncoder().encode(text);
/** The row's text with its color codes removed: what a reader sees. */
const plain = (row: string) => row.replace(/\x1b\[[0-9;]*m/g, "");

test("a row is the text on it, padded to the pane's width", async () => {
  const screen = new Screen(10, 2);
  await screen.write(encode("hello"));
  assert.equal(plain(screen.row(0, 10)), "hello     ");
  assert.equal(plain(screen.row(1, 10)), "          ");
  screen.dispose();
});

test("the cursor follows the text written", async () => {
  const screen = new Screen(10, 2);
  await screen.write(encode("abc\r\nd"));
  assert.deepEqual(screen.cursor, { x: 1, y: 1 });
  screen.dispose();
});

test("a palette color is drawn with its 256-color code", async () => {
  const screen = new Screen(10, 1);
  await screen.write(encode("\x1b[31mred\x1b[0m"));
  const row = screen.row(0, 10);
  assert.equal(plain(row), "red       ");
  assert.ok(row.includes("38;5;1"), row);
  screen.dispose();
});

test("a truecolor value is drawn with its rgb code", async () => {
  const screen = new Screen(4, 1);
  await screen.write(encode("\x1b[38;2;10;20;30mX"));
  assert.ok(screen.row(0, 4).includes("38;2;10;20;30"));
  screen.dispose();
});

test("a wide character takes two columns and no extra space", async () => {
  const screen = new Screen(4, 1);
  await screen.write(encode("中a"));
  assert.equal(plain(screen.row(0, 4)), "中a ");
  screen.dispose();
});

test("resizing changes the width a row is drawn at", async () => {
  const screen = new Screen(4, 1);
  screen.resize(6, 1);
  assert.equal(plain(screen.row(0, 6)), "      ");
  screen.dispose();
});

test("a query from the program is answered back to it, as a real terminal does", async () => {
  const screen = new Screen(10, 3);
  const replies: string[] = [];
  screen.onReply((reply) => replies.push(reply));
  await screen.write(encode("\x1b[6n"));
  assert.deepEqual(replies, ["\x1b[1;1R"]);
  screen.dispose();
});
