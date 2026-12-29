import { randomUUID } from 'node:crypto'
import type { McpDiscovery } from '@best/contracts'
import { describeTool, publishTool } from '@best/mcp-client'
import { discovery, publication } from '../mcp/discovery.fixture'
import { deployment } from '../../../../src/main/local-host/deployment'
import { readLogin } from '../../../../src/main/local-host/exchange'

export function fixture(multiple = false) {
  const endpoint = 'tls://localhost:9443'
  const api = 'https://api.invalid'
  const sid = randomUUID()
  const token = 'x.' + Buffer.from(JSON.stringify({
    sub: '7', sid, exp: Math.floor(Date.now() / 1000) + 900,
  })).toString('base64url') + '.x'
  const auth = {
    code: 0, message: 'ok', requestId: 'r',
    data: { user: { id: 7, username: 'local' }, accessToken: token, tokenType: 'Bearer', expiresIn: 900 },
  }
  const login = readLogin(auth)
  const window = Object.freeze({ userId: 7, sessionId: sid, windowId: 3, frameId: 1 })
  const tools = multiple ? [publication, publishTool(discovery('number', 'distance'))] : [publication]
  const profile = {
    id: 'units', binary: 'converter', argv: ['--stdio', 'normal'], sha256: '1'.repeat(64),
    tools: tools.map(({ wireName, definitionHash }) => ({ wireName, definitionHash })),
  }
  const outputs = Object.fromEntries(tools.map(tool => [tool.wireName, { cm: 'number' }]))
  const config = deployment(JSON.stringify({
    api, endpoint, serverPin: 'a'.repeat(64),
    services: [{ label: 'Length', profile, protocolVersion: '2025-11-25', outputs }],
  }), api)
  const stop = new AbortController()
  const lease = Object.freeze({
    ...window, generation: 1, leaseId: randomUUID(), deviceId: randomUUID(),
    expiresAt: Date.now() + 60_000, revoked: stop.signal,
  })
  const binding = { connectionId: randomUUID(), serviceId: randomUUID(), revision: 2, transport: 'stdio' as const }
  const directory: McpDiscovery = {
    protocolVersion: '2025-11-25',
    connection: { ...binding, status: 'available', label: 'Length', enabled: true, hasCredential: false },
    tools: { list: tools.map(tool => ({
      ...binding, id: 'mcp.t' + randomUUID().replaceAll('-', '') + '@1', ...describeTool(tool),
      status: 'available', effect: 'read',
    })) },
  }
  const toolId = directory.tools.list[0].id
  return { api, window, config, login, auth, lease, stop, directory, profile, toolId }
}
