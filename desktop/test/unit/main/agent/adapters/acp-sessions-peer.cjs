// A real stdio peer. No commands run or MCP URLs are contacted.
const { appendFileSync, existsSync } = require('node:fs')
const { createInterface } = require('node:readline')

const send = frame => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }))
let sessionId
let attempts = 0
let watch
const update = (update, session = sessionId) => send({ method: 'session/update', params: { sessionId: session, update } })
const answer = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
const usage = () => update({ sessionUpdate: 'usage_update', used: 300, size: 8000 })
const finish = id => send({ id, result: { stopReason: 'end_turn' } })

function background() {
  update({ sessionUpdate: 'tool_call', toolCallId: 'bg', title: 'Bash', kind: 'execute',
    status: 'in_progress', rawInput: { command: 'demo', run_in_background: true } })
  watch = setInterval(() => {
    if (!existsSync('release')) return
    clearInterval(watch)
    usage()
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'wrong session' } }, 'other')
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'bg', status: 'completed' })
    send({ id: 'permission', method: 'session/request_permission', params: {
      sessionId,
      options: [{ kind: 'allow_once', name: 'Once', optionId: 'once' }],
      toolCall: { toolCallId: 'check', title: 'Bash', kind: 'execute', rawInput: { command: 'demo' } },
    } })
  }, 10)
}

createInterface({ input: process.stdin }).on('close', () => clearInterval(watch)).on('line', line => {
  const { id, method, params, result } = JSON.parse(line)
  const server = params?.mcpServers?.[0]
  const prompt = params?.prompt?.[0]?.text
  // Only record which synthetic grant matched, never a raw header or prompt.
  const grant = ['first', 'second'].find(value => server?.headers?.[0]?.value === 'Bearer ' + value)
  appendFileSync('requests', JSON.stringify({ pid: process.pid, method, sessionId: params?.sessionId, grant }) + '\n')
  const ok = result => send({ id, result })
  if (id === 'permission') {
    answer(result?.outcome?.optionId === 'once' ? 'notification' : 'denied')
    return usage()
  }
  if (method === 'initialize') return ok({
    protocolVersion: params.protocolVersion,
    agentCapabilities: {
      loadSession: true, sessionCapabilities: { resume: {}, close: {} }, mcpCapabilities: { http: true },
    },
  })
  if (method === 'session/new') {
    sessionId = 'thread-' + process.pid
    return ok({ sessionId })
  }
  if (method === 'session/load' || method === 'session/resume') {
    sessionId = params.sessionId
    return ok({})
  }
  if (method === 'session/close') {
    sessionId = undefined
    return ok({})
  }
  if (method === 'session/cancel') return
  if (method !== 'session/prompt' || sessionId !== params.sessionId) process.exit(2)
  attempts++
  if (prompt === 'disconnect') process.exit(0)
  if (prompt === 'busy' && attempts === 1 || prompt === 'other-error' || prompt === 'wrong-code') {
    return send({ id, error: {
      code: prompt === 'wrong-code' ? -32603 : -32600, message: 'turn.agent_busy',
      data: { code: prompt === 'other-error' ? 'another_error' : 'turn.agent_busy' },
    } })
  }
  if (prompt === 'background') background()
  answer('accepted')
  finish(id)
  usage()
})
