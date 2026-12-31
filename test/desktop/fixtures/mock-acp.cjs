// Standalone ACP peer copied beside the test run's scenario.json. No model or
// shell command runs; terminalProbe only calls the injected loopback MCP.
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { createInterface } = require('node:readline')
const { setTimeout: wait } = require('node:timers/promises')
const { createMeter } = require('./kimi-usage.cjs')

if (process.argv.includes('--version')) {
  console.log('0.4.0')
  process.exit(0)
}

const scenario = JSON.parse(fs.readFileSync(path.join(__dirname, 'scenario.json'), 'utf8'))
const run = fs.realpathSync(__dirname)
const root = path.join(run, path.basename(scenario.root))
const usesTerminalMcp = scenario.turns.some(turn => turn.terminalProbe)
const configOptions = [{
  id: 'model', type: 'select', category: 'model', name: 'Model', currentValue: 'sample',
  options: [{ value: 'sample', name: '本机示例' }],
}]
const send = frame => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }))
let session
let busy = false
let permission
let terminalProbeModule
const loadTerminalProbe = () => terminalProbeModule ??= require('./terminal-probe.cjs')
const commands = [
  ...(scenario.turns.some(t => t.usage) ? ['usage'] : []),
  ...(scenario.turns.some(t => t.compact && t.compact.mode !== 'auto') ? ['compact'] : []),
]
const update = fields => send({ method: 'session/update', params: { sessionId: session.id, update: fields } })
const answer = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
const done = { stopReason: 'end_turn' }

function check(value, reason) {
  if (!value) throw new Error(reason)
}

// Only match the current message: a side chat can quote a complete parent
// turn, including the prompt for a different edit in this same scenario.
function userText(text) {
  return text
    .replace(/^\[父会话历史数据\]\n[^\n]*\n\n\[本轮输入\]\n/, '')
    .replace(/^(?:\[更早的问答摘要\]\n[^\n]*\n)?\[先前问答数据\]\n[^\n]*\n\n当前用户消息：\n/, '')
}

function verifyRoot() {
  check(path.isAbsolute(scenario.root) && path.dirname(root) === run && fs.realpathSync(scenario.root) === root &&
    fs.lstatSync(root).isDirectory() && fs.realpathSync(process.cwd()) === root &&
    fs.realpathSync(session.cwd) === root, 'Unexpected ACP project')
}

function target(edit) {
  const { path: name, before, after } = edit
  check(typeof name === 'string' && typeof before === 'string' && typeof after === 'string' &&
    !/[\\:\0]/.test(name) && name.split('/').every(x => x && x !== '.' && x !== '..'), 'Invalid edit')
  const file = path.join(root, name)
  check(fs.realpathSync(file) === file, 'Symlinks are not allowed')
  const stat = fs.lstatSync(file)
  check(stat.isFile() && stat.nlink === 1 && fs.readFileSync(file).equals(Buffer.from(before)),
    'Expected a regular fixture file with its original contents')
  return { file, stat }
}

// Re-check the originally validated inode after reporting the edit. Opening
// without O_TRUNC keeps a replaced file safe even if the path changed.
function write(target, edit) {
  verifyRoot()
  const { file, stat } = target
  const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW)
  try {
    const current = fs.fstatSync(fd)
    check(current.dev === stat.dev && current.ino === stat.ino && current.nlink === 1 &&
      fs.realpathSync(file) === file && fs.readFileSync(fd).equals(Buffer.from(edit.before)), 'Fixture file changed')
    const bytes = Buffer.from(edit.after)
    check(fs.writeSync(fd, bytes, 0, bytes.length, 0) === bytes.length, 'Incomplete fixture write')
    fs.ftruncateSync(fd, bytes.length)
  } finally {
    fs.closeSync(fd)
  }
}

// Keep the prompt open while the real approval card is waiting. The command
// is display-only: neither the text nor the decision can launch a command.
async function ask({ command }) {
  const id = randomUUID()
  const toolCall = { toolCallId: randomUUID(), title: 'Bash', kind: 'execute', rawInput: { command } }
  update({ sessionUpdate: 'tool_call', ...toolCall, status: 'pending' })
  const result = new Promise((resolve, reject) => { permission = { id, resolve, reject } })
  send({ id, method: 'session/request_permission', params: {
    sessionId: session.id, toolCall,
    options: [{ kind: 'allow_once', optionId: 'once', name: 'Allow once' }],
  } })
  const decision = await result
  if (decision?.outcome === 'cancelled') return false
  check(decision?.outcome === 'selected' && decision.optionId === 'once', 'Unexpected permission decision')
  update({ sessionUpdate: 'tool_call_update', toolCallId: toolCall.toolCallId, status: 'completed' })
  return true
}

async function streamText(reply, stream) {
  if (!stream) return answer(reply)
  const chars = Array.from(reply)
  for (let i = 0; i < chars.length; i += stream.chunkSize) {
    if (i) await wait(stream.intervalMs)
    answer(chars.slice(i, i + stream.chunkSize).join(''))
  }
}

async function compact(meter, plan) {
  const { used, size } = meter.read()
  if (plan.mode === 'auto') answer('Compacting conversation context…')
  await wait(plan.delayMs)
  meter.setUsed(plan.after)
  answer(`Compaction completed.\n- Messages compacted: ${plan.messages}\n- Tokens before: ${used}\n- Tokens after: ${plan.after}`)
  update({ sessionUpdate: 'usage_update', used: plan.after, size })
}

async function prompt(params) {
  check(session && session.id === params.sessionId, 'Invalid ACP session')
  verifyRoot()
  const [message] = params.prompt
  check(params.prompt.length === 1 && message?.type === 'text', 'Expected a text prompt')
  const meter = createMeter(root, session.id)
  if (message.text === '/usage') {
    const { used, size, input, output } = meter.read()
    answer(`Context: ${used} / ${size} tokens\nSession total: ${input} input, ${output} output`)
    return done
  }
  if (message.text === '/compact') {
    const plan = meter.takeManual()
    check(plan, 'No manual compaction scheduled')
    await compact(meter, plan)
    return done
  }
  const input = userText(message.text)
  const matches = scenario.turns.filter(turn => turn.prompt === input)
  check(input && matches.length === 1 && typeof matches[0].reply === 'string', 'Unknown or ambiguous fixture prompt')
  const { approval, edits, reply, stream, usage, compact: plan, outcome, terminalProbe } = matches[0]
  if (terminalProbe)
    await loadTerminalProbe().verifyTerminalProbe(terminalProbe, session, run)
  if (commands.includes('compact')) meter.takeManual()
  if (approval && !await ask(approval)) {
    answer(approval.deniedReply)
    return done
  }
  const files = edits.map(target)
  check(new Set(files.map(target => target.file)).size === files.length, 'Duplicate edit')
  for (const [index, edit] of edits.entries()) {
    const { file } = files[index]
    const tool = {
      toolCallId: randomUUID(), title: 'Editing ' + edit.path, kind: 'edit',
      locations: [{ path: file }],
      content: [{ type: 'diff', path: file, oldText: edit.before, newText: edit.after }],
    }
    update({ ...tool, sessionUpdate: 'tool_call', status: 'in_progress' })
    // Report the edit before writing so Everon can capture the original.
    await wait(160)
    write(files[index], edit)
    update({ ...tool, sessionUpdate: 'tool_call_update', status: 'completed' })
  }
  if (usage) update({ sessionUpdate: 'usage_update', used: usage.used, size: usage.size })
  if (plan?.mode === 'auto') {
    meter.record(usage)
    await compact(meter, plan)
  }
  if (reply) await streamText(reply, stream)
  // A failing request, a broken transport and a real user stop take distinct
  // paths. Never acknowledge an interrupted turn as a successful answer.
  if (outcome !== 'complete') {
    if (outcome !== 'cancel') await wait(450)
    // Both errors have the same public UI. Confirm which fault was actually
    // injected, without storing prompts, approvals or filesystem contents.
    const index = scenario.turns.indexOf(matches[0])
    fs.writeFileSync(path.join(run, 'outcome-' + index), outcome, { flag: 'wx' })
    if (outcome === 'cancel') return new Promise(() => {}) // terminated by session/cancel or stdin closing
    if (outcome === 'disconnect') process.exit(1)
    throw Object.assign(new Error('ECONNRESET'), { code: -32603 })
  }
  if (usage && plan?.mode !== 'auto') meter.record(usage, plan)
  return done
}

async function handle({ method, params }) {
  if (method === 'initialize') return {
    protocolVersion: params.protocolVersion,
    agentCapabilities: {
      loadSession: true,
      ...(usesTerminalMcp && { mcpCapabilities: { http: true } }),
    },
  }
  if (method === 'session/prompt') {
    check(!busy, 'Session is busy')
    busy = true
    try { return await prompt(params) } finally { busy = false }
  }
  if (method === 'session/cancel' && params.sessionId === session?.id) process.exit(0)
  if (!busy && (method === 'session/new' || method === 'session/load')) {
    const id = method === 'session/new' ? 'session_' + randomUUID() : params.sessionId
    session = {
      id,
      cwd: params.cwd,
      mcpServers: usesTerminalMcp ? loadTerminalProbe().terminalMcpServers(params) : [],
    }
    if (commands.length) update({ sessionUpdate: 'available_commands_update',
      availableCommands: commands.map(name => ({ name, description: name })) })
    return { sessionId: session.id, configOptions }
  }
  throw new Error('Unsupported ACP request')
}

createInterface({ input: process.stdin }).on('close', () => process.exit(0)).on('line', async line => {
  const request = JSON.parse(line)
  const { id } = request
  if (!request.method) {
    if (permission && permission.id === id) {
      if (request.error) permission.reject(new Error('Approval failed'))
      else permission.resolve(request.result?.outcome)
      permission = undefined
    }
    return
  }
  try {
    const result = await handle(request)
    if (id != null) send({ id, result })
  } catch (error) {
    if (id != null) send({ id, error: { code: error.code === -32603 ? -32603 : -32602, message: error.message } })
  }
})
