// Reading a turn's log from a sandbox a chunk at a time. A provider caps one command's output (Agent37 at 512 KB a stream), so a log is
// never read in one command. A chunk travels as base64, so its bytes survive a text output exactly. The chunk size is the caller's
// (the Worker's POLL_CHUNK_BYTES setting). Imports nothing, so the Worker can load it.

/** The command that prints up to `bytes` of `path` from `offset`, as base64. Empty output when the file is not there yet. */
export const chunkCommand = (path: string, offset: number, bytes: number): string =>
  `tail -c +${offset + 1} "${path}" 2>/dev/null | head -c ${bytes} | base64 -w0; true`;

/**
 * The complete lines past `offset`, read through `read` (which gives the bytes from an offset, at most one chunk). A chunk can end inside a
 * line, and a line can be longer than a chunk, so reading goes on until a chunk holds a newline or the file ends. Returns the bytes up to
 * the last newline read, which the caller consumes; a partial last line waits for the next poll.
 */
export async function readNewLines(read: (offset: number) => Promise<Buffer>, offset: number, bytes: number): Promise<Buffer> {
  let pending = Buffer.alloc(0);
  for (;;) {
    const chunk = await read(offset + pending.length);
    pending = Buffer.concat([pending, chunk]);
    const end = pending.lastIndexOf(0x0a);
    // A short chunk is the end of the file, so there is nothing more to wait for.
    if (end >= 0 || chunk.length < bytes) return pending.subarray(0, end + 1);
  }
}
