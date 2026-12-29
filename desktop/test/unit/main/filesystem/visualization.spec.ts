import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { previewFile } from '../../../../src/main/filesystem/explorer'
import { isVisualizationPath, readVisualization, visualizationPoint } from '../../../../src/main/filesystem/visualization'
import { access, localToolsAvailable, openProject, releaseProject } from '../../../../src/main/projects/access'

const roots: string[] = []
const mac = it.runIf(localToolsAvailable)
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-visualization-'))
  roots.push(root)
  const path = (name: string) => join(root, 'project', name)
  mkdirSync(path('desktop/out/visualizations'), { recursive: true })
  const project = await openProject(path(''))
  return { root, path, project, grant: access(project) }
}

it('limits the build folder exception to direct HTML children of out/visualizations', () => {
  for (const file of ['out/visualizations/chart.html', 'desktop/out/visualizations/demo.html', 'docs/图 表.html'])
    expect(isVisualizationPath(file), file).toBe(true)
  for (const file of [
    'out/app.html', 'out/visualizations/a.js', 'out/visualizations/sub/a.html', 'dist/visualizations/a.html',
    'out/out/visualizations/a.html', 'node_modules/out/visualizations/a.html', '../out/visualizations/a.html',
    '.private/out/visualizations/a.html', 'out/visualizations/.secret.html', 'out/visualizations/secrets.html',
    'app.app/a.html', '/tmp/a.html', 'file:///tmp/a.html', 'https://example.org/a.html', 'a.html?file=b.html',
  ]) expect(isVisualizationPath(file), file).toBe(false)
})

mac('reads only bounded UTF-8 snapshots through the live grant without widening ordinary file access', async () => {
  const { grant, project, path, root } = await fixture()
  const file = 'desktop/out/visualizations/best-menu-bar.html'
  expect(visualizationPoint(grant, file).file).toBeNull()
  const html = '<div>切换运行状态</div><script>throw new Error("never run by main")</script>'
  writeFileSync(path(file), html)
  writeFileSync(path('demo.html'), html)
  expect(readVisualization(grant, path(file))).toBe(html)
  expect(readVisualization(grant, file)).toBe(html)
  expect(readVisualization(grant, './demo.html')).toBe(html)
  expect(() => previewFile(grant, file)).toThrow()

  const outside = join(root, 'outside.html')
  writeFileSync(outside, html)
  symlinkSync(outside, path('link.html'))
  symlinkSync(root, path('jump'))
  linkSync(outside, path('hard.html'))
  writeFileSync(path('large.html'), Buffer.alloc(1024 * 1024 + 1, 'x'))
  writeFileSync(path('binary.html'), 'a\0b')
  writeFileSync(path('bad.html'), Buffer.from([0xff, 0xfe]))
  for (const href of [
    outside, 'link.html', 'jump/outside.html', 'hard.html', 'large.html', 'binary.html', 'bad.html',
    path('desktop') + '/../demo.html', 'desktop/../demo.html', '../outside.html', 'file://' + path(file),
  ]) expect(() => readVisualization(grant, href), href).toThrow()
  releaseProject(project)
  expect(() => readVisualization(grant, file)).toThrow()
})
