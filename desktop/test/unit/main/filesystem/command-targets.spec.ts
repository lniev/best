import { expect, it } from 'vitest'
import type { AgentCommand } from '@best/agent-core'
import { analyzeCommand } from '../../../../src/main/filesystem/command-targets'

const root = '/work/test'
const event = (command: string, extra: Partial<AgentCommand> = {}): AgentCommand =>
  ({ id: 'one', phase: 'start', command, ...extra })
const analyze = (command: string, extra?: Partial<AgentCommand>) => analyzeCommand(root, event(command, extra))
const targets = (command: string, extra?: Partial<AgentCommand>) => analyze(command, extra).paths

it('picks the output path from an inline Python edit with unrelated strings and a validation step', () => {
  const path = 'desktop/src/renderer/src/review/review.module.css'
  const command = `python3 - <<'PY'
from pathlib import Path
p=Path('${path}')
source = Path('input.css').read_text()
s=p.read_text()
anchor="""sample ('not-an-edit.txt')"""
addition='''a > fake.txt
rm untouched.txt'''
p.write_text(s.replace(anchor, anchor+addition, 1))
PY
pnpm run design:check 2>&1 | tail -3`
  expect(targets(command)).toEqual([path])
  expect(analyze(command).writes).toBe(true)
})

it.each([
  [`python -c "Path('out.txt').write_text('hi')"`, ['out.txt']],
  [`python3 -c "with open('out.txt', mode='a') as f: f.write(open('source.txt').read())"`, ['out.txt']],
  [`node -e "const f = 'a b.ts'; fs.writeFileSync(f, fs.readFileSync('untouched.md'))"`, ['a b.ts']],
  [`node <<'JS'\nfs.appendFile('src/测试.js','message')\nJS`, ['src/测试.js']],
  [`/bin/zsh -lc "sed -i '' -e 's/old/new/' 'src/a b.ts'"`, ['src/a b.ts']],
  [`sed -i.bak 's|a|b|g' a.txt b.txt`, ['a.txt', 'b.txt']],
  [`cat input.ts > file.ts && printf new >> file.ts`, ['file.ts']],
  [`cat > 'space file' <<'EOF'\nrm fake.txt\nEOF\ncat input.txt | tee -a target.txt`, ['space file', 'target.txt']],
  [`cp -p src/a.ts 'dest/a.ts'; mv a.js b.js; rm -f obsolete.js`, ['dest/a.ts', 'a.js', 'b.js', 'obsolete.js']],
  [`echo "not > bogus.ts" >actual.ts 2>&1`, ['actual.ts']],
  [`touch src/a\\ b.txt`, ['src/a b.txt']],
  [`cd src && printf 'data' > app.js`, ['src/app.js']],
  [`apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: a.txt\n*** Move to: b.txt\n*** End Patch\nPATCH`, ['a.txt', 'b.txt']],
  [`python3 -c "p=Path('notes.txt');p.open('a').write('hey')"`, ['notes.txt']],
  [`node -e "fs.renameSync('old.md','new.md'); fs.copyFileSync('readme.md','copy.md')"`, ['old.md', 'new.md', 'copy.md']],
] as const)('uses only literal output operands from %s', (command, expected) => {
  expect(analyze(command)).toEqual({ paths: expected, writes: true })
})

it.each([
  'git diff -- src/a.ts', 'cat foo.ts', 'rg "target.txt" src | head -80', 'ls -al',
  "sed -n '1,35p' src/a.ts", 'echo "rm file.ts"', 'pwd; cat input.txt 2>&1',
  `node -e "console.log(fs.readFileSync('foo.ts'))"`, `python3 -c "print(Path('foo.ts').read_text())"`,
  `python -c "print(open('foo.ts','r').read())"`,
])('does not use paths from read-only operations: %s', command => {
  expect(analyze(command, { paths: ['foo.ts'] })).toEqual({ writes: false, paths: [] })
})

it('handles absolute and relative cwd, invalid scopes, and ACP location hints', () => {
  expect(targets('tee a.ts /work/test/done.ts', { cwd: '/work/test/src' })).toEqual(['src/a.ts', 'done.ts'])
  expect(targets('touch ./a.ts', { cwd: 'lib' })).toEqual(['lib/a.ts'])
  expect(targets('make', { paths: ['result', './result', '../outside.ts'] })).toEqual(['result'])
  expect(targets('cp read.txt write.txt', { paths: ['read.txt'] })).toEqual(['write.txt'])
  for (const cwd of ['/work/test-other', '../../tmp', '.git', 'src/../lib', '$VAR']) {
    expect(analyze('touch file.ts', { cwd })).toEqual({ writes: false, paths: [] })
  }
})

it('never expands expressions, follows traversal, or includes excluded file paths', () => {
  const paths = [
    '../outside.ts', '/work/test2/another.ts', 'a/../b.txt', 'src/.hidden', 'auth.json',
    'node_modules/a.ts', 'out/file.ts', 'credentials.json', 'some.key', 'dist/x.ts', 'x.env',
    'src/*', '$HOME/file', '`pwd`/file', 'a[0].js', 'https://example.org/a.txt', 'folder/\u202ehi.txt',
  ]
  expect(analyze('touch ' + paths.map(path => "'" + path + "'").join(' '))).toEqual({ writes: false, paths: [] })
  expect(analyze('', { paths })).toEqual({ writes: false, paths: [] })
  expect(targets('printf hi > "$OUT"')).toEqual([])
  expect(targets(`python -c "Path('x' + name).write_text('text')"`)).toEqual([])
  expect(targets('cat x > "unclosed')).toEqual([])
})

it('keeps an observation window for commands without literal destinations', () => {
  expect(analyze('')).toEqual({ paths: [], writes: true })
  expect(analyze('node generate.js')).toEqual({ paths: [], writes: true })
  expect(analyze(`python -c "p='x' + name; Path(p).write_text('text')"`)).toEqual({ paths: [], writes: true })
  expect(analyze('node generate.js', { cwd: '/tmp/elsewhere' })).toEqual({ paths: [], writes: false })
})

it('bounds accepted paths and input parsing per command', () => {
  const paths = Array.from({ length: 300 }, (_, i) => 'dir/file' + i + '.ts')
  expect(targets('touch ' + paths.join(' '))).toEqual(paths.slice(0, 48))
  expect(targets('', { paths })).toEqual(paths.slice(0, 48))
  expect(targets('touch a.ts ' + 'a'.repeat(65_536))).toEqual([])
})
