import { describe, expect, it, vi } from 'vitest';
import { rejectedForContext, sendModelRequest } from '../../../../../src/modules/agent/model/send-model-request.js';

const target = 'https://model.example.test/chat';
const request: RequestInit = { method: 'POST', body: '{"ok":true}' };

function systemFailure(code: string): TypeError {
  const cause = Object.assign(new Error(code), { code });
  return new TypeError('fetch failed', { cause });
}

describe('sendModelRequest', () => {
  it('does not infer overflow from prose, an oversized rejection or unrelated status', async () => {
    const code = 'context_length_exceeded';
    const signal = new AbortController().signal;
    for (const response of [
      Response.json({ error: { message: code } }, { status: 400 }),
      Response.json({ error: { code } }, { status: 413 }),
      Response.json({ error: { code }, echo: 'x'.repeat(16384) }, { status: 422 }),
      new Response(JSON.stringify({ error: { code } }), { status: 400 }),
    ])
      await expect(rejectedForContext(response, signal)).resolves.toBe(false);
  });

  it('releases an unterminated rejection when the turn is cancelled', async () => {
    const abort = new AbortController();
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), {
      status: 400, headers: { 'content-type': 'application/json' },
    });
    const pending = rejectedForContext(response, abort.signal);
    abort.abort();
    await expect(pending).resolves.toBe(false);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('returns the original fetch call without awaiting when retry is not allowed', async () => {
    const response = new Response('ok', { status: 500 });
    const send = vi.fn(async () => response);
    const result = sendModelRequest(send, target, request, false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(result).toBeInstanceOf(Promise);
    expect(await result).toBe(response);
  });

  it('retries once after cancelling a bounded 503 response', async () => {
    const discarded = new Response('busy', {
      status: 503,
      headers: { 'retry-after': '0' },
    });
    const cancel = vi.spyOn(discarded.body!, 'cancel');
    const attempt = new Response('ok', { status: 200 });
    const send = vi.fn().mockResolvedValueOnce(discarded).mockResolvedValueOnce(attempt);

    const result = await sendModelRequest(send, target, request, true);

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect(result).toBe(attempt);
    expect(request.headers).toBeUndefined();
  });

  it('accepts an http-date Retry-After within the bound', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const first = new Response(null, {
        status: 429,
        headers: { 'retry-after': 'Thu, 01 Jan 2026 00:00:02 GMT' },
      });
      const second = new Response('ok', { status: 200 });
      const send = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);

      const pending = sendModelRequest(send, target, request, true);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(send).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toBe(second);
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not replay an unbounded or malformed Retry-After', async () => {
    for (const retryAfter of ['4', 'soon', new Date(Date.now() + 10_000).toUTCString()]) {
      const response = new Response('busy', {
        status: 503,
        headers: { 'retry-after': retryAfter },
      });
      const cancel = vi.spyOn(response.body!, 'cancel');
      const send = vi.fn(async () => response);

      await expect(sendModelRequest(send, target, request, true)).resolves.toBe(response);
      expect(send).toHaveBeenCalledTimes(1);
      expect(cancel).not.toHaveBeenCalled();
    }
  });

  it('does not replay other statuses, redirects, or busy responses without Retry-After', async () => {
    const cases: [number, Record<string, string>][] = [
      [500, { 'retry-after': '0' }],
      [502, { 'retry-after': '0' }],
      [400, { 'retry-after': '0' }],
      [302, { location: 'https://other.example.test/chat' }],
      [429, {}],
      [503, {}],
    ];
    for (const [status, headers] of cases) {
      const response = new Response('error', { status, headers });
      const send = vi.fn(async () => response);
      await expect(sendModelRequest(send, target, request, true)).resolves.toBe(response);
      expect(send).toHaveBeenCalledTimes(1);
    }
  });

  it('retries a pre-connect EAI_AGAIN/ECONNREFUSED failure once and returns the full response', async () => {
    for (const code of ['EAI_AGAIN', 'ECONNREFUSED']) {
      const error = systemFailure(code);
      const second = new Response('ok', { status: 200 });
      const send = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(second);

      await expect(sendModelRequest(send, target, request, true)).resolves.toBe(second);
      expect(send).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenNthCalledWith(1, target, request);
      expect(send).toHaveBeenNthCalledWith(2, target, request);
    }
  });

  it('does not replay mid-stream, uncertain, or unrelated errors', async () => {
    const errors = [
      systemFailure('ECONNRESET'),
      systemFailure('UND_ERR_SOCKET'),
      new TypeError('terminated'),
      Object.assign(new TypeError('fetch failed', { cause: new Error('unknown') }), {
        cause: { code: 'ECONNREFUSED' },
      }),
      new Error('ECONNREFUSED'),
    ];
    for (const error of errors) {
      const send = vi.fn(async () => {
        throw error;
      });
      await expect(sendModelRequest(send, target, request, true)).rejects.toBe(error);
      expect(send).toHaveBeenCalledTimes(1);
    }
  });

  it('only replays reusable POST requests with a string body', async () => {
    for (const nonReusable of [
      { method: 'PUT', body: 'x' },
      { body: 'x' },
      { method: 'POST' },
      { method: 'POST', body: new Uint8Array([1]) },
      { method: 'POST', body: new ReadableStream() },
    ]) {
      const error = systemFailure('ECONNREFUSED');
      const send = vi.fn(async () => {
        throw error;
      });
      await expect(sendModelRequest(send, target, nonReusable, true)).rejects.toBe(error);
      expect(send).toHaveBeenCalledTimes(1);
    }
  });

  it('supports signal cancellation during the retry wait and before retry', async () => {
    const controller = new AbortController();
    const first = new Response(null, {
      status: 429,
      headers: { 'retry-after': '3' },
    });
    const send = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(new Response('ok'));
    const aborted = new Error('cancelled');

    const pending = sendModelRequest(
      send,
      target,
      { ...request, signal: controller.signal },
      true,
    );
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    controller.abort(aborted);

    await expect(pending).rejects.toBe(aborted);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('throws immediately when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('already'));
    const send = vi.fn(async () => new Response('ok'));

    await expect(
      sendModelRequest(send, target, { ...request, signal: controller.signal }, true),
    ).rejects.toThrow('already');
    expect(send).not.toHaveBeenCalled();
  });
});
