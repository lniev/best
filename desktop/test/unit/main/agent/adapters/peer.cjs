// A deliberately small stdio peer. Any unexpected wire sequence exits.
const assert = require('node:assert/strict')
const { createInterface } = require('node:readline')
const { appendFileSync, writeFileSync, realpathSync } = require('node:fs')
const [engine, scenario, behavior] = process.argv.slice(2)
const codex = engine === 'codex'
const workspace = { sandbox: { type: 'workspaceWrite', networkAccess: false }, approvalPolicy: 'on-request' }
const send = (frame) => console.log(JSON.stringify(codex ? frame : { jsonrpc: '2.0', ...frame }))
const sessionId = 'fixture-thread'
const scope = { threadId: sessionId, turnId: 'turn', itemId: 'message' }
const options = [
  { kind: 'allow_always', name: 'Always', optionId: 'always' },
  { kind: 'allow_once', name: 'Once', optionId: 'once' },
]
const cuaMcp = { name: 'best-computer-use-test', url: 'http://127.0.0.1:1234/mcp', token: 'test' }
const pluginMcpName = 'best-plugins-test'
const terminalMcp = { name: 'best-services-test', url: 'http://127.0.0.1:1234/mcp', token: 'test' }
const terminalBehaviorFor = (value) => {
  const mode = value.startsWith('terminal-') ? value.slice('terminal-'.length) : ''
  return mode ? { mode, allow: mode === 'list' || mode === 'read' } : undefined
}
const pluginBehaviorFor = (value) => {
  if (!value.startsWith('global-skill') && !value.startsWith('code-guide')) return
  return { tool: value.startsWith('code-guide') ? 'code_guide' : 'global_skill', special: value.split('-')[2] }
}
let request
let session = false
const permissionSelector = (currentValue) => ({
  configOptions: [{
    id: 'permission_mode', type: 'select', name: 'Permissions', category: 'mode', currentValue,
    options: [{ name: 'Ask', value: 'default' }, { name: 'Full access', value: 'auto' }],
  }],
})
const catalog = (currentValue) => ({
  configOptions: [
    {
      type: 'select',
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      currentValue: 'ask',
      options: [{ value: 'ask', name: 'Ask' }],
    },
    {
      type: 'select',
      id: 'choice',
      name: 'Model',
      category: 'model',
      currentValue,
      options: [
        { group: 'one', name: 'Primary', options: [{ value: 'kimi-code/k2', name: 'K2' }] },
        { group: 'two', name: 'More', options: [{ value: 'kimi-code/k3', name: 'K3' }] },
      ],
    },
  ],
})

// Kimi publishes thought_level for only the active model. Make switching
// change both the valid stops and whether a separate Fast option exists.
let model = 'kimi-code/k2'
let effort = 'high'
let fast = false
function reasoningMenu() {
  const k3 = model === 'kimi-code/k3'
  const levels = k3 ? ['on', 'high'] : ['low', 'high', 'max']
  const configOptions = catalog(model).configOptions
  configOptions.push({
    type: 'select', category: 'thought_level', id: 'thinking', name: 'Thinking', currentValue: effort,
    options: levels.map(value => ({ name: 'Thinking ' + value, value })),
  })
  if (k3) configOptions.push({ type: 'boolean', id: 'fast', name: 'Fast', currentValue: fast })
  return { configOptions }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const { method, params, id, result, error } = JSON.parse(line)
  const ok = (data) => send({ id, result: data })
  if (behavior === 'guard-read' || behavior === 'guard-write') {
    const guardFs = require('node:fs')
    switch (method) {
      case 'initialize':
        return ok({ protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true } })
      case 'session/new':
        return ok({ sessionId })
      case 'session/prompt':
        for (const blocked of ['../.agents/skills/temp/SKILL.md', '../.kimi-code/skills/temp/SKILL.md']) {
          assert.throws(() => guardFs.readFileSync(blocked, 'utf8'), { code: 'EPERM' })
        }
        assert.equal(guardFs.readFileSync('../.agents/ordinary.txt', 'utf8'), 'usable')
        assert.equal(guardFs.readFileSync('visible.txt', 'utf8'), 'usable')
        if (behavior === 'guard-read') {
          assert.throws(() => writeFileSync('probe.txt', 'usable'), { code: 'EPERM' })
        } else {
          writeFileSync('probe.txt', 'usable')
        }
        return ok({ stopReason: 'end_turn' })
    }
  }
  if (behavior && method && behavior !== 'project-read-only') appendFileSync('requests', method + '\n')
  if (behavior.startsWith('steer-')) {
    const mode = behavior.slice('steer-'.length)
    if (method === 'initialize') return ok({
      protocolVersion: params.protocolVersion,
      agentCapabilities: { loadSession: true },
      _meta: { steering: { supported: mode === 'invalid' ? 'true' : true } },
    })
    if (method === 'session/new') return ok({ sessionId })
    assert.equal(params.sessionId, sessionId)
    if (method === 'session/load') return ok({})
    if (method === 'session/prompt') {
      assert.equal(request, undefined)
      assert.deepEqual(params.prompt, [{ type: 'text', text: 'Review files' }])
      request = id
      if (mode === 'invalid' || mode === 'generic') return ok({ stopReason: 'end_turn' })
      return
    }
    assert.equal(method, '_session/steering')
    assert.notEqual(request, undefined)
    assert.deepEqual(params, { sessionId, prompt: [{ type: 'text', text: '追加说明' }] })
    const end = () => send({ id: request, result: { stopReason: 'end_turn' } })
    if (mode === 'late') {
      end()
      return setTimeout(() => ok({ outcome: 'injected' }), 25)
    }
    if (mode === 'error') send({ id, error: { code: -32603, message: 'private diagnostic' } })
    else ok({ outcome: mode })
    return end()
  }
  if (codex && behavior === 'image-extensions') {
    const { TEST_THREAD: threadId, TEST_TURN: turnId, TEST_ROLLOUT: path } = process.env
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGJpbKgHAAAA///OBpueAAAABklEQVQDAAMWAYU4tV2sAAAAAElFTkSuQmCC'
    if (method === 'initialize') return ok({ userAgent: 'fixture' })
    if (method === 'initialized') return
    if (method === (scenario === 'new' ? 'thread/start' : 'thread/resume')) {
      if (scenario === 'new') assert.equal(params.experimentalRawEvents, true)
      else assert.equal(params.threadId, threadId)
      return ok({ ...workspace, thread: { id: threadId, path }, model: params.model })
    }
    assert.equal(params.threadId, threadId)
    if (method === 'thread/images/read') {
      assert.equal(params.turnId, turnId)
      assert.equal(params.itemId, 'two-slots')
      assert([0, 1].includes(params.index))
      return ok({ result: png })
    }
    assert.equal(method, 'turn/start')
    const item = {
      type: 'extension', id: 'private-live', kind: 'image_gen.generation', status: 'completed',
      result: png, revisedPrompt: 'sensitive', savedPath: '/sensitive/image.png',
    }
    const frame = { threadId, turnId, item, startedAtMs: 1798510870073, completedAtMs: 1798510920969 }
    const completed = (patch, owner = {}) => send({
      method: 'item/completed', params: { ...frame, ...owner, item: { ...item, ...patch } },
    })
    send({ method: 'item/started', params: { ...frame, item: { ...item, status: 'in_progress' } } })
    ok({ turn: { id: turnId }, threadId })
    completed({ id: 'wrong-turn' }, { turnId: 'old' })
    completed({ id: 'child-image' }, { threadId: 'child' })
    completed({ id: 'input', type: 'custom_tool_call_output', input_image: png })
    completed({ id: 'extension', kind: 'other' })
    completed({})
    send({ method: 'rawResponseItem/completed', params: frame })
    completed({ id: 'two-slots', results: [{ fileId: 'first' }, { fileId: 'second' }] })
    completed({ id: 'private-error', failure: 'sensitive error' })
    completed({ id: 'private-cancel', status: 'cancelled' })
    const row = (id, thread_id) => JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'item_completed', thread_id, turn_id: turnId, item: { ...item, id, type: 'Extension' },
        started_at_ms: 1798510870080, completed_at_ms: 1798510920200,
      },
    }) + '\n'
    appendFileSync(path, row('private-live', threadId) + row('private-late', threadId) + row('child', 'other'))
    return send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
  }
  if (behavior.startsWith('acp-instructions-')) {
    const mode = behavior.slice('acp-instructions-'.length)
    if (method === 'initialize')
      return ok({
        protocolVersion: params.protocolVersion,
        agentCapabilities: {
          loadSession: mode !== 'resume',
          promptCapabilities: { image: mode !== 'no-image' },
          mcpCapabilities: { http: !['no-http', 'image-only'].includes(mode) },
          sessionCapabilities: {
            systemPrompt: mode === 'legacy' ? null : mode === 'fallback' ? undefined : {},
            ...(mode === 'resume' && { resume: {} }),
          },
        },
      })
    if (method === 'session/prompt') {
      assert.equal(params.sessionId, sessionId)
      assert.deepEqual(params.prompt, [
        { type: 'text', text: mode === 'image-only' ? '' : 'User input with context' },
        { type: 'image', mimeType: 'image/png', data: 'AQID' },
      ])
      return ok({ stopReason: 'end_turn' })
    }
    assert.equal(method, scenario === 'new' ? 'session/new' : mode === 'resume' ? 'session/resume' : 'session/load')
    if (scenario === 'resume') assert.equal(params.sessionId, sessionId)
    const servers = params.mcpServers.map((server) => server.name)
    writeFileSync('lifecycle', JSON.stringify({ servers, systemPrompt: params.systemPrompt }))
    if (mode === 'reject') return send({ id, error: { code: -32602, message: 'Unsupported instructions' } })
    if (mode === 'probe') return ok({ sessionId, ...catalog('kimi-code/k2') })
    return ok(scenario === 'new' ? { sessionId } : {})
  }
  if (behavior.startsWith('kimi-context-')) {
    const mode = behavior.slice('kimi-context-'.length)
    const update = (update, target = sessionId) =>
      send({ method: 'session/update', params: { sessionId: target, update } })
    const chunk = (text, target) => update({
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text },
    }, target)
    const commands = (names, target) => update({
      sessionUpdate: 'available_commands_update',
      availableCommands: names.map(name => ({ name, description: 'Built-in' })),
    }, target)
    const usage = (used) => update({ sessionUpdate: 'usage_update', used, size: 10000 })
    const end = () => ok({ stopReason: 'end_turn' })
    if (method === 'initialize')
      return ok({
        protocolVersion: params.protocolVersion,
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, sessionCapabilities: { systemPrompt: {} } },
      })
    if (method === 'session/cancel') return
    assert.equal(params.sessionId, sessionId)
    if (method === 'session/load') {
      assert.deepEqual(params.mcpServers, [])
      assert.equal('systemPrompt' in params, false)
      usage(9800)
      chunk('Compaction completed.\n- Messages compacted: 99\n- Tokens before: 1\n- Tokens after: 2')
      commands(['compact', 'usage'], 'other')
      if (mode === 'late') commands([])
      else if (mode === 'unsupported') commands(['usage'])
      else if (mode !== 'delayed-catalog') commands(['compact', 'usage'])
      ok({})
      if (mode === 'delayed-catalog') setTimeout(() => commands(['compact', 'usage']), 25)
      return
    }
    assert.equal(method, 'session/prompt')
    const text = params.prompt[0].text
    assert.deepEqual(params.prompt, [{ type: 'text', text }])
    appendFileSync('commands', text + '\n')
    if (text === '/usage') {
      chunk('Context: 9922 / 10000 tokens (99%)\nSession total: 800 input, 12 output', 'other')
      chunk('Context: 600 / 10000 tokens (6%)\nSession total: 3220 input, 108 output')
      return end()
    }
    if (mode === 'late') {
      assert.equal(text, 'Review files')
      chunk('Compaction completed.')
      end()
      return setTimeout(() => usage(1700), 25)
    }
    if (mode === 'native') {
      assert.equal(text, 'Review files')
      const label = 'Compacting conversation context…'
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text', text: label } })
      chunk(label)
      chunk('Compaction completed.\n- Messages compacted: 2\n- Tokens before: 1,000\n- Tokens after: 1,200')
      chunk('继续回答')
      return end()
    }
    assert.equal(text, '/compact')
    if (mode === 'fail') {
      chunk('/compact failed: PRIVATE ERROR')
      return end()
    }
    chunk('Context compaction started — it runs in the background and the compacted context applies once it finishes.')
    end()
    if (mode === 'exit') return setTimeout(() => process.exit(0), 15)
    if (mode === 'pending') return
    chunk('Compaction failed: private', 'other')
    usage(9900)
    return setTimeout(() => {
      if (mode === 'cancel') return chunk('Compaction cancelled.')
      chunk('Compaction completed.\n- Messages compacted: 12\n- Tokens before: 9,204\n- Tokens after: 608')
    }, 30)
  }
  if (behavior === 'acp-usage') {
    const update = (value, target = sessionId) =>
      send({ method: 'session/update', params: { sessionId: target, update: value } })
    const usage = { sessionUpdate: 'usage_update', used: 80, size: 100 }
    const compact = { sessionUpdate: 'compaction_update', compactionId: 'private', status: 'completed' }
    if (method === 'initialize') {
      assert.deepEqual(params.clientCapabilities.session.compaction, {})
      return ok({ protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true } })
    }
    assert.equal(params.sessionId, sessionId)
    if (method === 'session/load') {
      update(usage)
      update(compact)
      return ok({})
    }
    assert.equal(method, 'session/prompt')
    assert.deepEqual(params.prompt, [{ type: 'text', text: 'Review files' }])
    update(usage, 'other')
    update(compact, 'other')
    update({ ...usage, size: 0 })
    update({ ...usage, used: -1 })
    update({ ...usage, used: 10000000000000000 })
    update({ ...usage, _meta: { outputTokens: 400 } })
    update({ ...compact, status: 'unknown' })
    update({ ...compact, compactionId: ' ' })
    update({
      sessionUpdate: 'compaction_summary_chunk',
      compactionId: 'private',
      content: { type: 'text', text: 'private summary' },
    })
    update({ ...compact, status: 'in_progress' })
    update(compact)
    update(compact)
    update({ ...compact, status: 'in_progress' })
    update({ ...compact, compactionId: 'second', status: 'failed', error: 'private error' })
    update({ ...compact, compactionId: 'third', status: 'cancelled' })
    update({ ...usage, used: 0 })
    return ok({ stopReason: 'end_turn' })
  }
  if (behavior.startsWith('effort-')) {
    if (method === 'initialize') return ok({
      protocolVersion: params.protocolVersion,
      agentCapabilities: { loadSession: true, sessionCapabilities: { delete: {} } },
    })
    if (method === 'session/new') return ok({ sessionId: 'probe', ...reasoningMenu() })
    if (method === 'session/delete') {
      assert.equal(params.sessionId, 'probe')
      return ok({})
    }
    assert.equal(params.sessionId, scenario === 'resume' ? sessionId : 'probe')
    if (method === 'session/load') {
      if (behavior === 'effort-reset') {
        model = 'kimi-code/k3'
        effort = 'on'
        fast = true
      }
      return ok(reasoningMenu())
    }
    if (method === 'session/set_config_option') {
      appendFileSync('settings', params.configId + '=' + params.value + '\n')
      if (params.configId === 'choice') {
        if (behavior !== 'effort-unknown') model = params.value
      } else if (params.configId === 'thinking') {
        if (behavior !== 'effort-refuse') effort = params.value
      } else {
        assert.equal(params.configId, 'fast')
        assert.equal(params.type, 'boolean')
        fast = params.value
      }
      return ok(reasoningMenu())
    }
    assert.equal(method, 'session/prompt')
    assert.equal(model, 'kimi-code/k3')
    assert.equal(effort, behavior === 'effort-reset' ? 'high' : 'on')
    assert.equal(fast, behavior !== 'effort-reset')
    return ok({ stopReason: 'end_turn' })
  }
  if (method === 'initialize') {
    if (codex && behavior === 'image-generation') assert.equal(params.capabilities.experimentalApi, true)
    return ok(
      codex
        ? { userAgent: 'fixture' }
        : {
            protocolVersion: params.protocolVersion,
            agentCapabilities:
              behavior === 'resume-only' ? { sessionCapabilities: { resume: {} } } : {
                  loadSession: true,
                  ...(pluginBehaviorFor(behavior) ||
                  (behavior.startsWith('cua-') && !behavior.includes('http-declined')) ||
                  terminalBehaviorFor(behavior)
                    ? { mcpCapabilities: { http: true } }
                    : {}),
                },
          },
    )
  }
  if (method === 'initialized') return
  if (codex && method === 'config/read') {
    assert.equal(realpathSync(params.cwd), realpathSync(process.cwd()))
    assert(behavior.startsWith('reset-'))
    return ok({ config: { model: behavior === 'reset-config' ? 'configured' : null } })
  }
  if (codex && method === 'model/list') {
    assert(behavior.startsWith('reset-'))
    return ok({ data: [{ model: 'recommended', isDefault: behavior === 'reset-list' }] })
  }
  if (method === (codex ? 'thread/start' : 'session/new')) {
    if (codex && behavior === 'image-generation') assert.equal(params.experimentalRawEvents, true)
    if (!codex && behavior === 'reset-acp')
      return ok({ sessionId: 'probe-thread', ...catalog('kimi-code/k2') })
    assert.equal(scenario, 'new')
    if (pluginBehaviorFor(behavior)) {
      if (codex) assert.equal(params.config['mcp_servers.' + pluginMcpName + '.url'], 'http://127.0.0.1:1234/mcp')
      else {
        assert.equal(params.mcpServers.length, 1)
        assert.equal(params.mcpServers[0].name, pluginMcpName)
      }
    }
    if (behavior.startsWith('cua-')) {
      if (codex) {
        assert.equal(params.config['mcp_servers.' + cuaMcp.name + '.url'], cuaMcp.url)
        assert.deepEqual(params.config['mcp_servers.' + cuaMcp.name + '.http_headers'], {
          Authorization: 'Bearer ' + cuaMcp.token,
        })
      } else if (behavior.includes('http-declined')) assert.equal(params.mcpServers.length, 0)
      else {
        const server = params.mcpServers.find((item) => item.name === cuaMcp.name)
        assert.equal(server.type, 'http')
        assert.equal(server.url, cuaMcp.url)
        assert.deepEqual(server.headers, [{ name: 'Authorization', value: 'Bearer ' + cuaMcp.token }])
      }
    }
    if (terminalBehaviorFor(behavior)) {
      if (codex) {
        assert.equal(params.config['mcp_servers.' + terminalMcp.name + '.url'], terminalMcp.url)
        assert.deepEqual(params.config['mcp_servers.' + terminalMcp.name + '.http_headers'], {
          Authorization: 'Bearer ' + terminalMcp.token,
        })
      } else {
        assert.equal(params.mcpServers.length, 1)
        assert.deepEqual(params.mcpServers[0], {
          name: terminalMcp.name, type: 'http', url: terminalMcp.url,
          headers: [{ name: 'Authorization', value: 'Bearer ' + terminalMcp.token }],
        })
      }
    }
    session = true
    if (!codex && behavior.startsWith('model-')) return ok({ sessionId, ...catalog('kimi-code/k2') })
    if (codex && behavior === 'supplement') {
      assert.equal(params.approvalPolicy, 'never')
      assert.equal(params.sandbox, 'read-only')
      assert.deepEqual(process.argv.slice(5), [
        'app-server',
        '-c',
        'sandbox_mode="read-only"',
        '-c',
        'approval_policy="never"',
      ])
      return ok({
        thread: { id: sessionId },
        sandbox: { type: 'readOnly', networkAccess: false },
        approvalPolicy: 'never',
      })
    }
    return ok(codex ? { ...workspace, thread: { id: sessionId } } : { sessionId })
  }
  if (method === (codex ? 'thread/resume' : behavior === 'resume-only' ? 'session/resume' : 'session/load')) {
    assert.equal(scenario, 'resume')
    assert.equal(codex ? params.threadId : params.sessionId, sessionId)
    if (codex) {
      assert.equal(params.excludeTurns, true)
      if (behavior === 'compact') assert.equal('model' in params, false)
      else
        assert.equal(
          params.model,
          behavior === 'reset-config'
            ? 'configured'
            : behavior === 'reset-list'
              ? 'recommended'
              : 'saved-model',
        )
    }
    const refused = {
      missing: { code: -32600, message: 'no rollout found for thread id ' + sessionId },
      busy: { code: -32600, message: 'thread ' + sessionId + ' already has an active writer' },
      account: { code: -32603, message: 'private diagnostic', data: { action: 'relogin' } },
      gone: { code: -32002, message: 'Resource not found', data: { sessionId } },
    }[behavior]
    if (refused) return send({ id, error: refused })
    session = true
    if (!codex && behavior.startsWith('kimi-')) return ok(permissionSelector('default'))
    return ok(
      codex
        ? { ...workspace, thread: { id: sessionId }, model: behavior === 'wrong-model' ? 'old-model' : params.model }
        : behavior === 'reset-acp'
          ? catalog('kimi-code/k3')
          : behavior.startsWith('model-')
            ? catalog('kimi-code/k2')
            : {},
    )
  }
  assert(session)
  if (method === 'session/set_config_option') {
    assert.equal(params.sessionId, sessionId)
    if (behavior.startsWith('kimi-')) {
      assert.equal(params.configId, 'permission_mode')
      assert.equal(params.value, 'default')
      return ok(permissionSelector(behavior === 'kimi-rejected' ? 'auto' : 'default'))
    }
    assert.equal(params.configId, 'choice')
    assert.equal(params.value, behavior === 'reset-acp' ? 'kimi-code/k2' : 'kimi-code/k3')
    return ok(catalog(behavior === 'model-reject' ? 'kimi-code/k2' : params.value))
  }
  if (method === 'session/prompt' && ['kimi-bash', 'kimi-bash-result', 'project-read-only', 'persistent-only'].includes(behavior)) {
    request = id
    if (behavior === 'project-read-only') {
      assert.throws(() => writeFileSync('must-not-exist', 'denied'), { code: 'EPERM' })
    }
    return send({
      id: 'approval', method: 'session/request_permission',
      params: {
        sessionId,
        options: behavior === 'persistent-only' ? options.slice(0, 1) : options,
        toolCall: {
          toolCallId: '3:tool_123', title: 'Bash',
          content: [{ type: 'content', content: { type: 'text', text: 'ls public/*.png' } }],
        },
      },
    })
  }
  if (method === 'session/prompt' && (behavior === 'model-ok' || behavior === 'reset-acp')) {
    assert.equal(params.sessionId, sessionId)
    return ok({ stopReason: 'end_turn' })
  }
  if (method === 'session/prompt' && behavior === 'cua-activity') {
    const secret = 'encoded-secret-value'
    const notify = (fields, sessionUpdate = 'tool_call_update') => {
      const update = { sessionUpdate, toolCallId: 'cua', ...fields }
      send({ method: 'session/update', params: { sessionId, update } })
    }
    const title = 'mcp__best-computer-use-test__cua_run_code'
    notify({ kind: 'other', title, status: 'pending' }, 'tool_call')
    notify({
      title: 'mcp__best-computer-use-test__cua_run_code',
      rawInput: { code: 'cua code - test string', title: '原始标题参数', data: secret },
      rawOutput: 'private output',
      content: [{ type: 'content', content: { type: 'text', text: secret } }],
      status: 'completed',
    })
    return ok({ stopReason: 'end_turn' })
  }
  if (method === 'session/prompt' && ['tools', 'edits', 'file-activity', 'commands'].includes(behavior)) {
    const notify = (toolCallId, fields, sessionUpdate = 'tool_call_update') => {
      const update = { sessionUpdate, toolCallId, ...fields }
      send({ method: 'session/update', params: { sessionId, update } })
    }
    if (behavior === 'commands') {
      notify('first', { kind: 'execute', title: 'Shell', status: 'pending' }, 'tool_call')
      notify('second', { name: 'run_shell_command', title: 'Run', kind: 'other',
        rawInput: { command: 'bash', args: ['-lc', 'echo ok > a.ts'], cwd: '/project' } }, 'tool_call')
      notify('first', { rawInput: { arguments: { cmd: 'tool --write', workdir: 'src' } },
        locations: [{ path: 'b.ts' }], status: 'in_progress' })
      notify('second', { status: 'failed' })
      notify('first', { status: 'completed', rawOutput: { command: 'touch ignored-output' } })
      notify('first', { status: 'completed', locations: [{ path: 'ignored-repeat' }] })
      notify('third', { kind: 'execute', title: 'Shell', status: 'completed',
        rawInput: { args: ['node', '-e', "fs.writeFileSync('c.ts', 'ok')"] } }, 'tool_call')
      for (const kind of ['think', 'read', 'other'])
        notify(kind, { title: 'touch ignored-title', kind, status: 'completed',
          rawInput: { command: 'touch ignored-input' } }, 'tool_call')
      return ok({ stopReason: 'end_turn' })
    }
    if (behavior === 'file-activity') {
      const tool = (id, title, fields, kind = 'read') => {
        notify(id, { kind, title, status: 'pending' }, 'tool_call')
        notify(id, { kind, status: 'in_progress', ...fields })
        notify(id, { status: 'completed' })
      }
      for (const [index, path] of ['src', './src', 'other'].entries()) {
        tool('grep' + index, 'Grep', {
          title: "Searching for 'definitions' in " + path,
          rawInput: { pattern: 'definitions', path },
        })
        tool('read' + index, 'Read', {
          title: 'Reading ' + path + '/catalog.ts',
          rawInput: { path: path + '/catalog.ts', line_offset: index + 1, n_lines: 1 },
          locations: [{ path: require('node:path').resolve(path, 'catalog.ts') }],
        })
        tool('edit' + index, 'Edit', {
          title: 'Editing ' + path + '/catalog.ts',
          rawInput: { path: path + '/catalog.ts', oldText: 'private' },
        }, 'edit')
      }
      tool('late', 'Read', { title: "Searching for 'other' in src", rawInput: { pattern: 'other', path: 'src' } })
      tool('multi', 'Read', { locations: [{ path: 'src/catalog.ts' }, { path: 'other/catalog.ts' }] })
      return ok({ stopReason: 'end_turn' })
    }
    if (behavior === 'edits') {
      const start = { kind: 'edit', title: 'edit', status: 'in_progress' }
      notify('first', start, 'tool_call')
      notify('first', { locations: [{ path: 'a' }] })
      notify('first', { content: [{ type: 'diff', path: 'a', oldText: 'old', newText: 'new' }] })
      notify('first', { status: 'completed' })
      notify('first', { status: 'failed' })
      notify('second', { ...start, kind: 'delete', rawInput: { path: 'b' } }, 'tool_call')
      notify('second', { status: 'failed' })
      notify('third', { ...start, kind: 'read', locations: [{ path: 'ignored' }] }, 'tool_call')
      notify('fourth', start, 'tool_call')
      notify('fourth', { status: 'completed', content: [{ type: 'diff', path: 'c', newText: '' }] })
      notify('fifth', { ...start }, 'tool_call')
      notify('fifth', { status: 'completed', content: [{ type: 'diff', path: 'd', oldText: null, newText: 'created' }] })
      return ok({ stopReason: 'end_turn' })
    }
    notify('private', { kind: 'think', title: 'private thoughts' }, 'tool_call')
    notify('private', { status: 'completed' })
    notify('unknown', { status: 'failed' })
    for (const id of ['secret-1', 'secret-2'])
      notify(id, { kind: 'read', title: 'Read', status: 'pending', rawInput: 'private input' }, 'tool_call')
    notify('secret-2', { status: 'in_progress', title: 'Read notes.md' })
    notify('secret-2', { status: 'in_progress' })
    notify('secret-1', { status: 'failed', rawOutput: 'private output' })
    notify('secret-1', { status: 'in_progress' })
    notify('secret-2', { status: 'completed' })
    return ok({ stopReason: 'end_turn' })
  }
  if (codex && behavior === 'image-generation') {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGJpbKgHAAAA///OBpueAAAABklEQVQDAAMWAYU4tV2sAAAAAElFTkSuQmCC'
    if (method === 'thread/images/read') {
      assert.deepEqual(params, { threadId: sessionId, turnId: scope.turnId, itemId: 'stored', index: 0 })
      return ok({ result: png })
    }
    assert.equal(method, 'turn/start')
    const raw = { type: 'image_generation_call', id: 'inline', status: 'completed', result: png }
    const item = { ...raw, type: 'imageGeneration', revisedPrompt: 'private', inputImages: [{ path: 'input.png' }] }
    send({ method: 'rawResponseItem/completed', params: { ...scope, item: { ...raw, type: 'message', role: 'user' } } })
    send({ method: 'rawResponseItem/completed', params: { ...scope, item: { ...raw, id: 'stale' }, turnId: 'old' } })
    ok({ turn: { id: scope.turnId } })
    send({ method: 'rawResponseItem/completed', params: { ...scope, item: raw } })
    const completed = (fields) => send({ method: 'item/completed', params: { ...scope, item: { ...item, ...fields } } })
    completed({})
    completed({ id: 'failed', status: 'failed' })
    completed({ id: 'denied', failure: { type: 'usageLimitExceeded' } })
    completed({ id: 'url', result: 'https://example.com/remote.png' })
    completed({ id: 'data-url', result: 'data:image/png;base64,' + png })
    completed({ id: 'stored', fileId: 'private-id', result: '' })
    return send({ method: 'turn/completed', params: { threadId: sessionId, turn: { id: scope.turnId, status: 'completed' } } })
  }
  if (method === (codex ? 'turn/start' : 'session/prompt') && behavior === 'images') {
    if (codex) ok({ turn: { id: scope.turnId } })
    else request = id
    const image = { type: 'image', data: 'AQID', mimeType: 'image/png' }
    if (codex) {
      const item = (fields) => send({ method: 'item/completed', params: { ...scope, item: fields } })
      send({
        method: 'turn/started',
        params: { threadId: sessionId, turn: { id: scope.turnId, status: 'inProgress' } },
      })
      send({
        method: 'item/started',
        params: { ...scope, item: { type: 'userMessage', content: [{ type: 'image', url: 'data:image/png;base64,AQID' }] } },
      })
      item({ type: 'imageView', id: 'view', status: 'completed', path: '/tmp/tool.png' })
      item({ type: 'imageView', id: 'view-failed', status: 'failed', path: '/tmp/failed.png' })
      item({
        type: 'mcpToolCall',
        id: 'mcp',
        status: 'completed',
        result: { content: [image, { type: 'text', text: 'private' }] },
      })
      item({ type: 'mcpToolCall', id: 'mcp-failed', status: 'failed', result: { content: [image] } })
      return send({
        method: 'turn/completed',
        params: { threadId: sessionId, turn: { id: scope.turnId, status: 'completed' } },
      })
    }
    const notify = (toolCallId, fields, sessionUpdate = 'tool_call_update') => {
      const update = { sessionUpdate, toolCallId, ...fields }
      send({ method: 'session/update', params: { sessionId, update } })
    }
    notify('img', { kind: 'read', title: 'Read', status: 'pending' }, 'tool_call')
    notify('img', {
      status: 'completed',
      content: [
        { type: 'content', content: { type: 'text', text: 'private' } },
        { type: 'content', content: image },
        { type: 'content', content: { type: 'image', data: 'not-base64', mimeType: 'image/png' } },
      ],
    })
    notify('failed', { kind: 'read', title: 'Read', status: 'in_progress' }, 'tool_call')
    notify('failed', { status: 'failed', content: [{ type: 'content', content: image }] })
    return ok({ stopReason: 'end_turn' })
  }
  if (codex && method === 'thread/compact/start') {
    assert.equal(behavior, 'compact')
    assert.equal(params.threadId, sessionId)
    ok({})
    send({
      method: 'turn/started',
      params: { threadId: sessionId, turn: { id: scope.turnId, status: 'inProgress' } },
    })
    send({
      method: 'turn/completed',
      params: { threadId: sessionId, turn: { id: 'stale', status: 'failed' } },
    })
    for (const method of ['item/started', 'item/completed']) {
      send({ method, params: { ...scope, item: { type: 'contextCompaction', id: 'compact' } } })
    }
    send({ method: 'thread/compacted', params: scope })
    return send({
      method: 'turn/completed',
      params: { threadId: sessionId, turn: { id: scope.turnId, status: 'completed' } },
    })
  }
  if (codex && method === 'turn/steer') {
    assert.equal(behavior, 'supplement')
    assert.equal(params.threadId, sessionId)
    assert.equal(params.expectedTurnId, scope.turnId)
    assert.deepEqual(params.input, [{ type: 'text', text: 'Additional context' }])
    ok({ turnId: scope.turnId })
    return send({
      method: 'turn/completed',
      params: { threadId: sessionId, turn: { id: scope.turnId, status: 'completed' } },
    })
  }
  if (codex && method === 'turn/start' && behavior === 'cua-activity') {
    const secret = 'encoded-secret-value'
    const item = {
      type: 'mcpToolCall',
      id: 'cua',
      tool: 'cua_run_code',
      server: 'best-computer-use-test',
      arguments: { code: 'cua code - test string', title: '原始标题参数', data: secret },
      result: { content: secret },
      status: 'completed',
    }
    ok({ turn: { id: scope.turnId } })
    send({ method: 'item/started', params: { ...scope, item: { ...item, status: 'inProgress' } } })
    send({ method: 'item/completed', params: { ...scope, item } })
    return send({
      method: 'turn/completed',
      params: { threadId: sessionId, turn: { id: scope.turnId, status: 'completed' } },
    })
  }
  if (codex && method === 'turn/start' && behavior === 'cua-approval-unbound') {
    ok({ turn: { id: scope.turnId } })
    return send({
      id: 'approval',
      method: 'mcpServer/elicitation/request',
      params: { ...scope, _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'cua_run_code' } },
    })
  }
  if (codex && method === 'turn/start' && behavior.startsWith('cua-approval')) {
    ok({ turn: { id: scope.turnId } })
    const serverName = behavior === 'cua-approval-other' ? 'other' : cuaMcp.name
    const tool = behavior === 'cua-approval-unknown' ? 'unknown' : 'cua_run_code'
    return send({
      id: 'approval',
      method: 'mcpServer/elicitation/request',
      params: {
        ...scope,
        serverName,
        _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: tool },
        mode: 'form',
        requestedSchema: { type: 'object', properties: {} },
      },
    })
  }
  if (method === (codex ? 'turn/start' : 'session/prompt')) {
    assert.equal(request, undefined)
    assert.equal(codex ? params.threadId : params.sessionId, sessionId)
    if (codex && (behavior === 'switch' || behavior.startsWith('reset-'))) {
      assert.equal(
        params.model,
        behavior === 'reset-config'
          ? 'configured'
          : behavior === 'reset-list'
            ? 'recommended'
            : 'saved-model',
      )
      ok({ turn: { id: scope.turnId } })
      return send({
        method: 'turn/completed',
        params: { threadId: sessionId, turn: { id: scope.turnId, status: 'completed' } },
      })
    }
    if (codex && behavior === 'supplement') {
      assert.equal(params.effort, 'high')
      assert.equal(params.summary, 'auto')
      assert.deepEqual(params.sandboxPolicy, { type: 'readOnly', networkAccess: false })
      assert.equal(params.approvalPolicy, 'never')
      assert.deepEqual(params.input, [
        { type: 'text', text: 'Review files with context' },
        { type: 'image', url: 'data:image/png;base64,AQID' },
      ])
      send({
        method: 'item/started',
        params: { ...scope, item: { type: 'userMessage', content: params.input } },
      })
      ok({ turn: { id: scope.turnId } })
      const notify = (method, fields) => send({ method, params: { ...scope, ...fields } })
      notify('item/reasoning/textDelta', { delta: 'private' })
      notify('item/reasoning/summaryTextDelta', { delta: 'public' })
      notify('item/completed', {
        item: { type: 'reasoning', id: scope.itemId, summary: ['public'], content: ['private'] },
      })
      notify('item/started', { item: { type: 'commandExecution', id: 'cmd', command: 'ls' } })
      notify('item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'src' })
      notify('item/completed', {
        item: { type: 'commandExecution', id: 'cmd', command: 'ls', aggregatedOutput: 'src', exitCode: 0 },
      })
      notify('thread/tokenUsage/updated', {
        tokenUsage: {
          last: { totalTokens: 17 },
          total: {
            inputTokens: 28,
            outputTokens: 12,
            totalTokens: 40,
            cachedInputTokens: 4,
            reasoningOutputTokens: 2,
          },
          modelContextWindow: 100,
        },
      })
      return
    }
    assert.equal(
      (codex ? params.input : params.prompt)[0].text,
      behavior === 'context' ? 'Expanded prompt' : 'Review files',
    )
    request = id
    if (codex && scenario === 'resume') {
      const old = { ...scope, turnId: 'previous' }
      send({ method: 'thread/tokenUsage/updated', params: old })
      send({ method: 'item/agentMessage/delta', params: { ...old, delta: 'stale' } })
      send({
        method: 'turn/completed',
        params: { threadId: sessionId, turn: { id: old.turnId, status: 'completed' } },
      })
    }
    if (codex && scenario !== 'resume') ok({ turn: { id: scope.turnId } })
    if (behavior.startsWith('cua-approval')) {
      const serverName = behavior === 'cua-approval-other' ? 'other' : cuaMcp.name
      const tool = behavior === 'cua-approval-unknown' ? 'unknown' : 'cua_run_code'
      const toolCall = { toolCallId: 'tool', title: 'mcp__' + serverName + '__' + tool }
      if (behavior.includes('unbound')) {
        toolCall.title = tool
        toolCall.name = tool
      }
      return send({
        id: 'approval',
        method: 'session/request_permission',
        params: { sessionId, options, toolCall },
      })
    }
    const terminalMode = terminalBehaviorFor(behavior)?.mode
    if (terminalMode) {
      const prefix = 'mcp__' + terminalMcp.name + '__'
      if (codex) {
        const serverName = terminalMode === 'spoof' ? 'other' : terminalMcp.name
        const tool = terminalMode === 'read' ? prefix + 'read_thread_terminal'
          : terminalMode === 'forged' ? 'mcp__other__list_terminals' : 'list_terminals'
        return send({
          id: 'approval',
          method: 'mcpServer/elicitation/request',
          params: {
            ...scope,
            serverName,
            mode: 'form',
            _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: tool },
            ...(terminalMode === 'conflict' ? { toolName: 'read_thread_terminal' } : {}),
            requestedSchema: { type: 'object', properties: {} },
          },
        })
      }
      const title = terminalMode === 'forged' ? 'mcp__other__list_terminals'
        : terminalMode === 'read' ? prefix + 'read_thread_terminal' : prefix + 'list_terminals'
      return send({
        id: 'approval',
        method: 'session/request_permission',
        params: {
          sessionId,
          options,
          toolCall: {
            toolCallId: 'tool',
            title,
            ...(terminalMode === 'spoof'
              ? { _meta: { mcp: { serverName: 'other', toolName: 'list_terminals' } } }
              : {}),
            ...(terminalMode === 'conflict'
              ? { _meta: { mcp: { serverName: terminalMcp.name, toolName: 'read_thread_terminal' } } }
              : {}),
          },
        },
      })
    }
    const pluginBehavior = pluginBehaviorFor(behavior)
    if (pluginBehavior) {
      const serverName = pluginBehavior.special === 'spoof' ? 'other' : pluginMcpName
      // 名称冲突：同一请求同时声明 global_skill 与 code_guide，不能自动允许。
      if (codex && pluginBehavior.special === 'conflict')
        return send({
          id: 'approval',
          method: 'mcpServer/elicitation/request',
          params: {
            ...scope,
            serverName,
            _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'global_skill' },
            toolName: 'code_guide',
            mode: 'form',
            requestedSchema: { type: 'object', properties: {} },
          },
        })
      if (!codex && pluginBehavior.special === 'conflict')
        return send({
          id: 'approval',
          method: 'session/request_permission',
          params: {
            sessionId,
            options,
            toolCall: {
              toolCallId: 'tool',
              title: 'mcp__' + serverName + '__code_guide',
              _meta: { mcp: { serverName, toolName: 'global_skill' } },
            },
          },
        })
      if (codex)
        return send({
          id: 'approval',
          method: 'mcpServer/elicitation/request',
          params: {
            ...scope,
            serverName,
            _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: pluginBehavior.tool },
            mode: 'form',
            requestedSchema: { type: 'object', properties: {} },
          },
        })
      return send({
        id: 'approval',
        method: 'session/request_permission',
        params: {
          sessionId,
          options,
          toolCall: {
            toolCallId: 'tool',
            title: 'mcp__' + serverName + '__' + pluginBehavior.tool,
            ...(behavior === 'code-guide-disabled' ? { kind: 'other' } : {}),
          },
        },
      })
    }
    if (codex && scenario === 'resume') {
      // A current request in the same stream must survive until turn/start answers.
      send({
        id: 'approval',
        method: 'item/commandExecution/requestApproval',
        params: { ...scope, command: 'test-script' },
      })
      return ok({ turn: { id: scope.turnId } })
    }
    if (!codex && behavior === 'deny') {
      const update = { sessionUpdate: 'tool_call', toolCallId: 'tool', kind: 'execute', title: 'ls' }
      send({ method: 'session/update', params: { sessionId, update } })
    }
    return send(
      codex
        ? {
            id: 'approval',
            method: 'item/commandExecution/requestApproval',
            params: { ...scope, command: 'test-script' },
          }
        : {
            id: 'approval',
            method: 'session/request_permission',
            params: { sessionId, toolCall: { toolCallId: 'tool', title: 'test-script' }, options },
          },
    )
  }
  if (method === (codex ? 'turn/interrupt' : 'session/cancel')) {
    assert.equal(codex ? params.threadId : params.sessionId, sessionId)
    if (codex) assert.equal(params.turnId, scope.turnId)
    writeFileSync('stopped', method)
    return
  }
  if (method === '$/cancel_request' || method === '$/cancelRequest') return
  assert.equal(id, 'approval')
  const terminalMode = terminalBehaviorFor(behavior)
  if (terminalMode) {
    if (codex) {
      if (terminalMode.allow) assert.deepEqual(result, { action: 'accept', content: null, _meta: null })
      else {
        assert.equal(result, undefined)
        assert.equal(error?.code, -32601)
      }
      return send({
        method: 'turn/completed',
        params: { threadId: sessionId, turn: { id: scope.turnId, status: 'completed' } },
      })
    }
    assert.deepEqual(
      result,
      terminalMode.allow
        ? { outcome: { outcome: 'selected', optionId: 'once' } }
        : { outcome: { outcome: 'cancelled' } },
    )
    return send({ id: request, result: { stopReason: 'end_turn' } })
  }
  const pluginBehavior = pluginBehaviorFor(behavior)
  if (pluginBehavior) {
    const expected = !pluginBehavior.special
    if (codex) {
      // 名称冲突的请求被拒绝时直接返回 -32601，而不是可接受/拒绝的审批结果。
      if (pluginBehavior.special === 'conflict') {
        assert.equal(error?.code, -32601)
        assert.equal(result, undefined)
      } else assert.equal(result?.action === 'accept', expected)
      return send({
        method: 'turn/completed',
        params: { threadId: sessionId, turn: { id: scope.turnId, status: 'completed' } },
      })
    }
    assert.equal(result.outcome.optionId === 'once', expected)
    return send({ id: request, result: { stopReason: 'end_turn' } })
  }
  if (!codex && ['project-read-only', 'persistent-only'].includes(behavior)) {
    assert.deepEqual(result, { outcome: { outcome: 'cancelled' } })
    return send({ id: request, result: { stopReason: 'end_turn' } })
  }
  if (behavior === 'kimi-bash' || behavior === 'kimi-bash-result') {
    assert.deepEqual(result, { outcome: { outcome: 'selected', optionId: 'once' } })
    if (behavior === 'kimi-bash-result') {
      const update = { sessionUpdate: 'tool_call_update', toolCallId: '3:tool_123', status: 'completed' }
      send({ method: 'session/update', params: { sessionId, update } })
    }
    return send({ id: request, result: { stopReason: 'end_turn' } })
  }
  if (!codex && behavior === 'deny') {
    assert.deepEqual(result, { outcome: { outcome: 'cancelled' } })
    const update = { sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'failed' }
    send({ method: 'session/update', params: { sessionId, update } })
    return send({ id: request, result: { stopReason: 'end_turn' } })
  }
  if (behavior.startsWith('cua-approval')) {
    const approve = behavior === 'cua-approval'
    if (codex) {
      if (approve) assert.deepEqual(result, { action: 'accept', content: null, _meta: null })
      else assert.equal(error?.code, -32601)
      return send({
        method: 'turn/completed',
        params: { threadId: sessionId, turn: { id: scope.turnId, status: 'completed' } },
      })
    }
    if (!approve) assert.deepEqual(result, { outcome: { outcome: 'cancelled' } })
    else assert.deepEqual(result, { outcome: { outcome: 'selected', optionId: 'once' } })
    return send({ id: request, result: { stopReason: 'end_turn' } })
  }
  assert.deepEqual(
    result,
    codex ? { decision: 'accept' } : { outcome: { outcome: 'selected', optionId: 'once' } },
  )
  if (codex) {
    send({ method: 'item/agentMessage/delta', params: { ...scope, delta: 'reviewed' } })
    if (scenario === 'resume') return
    send({
      method: 'item/completed',
      params: {
        ...scope,
        item: {
          type: 'agentMessage',
          id: scope.itemId,
          text: 'reviewed',
        },
      },
    })
    send({
      method: 'turn/completed',
      params: {
        threadId: sessionId,
        turn: { id: scope.turnId, status: 'completed' },
      },
    })
  } else {
    send({
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'reviewed' },
        },
      },
    })
    if (scenario === 'new' || behavior === 'resume-only')
      send({ id: request, result: { stopReason: 'end_turn' } })
  }
})
