// The relay's wire format (P19.3). One byte stream carries every connection of a run. A frame is a u32 length, a u8 kind, a u32
// connection id, then the payload; the length counts the kind, the id and the payload. The module is shared by both ends, and it
// imports nothing, so the copy staged into the sandbox needs no package to run.

const CODE = { open: 1, data: 2, close: 3 } as const;
const NAME = { 1: 'open', 2: 'data', 3: 'close' } as const;
const LENGTH_BYTES = 4;
const FIELD_BYTES = 5; // the kind (1) and the connection id (4)
const MAX_ID = 0xffff_ffff;

export type Frame = { kind: 'open'; id: number } | { kind: 'data'; id: number; payload: Buffer } | { kind: 'close'; id: number };

function checkId(id: number): number {
  if (!Number.isInteger(id) || id < 1 || id > MAX_ID) throw new Error(`a connection id must be 1 to ${MAX_ID}, got ${id}`);
  return id;
}

export function encodeFrame(frame: Frame, maxPayload: number): Buffer {
  const id = checkId(frame.id);
  const payload = frame.kind === 'data' ? frame.payload : Buffer.alloc(0);
  if (frame.kind === 'data' && !Buffer.isBuffer(payload)) throw new Error('a data frame needs a Buffer payload');
  if (payload.length > maxPayload) throw new Error(`a frame payload of ${payload.length} bytes is over the ${maxPayload}-byte limit`);
  const head = Buffer.alloc(LENGTH_BYTES + FIELD_BYTES);
  head.writeUInt32BE(FIELD_BYTES + payload.length, 0);
  head.writeUInt8(CODE[frame.kind], LENGTH_BYTES);
  head.writeUInt32BE(id, LENGTH_BYTES + 1);
  return Buffer.concat([head, payload]);
}

function parseBody(body: Buffer): Frame {
  const code = body[0];
  if (code !== CODE.open && code !== CODE.data && code !== CODE.close) throw new Error(`unknown frame kind ${code}`);
  const id = checkId(body.readUInt32BE(1));
  const payload = body.subarray(FIELD_BYTES);
  if (code === CODE.data) return { kind: 'data', id, payload: Buffer.from(payload) };
  if (payload.length > 0) throw new Error(`a ${NAME[code]} frame carries a payload`);
  return { kind: NAME[code], id };
}

/** Returns a reader: feed it the bytes as they arrive, and it returns the whole frames they complete. It throws on a malformed frame. */
export function frameReader(maxPayload: number): (chunk: Uint8Array) => Frame[] {
  let pending = Buffer.alloc(0);
  return (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    const frames: Frame[] = [];
    while (pending.length >= LENGTH_BYTES) {
      // The length is checked before its payload is waited for, so a bad length cannot make the reader buffer without bound.
      const length = pending.readUInt32BE(0);
      if (length < FIELD_BYTES || length > FIELD_BYTES + maxPayload) throw new Error(`a frame length of ${length} is out of range`);
      if (pending.length < LENGTH_BYTES + length) break;
      frames.push(parseBody(pending.subarray(LENGTH_BYTES, LENGTH_BYTES + length)));
      pending = pending.subarray(LENGTH_BYTES + length);
    }
    return frames;
  };
}

/** Splits bytes into pieces of at most `max`, so each fits one frame. */
export function chunks(bytes: Buffer, max: number): Buffer[] {
  const out: Buffer[] = [];
  for (let i = 0; i < bytes.length; i += max) out.push(bytes.subarray(i, i + max));
  return out;
}
