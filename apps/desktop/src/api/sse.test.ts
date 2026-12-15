import { test } from "node:test";
import assert from "node:assert/strict";
import { createSseParser } from "./sse.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

test("frames are read from id, event and data lines", () => {
  const parser = createSseParser();
  const frames = parser.push(bytes('id: 1\nevent: text\ndata: {"a":1}\n\nid: 2\nevent: turn_end\ndata: {"b":2}\n\n'));
  assert.deepEqual(frames, [
    { id: "1", event: "text", data: '{"a":1}' },
    { id: "2", event: "turn_end", data: '{"b":2}' },
  ]);
});

test("a frame split across chunks, and a character split across bytes, are joined", () => {
  const parser = createSseParser();
  const whole = bytes('id: 3\nevent: text\ndata: {"text":"héllo"}\n\n');
  const cut = whole.length - 9;
  assert.deepEqual(parser.push(whole.slice(0, 12)), []);
  assert.deepEqual(parser.push(whole.slice(12, cut)), []);
  const frames = parser.push(whole.slice(cut));
  assert.equal(frames.length, 1);
  assert.equal(frames[0]?.data, '{"text":"héllo"}');
});

test("comments and keep-alive blocks are not frames", () => {
  const parser = createSseParser();
  assert.deepEqual(parser.push(bytes(": ping\n\n\r\n\r\n")), []);
});

test("several data lines are joined with a newline, and CRLF is read", () => {
  const parser = createSseParser();
  const frames = parser.push(bytes("event: status\r\ndata: one\r\ndata: two\r\n\r\n"));
  assert.deepEqual(frames, [{ id: null, event: "status", data: "one\ntwo" }]);
});
