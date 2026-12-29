import type {
  PluginHostCall,
  PluginSdkClient,
  PluginSdkConnect,
  PluginTaskSnapshot,
} from '@best/contracts';
import { createChannel } from './channel.js';
import { hasFields, invalid, isId, SdkError, unsupported } from './frames.js';
import { subscriptions, type Updates } from './subscriptions.js';

export type {
  PluginHostCall,
  PluginHostResult,
  PluginSdkConnect,
  PluginSdkClient,
  PluginSdkContext,
  PluginSdkCapability,
  PluginSdkError,
  PluginSdkErrorCode,
  PluginServiceCall,
  PluginTaskTarget,
  PluginTaskSnapshot,
  PluginTaskLookup,
  PluginTaskCancelResult,
  PluginTaskResultPage,
} from '@best/contracts';

type Call = { count: number; pending?: Promise<PluginTaskSnapshot> };

function taskRef(params: { taskId: string }) {
  if (!hasFields(params, ['taskId']) || !isId(params.taskId)) throw invalid();
  return { taskId: params.taskId };
}

// Keep the page bundle dependency-free. Reject form errors before they can
// close the channel. The trusted host always validates the full contract.
function hostInput(input: PluginHostCall): PluginHostCall {
  if (!input || typeof input !== 'object') throw invalid();
  const action = Object.getOwnPropertyDescriptor(input, 'action')
    ?.value as PluginHostCall['action'];
  function field(key: string, max: number) {
    const value: unknown = Object.getOwnPropertyDescriptor(input, key)?.value;
    if (typeof value !== 'string' || value.length > max) throw invalid();
    return value;
  }
  function path() {
    const value = field('path', 1024);
    if (!value && action === 'files.list') return value;
    if (
      /^[a-z]:/i.test(value) ||
      /[\\\p{Cc}\p{Cf}\p{Cs}]/u.test(value) ||
      value
        .split('/')
        .some((s) => !s || s === '.' || s === '..' || s.length > 255)
    )
      throw invalid();
    return value;
  }
  let copy: PluginHostCall;
  switch (action) {
    case 'browser.open': {
      const url = field('url', 2048);
      try {
        const parsed = new URL(url);
        if (
          !/^https?:\/\/[^/]/i.test(url) ||
          /[\s\\\p{Cc}\p{Cf}\p{Cs}]/u.test(url) ||
          !parsed.hostname ||
          parsed.username ||
          parsed.password
        )
          throw invalid();
      } catch {
        throw invalid();
      }
      copy = { action, url };
      break;
    }
    case 'terminal.run': {
      const command = field('command', 4096);
      if (!command.trim() || /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(command))
        throw invalid();
      copy = { action, command };
      break;
    }
    case 'services.logs':
    case 'services.restart': {
      const serviceId = field('serviceId', 36);
      if (
        !/^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/.test(
          serviceId,
        )
      )
        throw invalid();
      copy = { action, serviceId };
      break;
    }
    case 'files.list':
      copy = Object.hasOwn(input, 'path')
        ? { action, path: path() }
        : { action };
      break;
    case 'files.read':
      copy = { action, path: path() };
      break;
    case 'files.write': {
      const content = field('content', 12000);
      if (
        /[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(content.replace(/[\t\r\n]/g, ''))
      )
        throw invalid();
      copy = { action, path: path(), content };
      break;
    }
    case 'browser.read':
    case 'services.list':
      copy = { action };
      break;
    default:
      throw invalid();
  }
  if (!hasFields(input, Object.keys(copy))) throw invalid();
  return copy;
}

export const connect: PluginSdkConnect = async (options) => {
  if (!hasFields(options, ['sdkMajor'])) throw invalid();
  if (options.sdkMajor !== 1) throw unsupported();
  const updates: Updates = new Map();
  const calls = new Map<string, Call>();
  const channel = createChannel(
    (event) => updates.get(event.subscriptionId)?.(event.data),
    () => {
      updates.clear();
      calls.clear();
    },
  );
  const { request, nextId, close, assertOpen } = channel;
  try {
    await request({
      requestId: nextId(),
      method: 'connect',
      params: { sdkMajor: 1 },
    });
  } catch (error) {
    close(false);
    throw error;
  }

  const get: PluginSdkClient['tasks']['get'] = async (params) =>
    request({
      requestId: nextId(),
      method: 'tasks.get',
      params: taskRef(params),
    });

  const lookup: PluginSdkClient['tasks']['lookup'] = async (params) => {
    assertOpen();
    if (!hasFields(params, ['target', 'requestId']) || !isId(params.requestId))
      throw invalid();
    const { target, requestId } = params;
    if (target === 'reader.compare') throw unsupported();
    if (target !== 'math.squares') throw invalid();
    return request({
      requestId: nextId(requestId),
      method: 'tasks.lookup',
      params: { target, requestId },
    });
  };

  const call: PluginSdkClient['services']['call'] = async (params) => {
    assertOpen();
    if (
      !hasFields(params, ['target', 'input', 'requestId']) ||
      !isId(params.requestId)
    )
      throw invalid();
    const { target, requestId, input } = params;
    if (target === 'reader.compare') throw unsupported();
    if (
      target !== 'math.squares' ||
      !hasFields(input, ['count']) ||
      !Number.isInteger(input.count) ||
      input.count < 1 ||
      input.count > 10000
    )
      throw invalid();
    const { count } = input;
    const existing = calls.get(requestId);
    if (existing) {
      if (existing.count !== count)
        throw new SdkError('CONFLICT', '同一请求标识不能更换参数');
      if (existing.pending) return existing.pending;
      // Do not cache a prior authorization or send another operation.
      const receipt = await lookup({ target, requestId });
      if (receipt.status === 'accepted') return receipt.task;
      throw new SdkError('NOT_READY', '请核对原请求的受理状态');
    }
    if (calls.size >= 4096) throw new SdkError('NOT_READY', '请求过多');
    const entry: Call = { count };
    calls.set(requestId, entry);
    try {
      entry.pending = request({
        requestId,
        method: 'services.call',
        params: { target, input: { count } },
      });
      return await entry.pending;
    } finally {
      delete entry.pending;
    }
  };

  const client: PluginSdkClient = {
    host: {
      async call(input) {
        assertOpen();
        return request({
          requestId: nextId(),
          method: 'host.call',
          params: hostInput(input),
        });
      },
    },
    context: {
      get: async () =>
        request({ requestId: nextId(), method: 'context.get', params: {} }),
    },
    views: {
      async open(params) {
        if (
          !hasFields(params, ['target']) ||
          typeof params.target !== 'string' ||
          !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(params.target)
        )
          throw invalid();
        return request({
          requestId: nextId(),
          method: 'views.open',
          params: { target: params.target },
        });
      },
    },
    files: {
      async selectRead(params) {
        assertOpen();
        if (!hasFields(params, ['target']) || params.target !== 'pair')
          throw invalid();
        throw unsupported();
      },
    },
    services: { call },
    tasks: {
      lookup,
      get,
      subscribe: subscriptions(channel, updates, get),
      async cancel(params) {
        return request({
          requestId: nextId(),
          method: 'tasks.cancel',
          params: taskRef(params),
        });
      },
      async readResult(params) {
        if (!params || typeof params !== 'object') throw invalid();
        if (
          !hasFields(params, [
            'taskId',
            ...('cursor' in params ? ['cursor'] : []),
            ...('limit' in params ? ['limit'] : []),
          ])
        )
          throw invalid();
        const { taskId, cursor, limit } = params;
        if (
          !isId(taskId) ||
          (cursor !== undefined && !isId(cursor)) ||
          (limit !== undefined &&
            (!Number.isInteger(limit) || limit < 1 || limit > 100))
        )
          throw invalid();
        return request({
          requestId: nextId(),
          method: 'tasks.readResult',
          params: { taskId, cursor, limit },
        });
      },
    },
    errors: {
      is: (error, code) => error instanceof SdkError && error.code === code,
      message: (error) =>
        error instanceof SdkError ? error.message : '请求未完成',
    },
    disconnect: () => close(),
  };
  return client;
};
