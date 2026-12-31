import {
  DEV_SERVICE_MAX_RESULT_CHARS,
  type DevService,
  type DevServiceResult,
} from '@best/contracts'
import { redactServiceText } from './runner'

function forModel(service: DevService): DevService {
  const { command, ...details } = service
  return {
    ...details,
    ...(command && { command: redactServiceText(command).slice(0, 1024) }),
  }
}

export function forServiceTool(result: DevServiceResult): DevServiceResult {
  if (result.services) {
    const services: DevService[] = []
    let size = 0
    for (const item of result.services) {
      const service = forModel(item)
      size += JSON.stringify(service).length + 1
      if (size > DEV_SERVICE_MAX_RESULT_CHARS - 256)
        return { services, output: '服务列表超过工具返回上限，请在终端的服务面板查看完整列表。' }
      services.push(service)
    }
    return { services }
  }
  return result.service ? { service: forModel(result.service) } : result
}
