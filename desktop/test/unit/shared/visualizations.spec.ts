import { expect, it } from 'vitest'
import { splitVisualizations, visualizationPaths } from '../../../src/shared/visualizations'

const marker = '\uE200visualize\uE202{"path":"desktop/out/visualizations/a.html"}\uE201'

it('keeps Markdown around previews and preserves the order used by the host', () => {
  const text = '正文\n' + marker + '后文' + marker.replace('a.html', 'b.html') + marker
  const path = 'desktop/out/visualizations/a.html'
  expect(visualizationPaths(text)).toEqual([path, path.replace('a.html', 'b.html'), path])
  expect(splitVisualizations(text).slice(0, 3)).toEqual([
    { kind: 'text', text: '正文\n' },
    { kind: 'preview', path },
    { kind: 'text', text: '后文' },
  ])
})

it('does not leak the partially streamed envelope or issue requests from bad payloads', () => {
  for (let n = 1; n < marker.length; n++) {
    expect(splitVisualizations('前文' + marker.slice(0, n), true)).toEqual([{ kind: 'text', text: '前文' }])
  }
  expect(visualizationPaths(marker.replace('a.html', 'a.ts') + marker.replace('{"path"', 'bad'))).toEqual([])
  expect(splitVisualizations('visualize {"path":"demo.html"}')).toEqual([
    { kind: 'text', text: 'visualize {"path":"demo.html"}' },
  ])
})
