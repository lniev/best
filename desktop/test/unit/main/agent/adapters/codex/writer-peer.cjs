// An isolated Codex stdio peer. The slow process deliberately holds its
// writer past stdin EOF so another resume must wait for actual process exit.
const { appendFileSync, existsSync } = require('node:fs')
const { createInterface } = require('node:readline')
const [mode, threadId] = process.argv.slice(2)
const log = event => appendFileSync('trace', mode + ':' + event + '\n')
const send = value => console.log(JSON.stringify(value))
process.on('exit', () => log('exit'))
if (mode === 'slow') {
  process.on('SIGTERM', () => {})
  process.stdin.once('end', () => {
    log('closing')
    const timer = setInterval(() => {
      if (existsSync('release')) clearInterval(timer)
    }, 5)
  })
}
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  log(method)
  if (method === 'initialized' || method === 'thread/sample') return
  if (method === 'thread/resume' || method === 'thread/start') {
    if (method === 'thread/resume' && params.threadId !== threadId) process.exit(1)
    const message = {
      busy: 'thread ' + threadId + ' already has an active writer',
      closing: 'thread ' + threadId + ' is closing',
      foreign: 'thread other already has an active writer',
    }[mode]
    if (message) return send({ id, error: { code: -32600, message } })
    return send({ id, result: {
      thread: { id: threadId }, approvalPolicy: 'on-request',
      sandbox: { type: 'workspaceWrite', networkAccess: false },
    } })
  }
  if (method === 'turn/start') {
    send({ id, result: { turn: { id: 'turn' } } })
    if (mode === 'active') return
    if (mode === 'crash') process.exit(1)
    return send({
      method: 'turn/completed', params: { threadId, turn: { id: 'turn', status: 'completed' } },
    })
  }
  if (method === 'turn/interrupt') return
  if (method === 'initialize' || method === 'thread/sample/cancel') return send({ id, result: {} })
  process.exit(1)
})
