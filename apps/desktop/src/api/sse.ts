// Server-sent events, as the API writes them (`id:`, `event:` and `data:` lines, a blank line between frames). The shell sends bytes in
// chunks that may split a line or a character, so the parser keeps what it has and decodes only whole text.

export interface Frame {
  id: string | null;
  event: string | null;
  data: string;
}

export interface SseParser {
  /** Adds the next bytes of the stream and returns the frames they complete. */
  push(bytes: Uint8Array): Frame[];
}

export function createSseParser(): SseParser {
  const decoder = new TextDecoder();
  let pending = "";
  return {
    push(bytes) {
      pending += decoder.decode(bytes, { stream: true }).replace(/\r\n?/g, "\n");
      const frames: Frame[] = [];
      let end = pending.indexOf("\n\n");
      while (end >= 0) {
        const block = pending.slice(0, end);
        pending = pending.slice(end + 2);
        const frame = parseBlock(block);
        if (frame) frames.push(frame);
        end = pending.indexOf("\n\n");
      }
      return frames;
    },
  };
}

/** One frame from its lines. A block with no data line (a comment, a keep-alive) is no frame. */
function parseBlock(block: string): Frame | null {
  let id: string | null = null;
  let event: string | null = null;
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line === "" || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "id") id = value;
    else if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  return data.length === 0 ? null : { id, event, data: data.join("\n") };
}
