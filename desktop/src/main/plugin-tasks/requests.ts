import {
  PLUGIN_SDK_LIMITS,
  conversationParamsSchema,
  pluginParamsSchema,
  pluginResourcesSchema,
  pluginSdkIdSchema,
} from '@best/contracts'
import type { PluginTaskIntent } from '@best/workspace/plugin-task-host'
import type { TaskRequest } from '../../shared/plugin-tasks'
import { check } from '../device/channel'

function object(value: unknown): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype)
}

function exact(value: Record<string, unknown>, ...keys: string[]) {
  check(Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k)))
}

function anchor(value: unknown) {
  object(value)
  exact(value, 'conversationId', 'messageId')
  return {
    conversationId: conversationParamsSchema.parse({ id: value.conversationId }).id,
    messageId: conversationParamsSchema.parse({ id: value.messageId }).id,
  }
}

const ref = pluginResourcesSchema.omit({ files: true, userId: true })

export function intent(value: unknown, userId: number): PluginTaskIntent {
  object(value)
  const { kind } = value
  if (kind === 'list' || kind === 'card') {
    exact(value, 'kind', 'taskId', ...(kind === 'card' ? ['anchor'] : []))
    const taskId = pluginSdkIdSchema.parse(value.taskId)
    return kind === 'list' ? { kind, taskId } : { kind, taskId, anchor: anchor(value.anchor) }
  }
  check(kind === 'chat' || kind === 'sidebar')
  exact(value, 'kind', 'target', ...(kind === 'chat' ? ['anchor'] : []))
  const target = { ...ref.parse(value.target), userId }
  return kind === 'sidebar' ? { kind, target } : { kind, target, anchor: anchor(value.anchor) }
}

export function request(value: unknown): TaskRequest {
  object(value)
  const { kind } = value
  switch (kind) {
    case 'verified':
    case 'list':
      exact(value, 'kind')
      return { kind }
    case 'upgrade':
      exact(value, 'kind', 'installationId')
      return { kind, ...pluginParamsSchema.parse({ installationId: value.installationId }) }
    case 'cards':
      exact(value, 'kind', 'anchor')
      return { kind, anchor: anchor(value.anchor) }
    case 'command': {
      exact(value, 'kind', 'action')
      // U validates the strict discriminated command again before looking up the task.
      const a = value.action
      object(a)
      const taskId = pluginSdkIdSchema.parse(a.taskId)
      if (a.kind === 'stop' || a.kind === 'clear') {
        exact(a, 'kind', 'taskId')
        return { kind, action: { kind: a.kind, taskId } }
      }
      exact(a, 'kind', 'taskId', 'promptId', 'allow')
      check(a.kind === 'decide' && typeof a.allow === 'boolean')
      return { kind, action: { kind: 'decide', taskId, promptId: pluginSdkIdSchema.parse(a.promptId), allow: a.allow } }
    }
    case 'result': {
      exact(value, 'kind', 'query')
      const q = value.query
      object(q)
      check(Object.keys(q).every((k) => ['taskId', 'cursor', 'limit'].includes(k)))
      const { cursor, limit } = q
      check(
        limit === undefined ||
          (typeof limit === 'number' && Number.isInteger(limit) && limit > 0 && limit <= PLUGIN_SDK_LIMITS.pageSize),
      )
      return {
        kind,
        query: {
          taskId: pluginSdkIdSchema.parse(q.taskId),
          limit,
          cursor: pluginSdkIdSchema.optional().parse(cursor),
        },
      }
    }
    default:
      throw new Error('操作不可用')
  }
}
