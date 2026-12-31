// Terminal probe assertions copied beside scenario.json only when a turn
// requests terminalProbe. All MCP calls are real loopback HTTP requests.
const fs = require('node:fs')
const path = require('node:path')

// Keep in sync with thread-terminal.e2e.mjs. Only fixed literals are allowed
// in the real terminal commands typed by the test.
const TERMINAL_SENTINELS = {
  main: 'EVERON_THREAD_MAIN_7F3A9C2D',
  side: 'EVERON_THREAD_SIDE_4B8E1D6A',
}

let rpcId = 0

function check(value, reason) {
  if (!value) throw new Error(reason)
}

function mcpEndpoint(server) {
  check(server && server.type === 'http', 'MCP server must use HTTP')
  check(typeof server.url === 'string', 'MCP URL is missing')
  const match = /^http:\/\/127\.0\.0\.1:(\d+)\/mcp$/.exec(server.url)
  const port = match ? Number(match[1]) : 0
  check(match && port >= 1 && port <= 65535 && String(port) === match[1], 'MCP URL must be loopback /mcp')
  const header = Array.isArray(server.headers) && server.headers.find(item =>
    item && typeof item.name === 'string' && item.name.toLowerCase() === 'authorization')
  check(header && typeof header.value === 'string' && /^Bearer \S+$/.test(header.value),
    'MCP authorization header is missing')
  return { url: server.url, authorization: header.value }
}

function terminalMcpServers(params) {
  return (Array.isArray(params?.mcpServers) ? params.mcpServers : [])
    .filter(server => typeof server?.name === 'string' && server.name.startsWith('best-services-'))
    .map(mcpEndpoint)
}

const sanitizeMcpError = message => String(message)
  .replace(/Bearer\s+\S+/gi, '[redacted]')
  .replace(/[\p{Cc}\p{Cf}]/gu, '')
  .slice(0, 200)

async function postMcp(server, method, params) {
  let response
  try {
    response = await fetch(server.url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        accept: 'application/json, text/event-stream',
        authorization: server.authorization,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
      signal: AbortSignal.timeout(15000),
    })
  } catch {
    throw new Error(`MCP ${method} request failed`)
  }
  check(response.ok, `MCP ${method} failed with HTTP ${response.status}`)
  const contentType = response.headers.get('content-type') ?? ''
  check(/^application\/json(?:\s*;|$)/i.test(contentType), `MCP ${method} did not return JSON`)
  let payload
  try {
    payload = await response.json()
  } catch {
    throw new Error(`MCP ${method} returned invalid JSON`)
  }
  check(payload && typeof payload === 'object' && !Array.isArray(payload), `MCP ${method} returned invalid response`)
  if (payload.error) throw new Error(`MCP ${method} failed: ${sanitizeMcpError(payload.error.message ?? 'unknown error')}`)
  check('result' in payload, `MCP ${method} returned no result`)
  return payload.result
}

function toolResult(result, name) {
  check(result && typeof result === 'object', `${name} returned no result`)
  check(result.isError !== true, `${name} returned an error`)
  check(Array.isArray(result.content) && result.content.length === 1 &&
    result.content[0]?.type === 'text' && typeof result.content[0].text === 'string',
  `${name} returned invalid content`)
  try {
    return JSON.parse(result.content[0].text)
  } catch {
    throw new Error(`${name} returned non-JSON text`)
  }
}

async function probeTerminal(probe, session, run) {
  const servers = session.mcpServers ?? []
  check(servers.length > 0, 'Missing best-services MCP server')
  let server
  for (const candidate of servers) {
    const { tools } = await postMcp(candidate, 'tools/list', {})
    const names = Array.isArray(tools) ? tools.map(tool => tool?.name) : []
    if (names.includes('list_terminals') && names.includes('read_thread_terminal') &&
      (probe !== 'main' || names.includes('dev_service'))) {
      server = candidate
      break
    }
  }
  check(server, 'Missing terminal tools in best-services MCP')
  const listed = toolResult(await postMcp(server, 'tools/call', { name: 'list_terminals', arguments: {} }),
    'list_terminals')
  check(listed && Array.isArray(listed.terminals), 'list_terminals returned invalid result')
  check(listed.terminals.length === 1, `Expected exactly one own terminal, got ${listed.terminals.length}`)
  const info = listed.terminals[0]
  check(info && typeof info === 'object' && typeof info.terminalId === 'string' && info.terminalId,
    'list_terminals returned invalid terminal')
  const read = toolResult(await postMcp(server, 'tools/call', { name: 'read_thread_terminal', arguments: {} }),
    'read_thread_terminal')
  check(read && read.terminal && typeof read.terminal.terminalId === 'string' &&
    typeof read.output === 'string' && typeof read.truncated === 'boolean',
  'read_thread_terminal returned invalid result')
  check(read.terminal.terminalId === info.terminalId, 'read_thread_terminal selected a different terminal')
  check(read.output.length <= 16000, 'read_thread_terminal output exceeds 16000 characters')
  if (probe === 'main') {
    const match = new RegExp(TERMINAL_SENTINELS.main + ' (\\d+)').exec(read.output)
    check(match, 'main terminal output missing sentinel and port')
    const port = Number(match[1])
    check(Number.isInteger(port) && port > 0 && port <= 65535, 'main terminal output has invalid port')
    check(info.state === 'running', `main terminal state is ${info.state}, expected running`)
    check(typeof info.command === 'string' && info.command.includes('probe.cjs'),
      'main terminal command missing probe.cjs')
    check(Array.isArray(info.ports) && info.ports.includes(port), 'main terminal ports missing probe port')
    check(read.truncated === false, 'main terminal output unexpectedly truncated')
    const explicit = toolResult(await postMcp(server, 'tools/call', {
      name: 'read_thread_terminal', arguments: { terminalId: info.terminalId, lines: 20 },
    }), 'read_thread_terminal')
    check(explicit && explicit.terminal && typeof explicit.terminal.terminalId === 'string' &&
      typeof explicit.output === 'string' && typeof explicit.truncated === 'boolean',
    'read_thread_terminal explicit result invalid')
    check(explicit.terminal.terminalId === info.terminalId, 'read_thread_terminal explicit terminal mismatch')
    check(explicit.truncated === false, 'read_thread_terminal explicit result unexpectedly truncated')
    check(explicit.output.includes(TERMINAL_SENTINELS.main) && explicit.output.includes(String(port)),
      'read_thread_terminal explicit output missing sentinel or port')
    check(explicit.output.trim() === read.output.trim(), 'read_thread_terminal explicit output mismatch')
    const dev = toolResult(await postMcp(server, 'tools/call', { name: 'dev_service', arguments: { op: 'list' } }),
      'dev_service')
    check(dev && Array.isArray(dev.services), 'dev_service list returned invalid result')
    const service = dev.services.find(item => item && item.port === port)
    check(service && typeof service.id === 'string' && service.id, 'dev_service list missing probe port')
    check(Array.isArray(info.serviceIds) && info.serviceIds.includes(service.id),
      'main terminal serviceIds missing dev service id')
    fs.writeFileSync(path.join(run, 'thread-terminal-main-id'), info.terminalId, { flag: 'wx' })
    return
  }
  check(info.state === 'idle', `side terminal state is ${info.state}, expected idle`)
  check(read.truncated === false, 'side terminal output unexpectedly truncated')
  check(read.output.includes(TERMINAL_SENTINELS.side), 'side terminal output missing sentinel')
  check(!read.output.includes(TERMINAL_SENTINELS.main), 'side terminal output leaked main sentinel')
  const mainId = fs.readFileSync(path.join(run, 'thread-terminal-main-id'), 'utf8').trim()
  check(mainId.length > 0, 'main terminal id flag missing')
  const foreign = await postMcp(server, 'tools/call', {
    name: 'read_thread_terminal', arguments: { terminalId: mainId },
  })
  check(foreign && typeof foreign === 'object' && !Array.isArray(foreign) && foreign.isError === true,
    'side read_thread_terminal accepted main terminal id')
  check(!JSON.stringify(foreign).includes(TERMINAL_SENTINELS.main),
    'side read_thread_terminal leaked main terminal output')
  const again = toolResult(await postMcp(server, 'tools/call', {
    name: 'read_thread_terminal', arguments: {},
  }), 'read_thread_terminal')
  check(again && again.terminal && typeof again.terminal.terminalId === 'string' &&
    again.terminal.terminalId === info.terminalId && typeof again.output === 'string',
  'side read_thread_terminal unavailable after rejected main id')
  check(again.output.includes(TERMINAL_SENTINELS.side) && !again.output.includes(TERMINAL_SENTINELS.main),
    'side read_thread_terminal output changed after rejected main id')
}

async function verifyTerminalProbe(probe, session, run) {
  try {
    await probeTerminal(probe, session, run)
  } catch (error) {
    const diagnostic = sanitizeMcpError(`${probe}: ${error?.message ?? 'terminal probe failed'}`)
    fs.writeFileSync(path.join(run, 'thread-terminal-diagnostic.txt'), diagnostic, { flag: 'w' })
    throw new Error(diagnostic)
  }
}

module.exports = { terminalMcpServers, verifyTerminalProbe }
