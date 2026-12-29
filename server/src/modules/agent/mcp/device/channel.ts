import { createHash } from 'node:crypto';
import type { TLSSocket } from 'node:tls';
import { z } from 'zod';

export type DeviceMessage = Readonly<{
  conversationId: string;
  clientMessageId: string;
  body: Uint8Array;
  destination: string;
}>;
export const id = z.uuidv4().refine((value) => value === value.toLowerCase());
export const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const ticket = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const loginSchema = z.strictObject({
  userId: z.int().positive().max(2147483647),
  sessionId: id,
});
export type Login = Readonly<z.infer<typeof loginSchema>>;
export function requireDevice(value: unknown): asserts value {
  if (!value) throw new Error('unavailable');
}
export function digest(bytes: Uint8Array | string) {
  return createHash('sha256').update(bytes).digest('hex');
}
export function sameLogin(a: Login, b: Login) {
  return a.userId === b.userId && a.sessionId === b.sessionId;
}

const limit = 1024 * 1024;
export function send(socket: TLSSocket, ...packet: unknown[]) {
  const frame = Buffer.from(JSON.stringify(packet) + '\n');
  requireDevice(
    !socket.destroyed &&
      socket.writable &&
      socket.writableLength + frame.length <= limit,
  );
  socket.write(frame);
}

// JSON is produced only by the two native peers. Reject duplicate keys,
// non-canonical encodings and unbounded lines before dispatching a frame.
export async function* receive(socket: TLSSocket): AsyncGenerator<unknown[]> {
  let line = Buffer.alloc(0);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  for await (const chunk of socket as AsyncIterable<Buffer>) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      requireDevice(line.length + part.length < limit);
      line = Buffer.concat([line, part]);
      if (end < 0) break;
      const raw = decoder.decode(line);
      line = Buffer.alloc(0);
      const packet: unknown = JSON.parse(raw);
      requireDevice(Array.isArray(packet) && JSON.stringify(packet) === raw);
      yield packet;
      start = end + 1;
    }
  }
  throw new Error('unavailable');
}
