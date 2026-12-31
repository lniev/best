import { randomUUID } from 'node:crypto'
import type { LocalTask } from '@best/contracts'
import { expect, it } from 'vitest'
import { taskImagePaths } from '../../../../src/main/filesystem/task-images'

function task(...events: [LocalTask['events'][number]['kind'], string][]): LocalTask {
  return {
    id: 'task',
    projectId: 'project',
    conversationId: 'conversation',
    modelId: 'default',
    agentId: 'kimi',
    prompt: 'ignore/input.png',
    status: 'completed',
    createdAt: 0,
    changes: [],
    events: events.map(([kind, text], index) => ({ kind, text, seq: index + 1 })),
  }
}

it('extracts Kimi writing records and same-stem PNGs even if the final answer omitted the extensions', () => {
  const result = taskImagePaths(
    task(
      ['file', 'Writing .temp/logo/idata-icon.svg'],
      ['file', 'Writing .temp/logo/idata-icon.svg'],
      ['file', 'Writing /project/.temp/logo/idata-logo.svg'],
      ['file', 'Writing .temp/logo/idata-logo-dark-bg.svg'],
      ['answer', '输出目录 `.temp/logo/`，包含 `idata-icon`、`idata-logo`。'],
    ),
    '/project',
  )
  expect(result).toEqual([
    '.temp/logo/idata-icon.svg',
    '.temp/logo/idata-logo.svg',
    '.temp/logo/idata-logo-dark-bg.svg',
    '.temp/logo/idata-icon.png',
    '.temp/logo/idata-logo.png',
    '.temp/logo/idata-logo-dark-bg.png',
  ])
  expect(
    taskImagePaths(task(['answer', '文件在 .temp/logo/ 下\n- idata-icon\n- idata-logo']), '/project'),
  ).toEqual([
    '.temp/logo/idata-icon.png',
    '.temp/logo/idata-logo.png',
    '.temp/logo/idata-icon.svg',
    '.temp/logo/idata-logo.svg',
  ])
})

it('deduplicates Markdown, preserves .temp links and excludes undone and failed operations', () => {
  const turn = task(
    ['file', 'Writing photos/a.jpeg'],
    ['file', 'Writing b.png'],
    ['file', 'Writing broken.webp'],
    ['answer', '[图片](file:///project/photos/a.jpeg) ![已有](b.png) [附件](<.temp/图 标.png>)'],
  )
  turn.events[2].activity = { id: 'failed', action: 'edit', state: 'failed' }
  turn.changes = [
    { id: '1', path: 'ok.webp', diff: '', undone: false },
    { id: '2', path: 'withdrawn.png', diff: '', undone: true },
  ]
  expect(taskImagePaths(turn, '/project')).toEqual(['ok.webp', '.temp/图 标.png', '.temp/图 标.svg'])
})

it('does not probe unrelated names, inputs, secrets or traversal and never suggests over 24 paths', () => {
  const turn = task(
    ['command', 'cat logo.png'],
    ['output', 'output.gif'],
    ['summary', 'img.svg'],
    ['file', 'Reading public/logo.svg'],
    ['file', 'Writing /other/outside.png'],
    ['file', 'Writing /project/../project/wrong.png'],
    ['file', 'Writing .temp/%2e%2e/bad.png'],
    ['file', 'Writing .temp/secret.png'],
    ['file', 'Writing .hidden/file.webp'],
    ['answer', '请参阅 `src/docs/photo.jpg`， ![url](https://example.com/remote.png)'],
  )
  expect(taskImagePaths(turn, '/project')).toEqual([])
  turn.changes = Array.from({ length: 32 }, (_, n) => ({
    id: String(n),
    path: n + '.gif',
    diff: '',
    undone: false,
  }))
  expect(taskImagePaths(turn, '/project')).toHaveLength(24)
})

it('only suppresses a browser capture with an archived view; named deliverables stay visible', () => {
  const capture = `best-page-${randomUUID()}.png`
  const explicit = `best-screenshot-${randomUUID()}.png`
  const turn = task(['progress', '查看图像'], ['answer', '已在浏览器验证通过。'])
  turn.agentId = 'claude'
  turn.imageOutputs = [capture, explicit, 'best-page-preview.png', 'assets/' + capture]
  const files = () => taskImagePaths(turn, '/project')
  expect(files()).toContain(capture)
  turn.events[0].executionImageIds = [randomUUID()]
  turn.events.push({ kind: 'file', text: '已保存 ' + capture, seq: 3 })
  expect(files()).not.toContain(capture)
  expect(files()).not.toContain(capture.replace('.png', '.svg'))
  expect(files()).toEqual(expect.arrayContaining([explicit, 'best-page-preview.png', 'assets/' + capture]))
  turn.events[1].text = '已保存 ' + capture
  expect(files()).toContain(capture)
})
