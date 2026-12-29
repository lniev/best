import type {
  PluginSdkError,
  PluginSdkErrorCode,
  PluginSdkEvent,
  PluginSdkRequest,
  PluginSdkResponse,
  PluginTaskSnapshot,
} from '@best/contracts';

export type Request =
  | Exclude<PluginSdkRequest, { method: 'connect' }>
  | { requestId: string; method: 'connect'; params: { sdkMajor: 1 } };

export class SdkError extends Error implements PluginSdkError {
  constructor(
    readonly code: PluginSdkErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export function invalid() {
  return new SdkError('INVALID_REQUEST', '请检查请求参数');
}

export function disconnected() {
  return new SdkError('DISCONNECTED', '视图连接已关闭');
}

export function unsupported() {
  return new SdkError('UNSUPPORTED', '当前视图不支持此功能');
}

export function isId(value: unknown): value is string {
  return (
    typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value)
  );
}

export function hasFields(value: unknown, keys: string[]) {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every((key) => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      return field?.enumerable && 'value' in field;
    })
  );
}

export function encode(request: Request) {
  try {
    const text = JSON.stringify(request);
    if (text.length <= 32768) return text;
  } catch {
    // Never forward an exception from a page-supplied object.
  }
  throw invalid();
}

// The trusted host validates the full contracts before delivery. Here we
// correlate the private renderer's JSON with this view's outstanding work.
export function decode(
  text: string,
): PluginSdkResponse | PluginSdkEvent | undefined {
  if (typeof text !== 'string' || text.length > 32768) return;
  try {
    const frame = JSON.parse(text);
    if (!frame || JSON.stringify(frame) !== text) return;
    if (
      frame.event === 'task.updated' &&
      isId(frame.subscriptionId) &&
      hasFields(frame, ['subscriptionId', 'event', 'data']) &&
      isSnapshot(frame.data)
    )
      return frame;
    if (!isId(frame.requestId)) return;
    if (frame.ok === true && hasFields(frame, ['requestId', 'ok', 'data']))
      return frame;
    if (
      frame.ok === false &&
      hasFields(frame, ['requestId', 'ok', 'error']) &&
      hasFields(frame.error, ['code', 'message']) &&
      typeof frame.error.code === 'string' &&
      typeof frame.error.message === 'string' &&
      frame.error.message.length <= 128
    )
      return frame;
  } catch {
    // Drop malformed, non-canonical or out-of-direction frames.
  }
}

function isSnapshot(value: PluginTaskSnapshot) {
  return (
    value &&
    isId(value.taskId) &&
    Number.isSafeInteger(value.seq) &&
    value.seq > 0 &&
    [
      'queued',
      'running',
      'waiting_user',
      'cancelling',
      'cancelled',
      'succeeded',
      'failed',
      'interrupted',
    ].includes(value.state)
  );
}

type Data = Extract<PluginSdkResponse, { ok: true }>['data'];

export function matches(request: Request, data: Data) {
  switch (request.method) {
    case 'connect':
    case 'disconnect':
    case 'tasks.subscribe':
    case 'tasks.unsubscribe':
      return data === null;
    case 'views.open':
      return typeof data === 'boolean';
    case 'host.call':
      return (
        !!data &&
        typeof data === 'object' &&
        'action' in data &&
        data.action === request.params.action &&
        typeof data.text === 'string' &&
        data.text.length <= 20000 &&
        (!('truncated' in data) || typeof data.truncated === 'boolean') &&
        hasFields(data, [
          'action',
          'text',
          ...('truncated' in data ? ['truncated'] : []),
        ])
      );
    case 'files.selectRead':
      return false;
    case 'context.get':
      return (
        data &&
        typeof data === 'object' &&
        'viewId' in data &&
        Array.isArray(data.capabilities) &&
        hasFields(data, [
          'locale',
          'theme',
          'platform',
          'viewId',
          'capabilities',
          ...('taskId' in data ? ['taskId'] : []),
        ])
      );
    case 'services.call':
      return (
        request.params.target === 'math.squares' &&
        data &&
        typeof data === 'object' &&
        'state' in data &&
        isSnapshot(data)
      );
    case 'tasks.get':
    case 'tasks.cancel':
      return (
        data &&
        typeof data === 'object' &&
        'state' in data &&
        isSnapshot(data) &&
        data.taskId === request.params.taskId &&
        (request.method === 'tasks.get' ||
          [
            'cancelling',
            'cancelled',
            'succeeded',
            'failed',
            'interrupted',
          ].includes(data.state))
      );
    case 'tasks.lookup':
      return (
        request.params.target === 'math.squares' &&
        data &&
        typeof data === 'object' &&
        'status' in data &&
        (data.status === 'unknown' ||
          data.status === 'not_accepted' ||
          (data.status === 'accepted' && isSnapshot(data.task)))
      );
    case 'tasks.readResult': {
      const { limit = 20, cursor } = request.params;
      return (
        data &&
        typeof data === 'object' &&
        'items' in data &&
        Array.isArray(data.items) &&
        data.items.length <= limit &&
        (!cursor || cursor !== data.nextCursor) &&
        (!data.items.length ||
          (cursor ? data.items[0]?.index > 1 : data.items[0]?.index === 1))
      );
    }
  }
}
