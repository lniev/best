import type {
  PluginHostResult,
  PluginSdkContext,
  PluginSdkEvent,
  PluginSdkResponse,
  PluginTaskSnapshot,
  PluginTaskLookup,
  PluginTaskCancelResult,
  PluginTaskResultPage,
} from '@best/contracts';
import {
  decode,
  disconnected,
  encode,
  matches,
  SdkError,
  unsupported,
  type Request,
} from './frames.js';

type Results = {
  connect: null;
  'context.get': PluginSdkContext;
  'host.call': PluginHostResult;
  'views.open': boolean;
  'files.selectRead': never;
  'services.call': PluginTaskSnapshot;
  'tasks.lookup': PluginTaskLookup;
  'tasks.get': PluginTaskSnapshot;
  'tasks.subscribe': null;
  'tasks.unsubscribe': null;
  'tasks.cancel': PluginTaskCancelResult;
  'tasks.readResult': PluginTaskResultPage;
  disconnect: null;
};

type View = {
  listen(callback: (text: string) => void): void;
  send(text: string): void;
};
// A second listen would invalidate the current renderer session.
const connected = new WeakSet<View>();

type Pending = {
  receive(reply: PluginSdkResponse): void;
  reject(error: SdkError): void;
};

export function createChannel(
  onEvent: (event: PluginSdkEvent) => void,
  onClose: () => void,
) {
  const endpoint =
    typeof self !== 'undefined' &&
    (self as { __bestViewV1?: View }).__bestViewV1;
  if (
    !endpoint ||
    typeof endpoint.listen !== 'function' ||
    typeof endpoint.send !== 'function' ||
    typeof crypto === 'undefined' ||
    typeof crypto.getRandomValues !== 'function'
  )
    throw unsupported();

  const view = endpoint;
  if (connected.has(view)) throw new SdkError('CONFLICT', '当前视图已经连接');
  connected.add(view);
  const pending = new Map<string, Pending>();
  const used = new Set<string>();
  let closed = false;

  function assertOpen() {
    if (closed) throw disconnected();
  }
  function nextId(except?: string) {
    assertOpen();
    for (let i = 0; i < 4; i++) {
      const id = Array.from(
        crypto.getRandomValues(new Uint8Array(16)),
        (byte) => byte.toString(16).padStart(2, '0'),
      ).join('');
      if (id !== except && !used.has(id)) return id;
    }
    throw new SdkError('CONFLICT', '无法生成请求标识');
  }

  function close(notify = true) {
    if (closed) return;
    let id: string | undefined;
    if (notify) {
      try {
        id = nextId();
      } catch {
        /* Discard even if randomness is unavailable. */
      }
    }
    closed = true;
    onClose();
    for (const item of pending.values()) item.reject(disconnected());
    pending.clear();
    used.clear();
    if (id) {
      try {
        view.send(encode({ method: 'disconnect', requestId: id, params: {} }));
      } catch {
        /* Local disposal never depends on the final frame. */
      }
    }
  }

  try {
    view.listen((text) => {
      if (closed) return;
      const frame = decode(text);
      if (!frame) return;
      if ('event' in frame) onEvent(frame);
      else pending.get(frame.requestId)?.receive(frame);
    });
  } catch {
    close(false);
    throw disconnected();
  }

  function request<R extends Request>(
    input: R,
    onSuccess?: () => void,
  ): Promise<Results[R['method']]> {
    return new Promise((resolve, reject) => {
      if (closed) return reject(disconnected());
      const { requestId, method } = input;
      if (used.has(requestId))
        return reject(new SdkError('CONFLICT', '请求标识已使用'));
      if (
        (method !== 'tasks.unsubscribe' && pending.size >= 16) ||
        used.size >= 4096
      )
        return reject(new SdkError('NOT_READY', '请求过多'));
      const text = encode(input);
      used.add(requestId);
      const timeout = setTimeout(
        () => fail(new SdkError('TIMEOUT', '请求超时，请核对任务状态')),
        method === 'connect' ? 10000 : 60000,
      );
      function finish() {
        clearTimeout(timeout);
        pending.delete(requestId);
      }
      function fail(error: SdkError) {
        finish();
        reject(error);
      }
      pending.set(requestId, {
        reject: fail,
        receive(reply) {
          if (!reply.ok) {
            const { code, message } = reply.error;
            fail(new SdkError(code, message));
            if (
              code === 'DISCONNECTED' ||
              code === 'STALE_CONTEXT' ||
              code === 'ACCESS_REVOKED'
            )
              close(false);
            return;
          }
          if (!matches(input, reply.data)) return;
          finish();
          onSuccess?.();
          resolve(reply.data as Results[R['method']]);
        },
      });
      try {
        view.send(text);
      } catch {
        close(false);
      }
    });
  }

  return { request, nextId, close, assertOpen };
}

export type Channel = ReturnType<typeof createChannel>;
