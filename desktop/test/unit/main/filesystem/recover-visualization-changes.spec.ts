import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parsePatch } from 'diff'
import { afterEach, expect, it } from 'vitest'
import { recoverVisualizationChanges } from '../../../../src/main/filesystem/recover-visualization-changes'
import { access, localToolsAvailable, openProject, releaseProject } from '../../../../src/main/projects/access'

const mac = it.runIf(localToolsAvailable)
const roots: string[] = []
const path = 'desktop/out/visualizations/best-menu-bar.html'
const lines = Array.from({ length: 233 }, (_, i) => '<p>' + (i + 1) + '</p>\n')
const content = lines.join('')
const final = content.replace('<p>133</p>', '<p>menu</p>')
const patch = '@@ -132,3 +132,3 @@\n <p>132</p>\n-<p>133</p>\n+<p>menu</p>\n <p>134</p>\n'

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function setup() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-recover-visualization-'))
  roots.push(root)
  const folder = await openProject(root)
  const project = access(folder)
  const absolute = join(root, path)
  mkdirSync(dirname(absolute), { recursive: true })
  writeFileSync(absolute, final)
  const item = (id: string, change: unknown, target = absolute) => ({
    type: 'FileChange', id, changes: { [target]: change }, status: 'completed', stdout: 'not shown', stderr: '',
  })
  const add = item('exec-1', { type: 'add', content })
  const update = item('exec-2', { type: 'update', unified_diff: patch, move_path: null })
  return { folder, project, absolute, item, add, update }
}

mac('recovers the verified 233-line creation once with no disk changes or undo authority', async () => {
  const { project, absolute, add, update } = await setup()
  const result = recoverVisualizationChanges(project, [add, update], [absolute, path])
  expect(result).toHaveLength(1)
  expect(result[0]).toMatchObject({ path, canUndo: false, undone: false })
  const [file] = parsePatch(result[0].diff)
  expect(file.oldFileName).toBe('/dev/null')
  expect(file.newFileName).toBe('b/' + path)
  expect(file.hunks.flatMap(hunk => hunk.lines)).toEqual(final.trimEnd().split('\n').map(line => '+' + line))
  expect(result[0].diff).not.toContain('not shown')
  expect(readFileSync(absolute, 'utf8')).toBe(final)
})

mac('requires a matching answer, live grant and exact final bytes even when the visible text is unchanged', async () => {
  const { project, folder, absolute, add, update } = await setup()
  for (const invalid of ['other.html', './.private/chart.html', '../' + path, 'foo/../' + path, '/outside/' + path]) {
    expect(recoverVisualizationChanges(project, [add, update], [invalid])).toEqual([])
  }
  for (const changed of [content, final.trimEnd(), '\ufeff' + final, final.replaceAll('\n', '\r\n')]) {
    writeFileSync(absolute, changed)
    expect(recoverVisualizationChanges(project, [add, update], [path])).toEqual([])
  }
  writeFileSync(absolute, final)
  releaseProject(folder)
  expect(recoverVisualizationChanges(project, [add, update], [absolute])).toEqual([])
})

mac('rejects reordered, failed, moved, duplicate and ambiguous edits without a fuzzy relocation', async () => {
  const { project, item, add, update } = await setup()
  for (const items of [
    [update], [update, add], [add, add, update],
    [add, { ...update, status: 'failed' }],
    [add, item('move', { type: 'update', unified_diff: patch, move_path: 'out/visualizations/copied.html' })],
    [add, update, item('extra', { type: 'delete' })],
    [add, item('patch', { type: 'update', unified_diff: patch.replaceAll('132,3', '129,3') })],
    [add, item('patch', { type: 'update', unified_diff: patch.replace('133', 'other') })],
    [add, item('patch', { type: 'update', unified_diff: patch + 'unaccounted text\n' })],
    [add, item('patch', { type: 'update', unified_diff: patch + '@@ -999999999 +1 @@\n+bad\n' })],
  ]) expect(recoverVisualizationChanges(project, items, [path])).toEqual([])
})

mac('recovers a direct add and multiple exact hunks while leaving links and unrelated paths out', async () => {
  const { project, absolute, item } = await setup()
  const dir = dirname(absolute)
  const good = join(dir, 'good.html')
  const link = join(dir, 'link.html')
  const hard = join(dir, 'hard.html')
  writeFileSync(good, 'good\n')
  symlinkSync(good, link)
  writeFileSync(join(dir, 'source.html'), 'good\n')
  linkSync(join(dir, 'source.html'), hard)
  writeFileSync(absolute, 'first\ninsert\nmiddle\nend')
  const unified_diff = '@@ -1 +1,2 @@\n first\n+insert\n@@ -3 +4 @@\n-old\n+end\n\\ No newline at end of file'
  const items = [
    item('1', { type: 'add', content: 'first\nmiddle\nold\n' }, path),
    item('2', { type: 'update', unified_diff }),
    item('3', { type: 'add', content: 'good\n' }, good),
    item('4', { type: 'add', content: 'good\n' }, link),
    item('5', { type: 'add', content: 'good\n' }, hard),
  ]
  const changes = recoverVisualizationChanges(project, items, [good, path, link, hard])
  expect(changes.map(row => row.path)).toEqual([path, 'desktop/out/visualizations/good.html'])
  expect(changes.every(row => row.canUndo === false)).toBe(true)
})
