// Kimi reports cumulative figures through /usage. Everon verifies cache hits
// and decode time against each native session's append-only wire.jsonl.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const { basename, dirname, join } = require('node:path')

function createMeter(root, sessionId) {
  assert.equal(dirname(root), __dirname, 'Expected an isolated project')
  assert.ok(fs.lstatSync(root).isDirectory() && fs.realpathSync(root) === root)
  assert.match(sessionId, /^session_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i)
  const name = basename(root).toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'workspace'
  const digest = createHash('sha256').update(root).digest('hex').slice(0, 12)
  const parts = ['.kimi-code', 'sessions', `wd_${name}_${digest}`, sessionId, 'agents', 'main']

  // Only use the test runner's private home, never the machine's HOME.
  function withWire(run) {
    let dir = join(__dirname, 'home')
    assert.ok(fs.lstatSync(dir).isDirectory())
    for (const part of parts) {
      dir = join(dir, part)
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })) fs.mkdirSync(dir, { mode: 0o700 })
      assert.ok(fs.lstatSync(dir).isDirectory(), 'Unexpected Kimi session directory')
    }
    const file = join(dir, 'wire.jsonl')
    const { O_CREAT, O_RDWR, O_APPEND, O_NOFOLLOW, O_NONBLOCK } = fs.constants
    // Darwin O_NOFOLLOW_ANY also checks the parent directories.
    const noLinks = process.platform === 'darwin' ? 0x20000000 : O_NOFOLLOW
    const fd = fs.openSync(file, O_CREAT | O_RDWR | O_APPEND | O_NONBLOCK | noLinks, 0o600)
    try {
      const stat = fs.fstatSync(fd)
      assert.ok(stat.isFile() && stat.nlink === 1 && fs.realpathSync(file) === file)
      return run(fd)
    } finally {
      fs.closeSync(fd)
    }
  }

  function append(rows) {
    withWire(fd => fs.appendFileSync(fd, rows.map(row => JSON.stringify(row) + '\n').join('')))
  }

  function record({ input, output, cached = 0, used, size, decodeMs }, manual) {
    assert.ok([input, output, cached, used, size].every(n => Number.isSafeInteger(n) && n >= 0))
    assert.ok(cached <= input && size > 0 && Number.isSafeInteger(input + output))
    assert.ok(decodeMs === undefined || (Number.isFinite(decodeMs) && decodeMs > 0))
    append([
      {
        type: 'usage.record', agentId: 'main', usageScope: 'turn',
        usage: { inputOther: input - cached, inputCacheRead: cached, inputCacheCreation: 0, output },
      },
      {
        type: 'context.append_loop_event', agentId: 'main',
        event: { type: 'step.end', usage: { output }, llmServerDecodeMs: decodeMs },
      },
      { type: 'turn.ended', agentId: 'main', time: Date.now(), reason: 'completed', used, size, manual },
    ])
  }

  function setUsed(used) {
    assert.ok(Number.isSafeInteger(used) && used >= 0)
    append([{ type: 'fixture.window', used }])
  }

  // A subsequent prompt or a consumed plan supersedes the previous request,
  // including after the adapter reopens this session in a new process.
  function takeManual() {
    const { manual, used } = read()
    if (manual) setUsed(used)
    return manual
  }

  // Rebuild from this short fixture on every read so reopening a transport
  // preserves totals and /usage itself can never add a second charge.
  function read() {
    const totals = { input: 0, output: 0, cached: 0, used: 0, size: 100000 }
    const contents = withWire(fd => fs.readFileSync(fd, 'utf8'))
    for (const line of contents.split('\n')) {
      if (!line) continue
      const row = JSON.parse(line)
      if (row.type === 'usage.record') {
        const { inputOther, inputCacheRead, output } = row.usage
        totals.input += inputOther + inputCacheRead
        totals.cached += inputCacheRead
        totals.output += output
      }
      if (row.type === 'turn.ended') totals.size = row.size
      if (row.type === 'turn.ended' || row.type === 'fixture.window') {
        totals.used = row.used
        if (row.manual) totals.manual = row.manual
        else delete totals.manual
      }
    }
    return totals
  }

  return { record, read, setUsed, takeManual }
}

module.exports = { createMeter }
