export class AgentError extends Error {}

// Only adapters with a definite authentication signal should retire a previously usable list.
export class AgentSignInRequired extends AgentError {}

export function ensure(value: unknown, message = '请求已失效，请重新选择项目或会话'): asserts value {
  if (!value) throw new AgentError(message)
}
