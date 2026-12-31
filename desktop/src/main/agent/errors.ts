import { HISTORY_BUSY_MESSAGE } from '../../shared/local-profile'

export class AgentError extends Error {}

export class HistoryBusyError extends AgentError {
  constructor() {
    super(HISTORY_BUSY_MESSAGE)
  }
}

// Only adapters with a definite authentication signal should retire a previously usable list.
export class AgentSignInRequired extends AgentError {}

export function ensure(value: unknown, message = '请求已失效，请重新选择项目或会话'): asserts value {
  if (!value) throw new AgentError(message)
}
