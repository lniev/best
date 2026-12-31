import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { localSnapshotSchema } from '@best/contracts'
import type { HostTurn } from '../../../../src/main/agent/registry'
import { localToolsAvailable } from '../../../../src/main/projects/access'
import { openPersistence } from '../../../../src/main/storage/persistence'
import { AgentManager } from '../../../../src/main/tasks/manager'

vi.mock('electron', () => ({
  nativeImage: {
    createFromBuffer(bytes: Buffer) {
      return {
        isEmpty: () => false,
        getSize: () => ({ width: 1, height: 1 }),
        resize: () => ({ toPNG: () => bytes, toDataURL: () => 'data:image/png;base64,' + bytes.toString('base64') }),
      }
    },
  },
}))

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
const image = { data: png, mimeType: 'image/png' }
const dirs: string[] = []
const sessions = new Set<AgentManager>()
afterEach(async () => {
  for (const session of sessions) await session.stop()
  sessions.clear()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const profile = mkdtempSync(join(realpathSync(tmpdir()), 'best-recover-'))
  dirs.push(profile)
  const root = join(profile, 'project')
  const home = join(profile, 'codex')
  const dir = join(home, 'sessions/2026/12/29')
  mkdirSync(dir, { recursive: true })
  mkdirSync(join(root, 'desktop/out/visualizations'), { recursive: true })
  const stamp = new Date(2026, 11, 29, 12).valueOf().toString(16).padStart(12, '0')
  const thread = stamp.slice(0, 8) + '-' + stamp.slice(8) + '-7000-8000-000000000001'
  const log = join(dir, 'rollout-2026-12-29T12-00-00-' + thread + '.jsonl')
  const turnId = randomUUID()
  const path = join(root, 'desktop/out/visualizations/best-menu-bar.html')
  const html = '<div>hello</div>\n'
  const answer = '结果如下\n\uE200visualize\uE202' + JSON.stringify({ path }) + '\uE201'
  const prompt = '画一个设计图'
  const taskId = randomUUID()
  const run = vi.fn(async (turn: HostTurn) => {
    turn.bind(thread)
    turn.emit('answer', answer)
  })
  function open() {
    const store = openPersistence(profile, 'https://test.invalid', 12)
    const manager = new AgentManager({
      persistence: { store, state: store.load() },
      userId: 12, valid: () => true, choose: async () => root, confirm: async () => true, notify() {},
      engines: [{
        executable: '/fixture/codex', codexHome: home,
        info: { id: 'codex', available: true, resume: true, name: 'Codex', models: [{ id: 'default', name: 'Default' }] },
        run,
      }],
    })
    sessions.add(manager)
    return {
      manager,
      async snapshot() { await tick(); return localSnapshotSchema.parse(await manager.request({ op: 'snapshot' })) },
      async close() { await manager.stop(); sessions.delete(manager) },
      async start() {
        const projectId = (await manager.request({ op: 'pick' })).projects[0].id
        await manager.request({ op: 'start', agentId: 'codex', modelId: 'default', taskId, projectId, prompt })
        await tick()
        return projectId
      },
    }
  }
  const event = (type: string, data: object = {}) =>
    ({ type: 'event_msg', payload: { type, thread_id: thread, turn_id: turnId, ...data } })
  const result = { type: 'Extension', kind: 'image_gen.generation', status: 'completed', id: 'img', result: png }
  function write(steer?: string) {
    const file = { type: 'FileChange', id: 'edit', status: 'completed', changes: { [path]: { type: 'add', content: html } } }
    writeFileSync(path, html)
    writeFileSync(log, [
      { type: 'session_meta', payload: { id: thread, cwd: root } },
      event('task_started'),
      event('item_completed', { item: { type: 'UserMessage', content: [{ type: 'text', text: prompt }] } }),
      event('item_completed', { item: result, started_at_ms: 1000, completed_at_ms: 52000 }),
      event('item_completed', { item: result }),
      ...(steer ? [event('item_completed', { item: { type: 'UserMessage', content: [{ type: 'text', text: steer }] } })] : []),
      event('item_completed', { item: file }),
      event('task_complete', { last_agent_message: answer }),
    ].map(row => JSON.stringify(row)).join('\n') + '\n')
  }
  return { open, write, run, root, thread, turnId, log, answer, taskId, html }
}

it.runIf(localToolsAvailable)('reopens and repairs a legacy task once without making history writable or replaying prompts', async () => {
  const f = fixture()
  f.write()
  const one = f.open()
  const projectId = await one.start()
  await one.close()
  const two = f.open()
  const before = (await two.snapshot()).tasks[0]
  expect(before.changes).toEqual([])
  await Promise.all([two.manager.recoverArtifacts(f.taskId), two.manager.recoverArtifacts(f.taskId)])
  const restored = (await two.snapshot()).tasks[0]
  expect(restored.changes).toMatchObject([{ path: 'desktop/out/visualizations/best-menu-bar.html', canUndo: false }])
  expect(restored.changes[0].diff).toContain('+<div>hello</div>')
  expect(restored.events.find(e => e.activity?.action === 'image-generation')?.activity)
    .toMatchObject({ startedAt: 1000, finishedAt: 52000 })
  const ids = restored.events.flatMap(e => e.executionImageIds ?? [])
  expect(ids).toHaveLength(1)
  expect(restored.partMessages?.at(-1)?.parts.map(p => p.type)).toEqual(
    ['markdown', 'visualization', 'tool', 'image', 'file_changes'],
  )
  expect(JSON.stringify(restored)).not.toContain(png)
  expect(JSON.stringify(restored)).not.toContain(f.turnId)
  await expect(two.manager.request({ op: 'undoTurn', taskId: f.taskId })).rejects.toThrow()
  await two.close()
  const three = f.open()
  await three.manager.recoverArtifacts(f.taskId)
  expect((await three.snapshot()).tasks[0].events.flatMap(e => e.executionImageIds ?? [])).toEqual(ids)
  expect(await three.manager.visualization(f.taskId, 0)).toBe(f.html)
  const action = { taskId: f.taskId, imageId: ids[0], action: 'copy' as const }
  const copy = vi.fn(async () => true)
  await expect(three.manager.generatedImageAction(action, copy)).resolves.toBe(true)
  expect(copy).toHaveBeenCalledWith({ dataUrl: 'data:image/png;base64,' + png }, f.root, expect.any(Function))
  await expect(three.manager.generatedImageAction({ ...action, imageId: randomUUID() }, copy)).rejects.toThrow()
  await three.manager.request({ op: 'revoke', projectId })
  await expect(three.manager.generatedImageAction(action, copy)).rejects.toThrow()
  expect(copy).toHaveBeenCalledTimes(1)
  expect(f.run).toHaveBeenCalledTimes(1)
})

it.runIf(localToolsAvailable)('retries an incomplete journal and keeps the restored result before its subsequent steer', async () => {
  const f = fixture()
  f.run.mockImplementationOnce(async turn => {
    turn.bind(f.thread)
    turn.emit('answer', '第一张')
    turn.emit('steer', '补充说明')
    turn.emit('answer', f.answer)
  })
  const one = f.open()
  await one.start()
  await one.close()
  const two = f.open()
  writeFileSync(f.log, '{"type":"session_meta"')
  await two.manager.recoverArtifacts(f.taskId)
  expect((await two.snapshot()).tasks[0].events).toHaveLength(4)
  f.write('别的补充指令')
  await two.manager.recoverArtifacts(f.taskId)
  expect((await two.snapshot()).tasks[0].events).toHaveLength(4)
  f.write('补充说明')
  await two.manager.recoverArtifacts(f.taskId)
  const recovered = (await two.snapshot()).tasks[0]
  expect(recovered.events.map(e => e.seq)).toEqual([1, 2, 3, 4, 5, 6])
  expect(recovered.events.at(-1)?.recoveredBefore).toBe(3)
  expect(recovered.partMessages?.map(m => m.parts.map(p => p.type))).toEqual([
    ['markdown'], ['markdown', 'tool', 'image'], ['markdown'], ['markdown', 'visualization', 'file_changes'],
  ])
  await two.close()
  const again = f.open()
  expect((await again.snapshot()).tasks[0].partMessages).toEqual(recovered.partMessages)
})

it.runIf(localToolsAvailable)('promotes an inspected image without duplicating the persisted asset or its file preview', async () => {
  const f = fixture()
  f.run.mockImplementationOnce(async turn => {
    turn.bind(f.thread)
    turn.bindCodexTurn?.(f.turnId, f.log)
    turn.recordImages?.([image])
    turn.recordImages?.([image], 'generated')
    turn.recordImages?.([image], 'generated')
    writeFileSync(join(turn.root, 'design.png'), Buffer.from(png, 'base64'))
    turn.emit('answer', '已保存 design.png')
  })
  const one = f.open()
  await one.start()
  const result = (await one.snapshot()).tasks[0]
  const ids = result.events.flatMap(e => e.executionImageIds ?? [])
  expect(ids.length).toBe(2)
  expect(ids[0]).toEqual(ids[1])
  expect(result.partMessages?.flatMap(m => m.parts).filter(p => p.type === 'image'))
    .toMatchObject([{ generated: true, artifactId: ids[0] }])
  expect(await one.manager.taskImages(f.taskId)).toEqual([])
  expect(JSON.stringify(result)).not.toContain(f.log)
  await one.close()
  const reopened = f.open()
  expect((await reopened.manager.executionImage(f.taskId, ids[0], 'original')).dataUrl).toContain(png)
})

it.runIf(localToolsAvailable)('retains browser evidence when the temporary project copy is cleaned up', async () => {
  const f = fixture()
  const path = `best-page-${randomUUID()}.png`
  f.run.mockImplementationOnce(async turn => {
    turn.bind(f.thread)
    writeFileSync(join(turn.root, path), Buffer.from(png, 'base64'))
    turn.fileEdit?.({ id: 'browser-' + randomUUID(), phase: 'done', path })
    turn.recordImages?.([image])
    turn.emit('answer', '已在浏览器验证通过。')
  })
  const one = f.open()
  await one.start()
  const task = (await one.snapshot()).tasks[0]
  expect(task.imageOutputs).toEqual([path])
  const [id] = task.events.flatMap(event => event.executionImageIds ?? [])
  expect(task.partMessages?.flatMap(message => message.parts.map(part => part.type)))
    .toEqual(['markdown', 'image', 'markdown'])
  expect(await one.manager.taskImages(f.taskId)).toEqual([])
  await one.close()
  rmSync(join(f.root, path))
  const reopened = f.open()
  expect(await reopened.manager.taskImages(f.taskId)).toEqual([])
  expect((await reopened.manager.executionImage(f.taskId, id, 'original')).dataUrl).toContain(png)
})
