import { createTwoFilesPatch } from 'diff'
import { describe, expect, it } from 'vitest'
import type { CodeGuide, LocalTask } from '@best/contracts'
import { collectEvidence, matchesFile } from '../../../../../src/main/plugins/code-guide/automatic-evidence'

type Change = LocalTask['changes'][number]
type File = CodeGuide['steps'][number]['files'][number]

const oldFile = [
  'const value = 1',
  ...Array.from({ length: 8 }, () => 'fill()'),
].join('\n')

const newFile = [
  'const value = 2',
  ...Array.from({ length: 4 }, () => 'fill()'),
  'const compute = (input: number) => input * 2',
  ...Array.from({ length: 3 }, () => 'fill()'),
].join('\n')

function change(overrides: Partial<Change> & { path: string; diff: string }): Change {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    undone: false,
    canUndo: true,
    ...overrides,
  }
}

function patch(path: string, before: string, after: string, context = 1): string {
  return createTwoFilesPatch(
    before === '' ? '/dev/null' : `a/${path}`,
    `b/${path}`,
    before,
    after,
    before === '' ? 'new file' : undefined,
    undefined,
    { context },
  ).replace(
    '===================================================================',
    `diff --git a/${path} b/${path}\n===================================================================`,
  )
}

function task(changes: Change[]): LocalTask {
  return {
    id: '00000000-0000-4000-8000-000000000000',
    conversationId: '00000000-0000-4000-8000-000000000002',
    projectId: '00000000-0000-4000-8000-000000000003',
    modelId: 'model',
    agentId: 'codex',
    prompt: 'update the file',
    createdAt: 1,
    status: 'running',
    events: [],
    changes,
  }
}

function file(code: string, extra: Partial<File> = {}): File {
  return {
    path: 'src/app.ts',
    startLine: 1,
    code,
    notes: [{ line: 1, title: 'title', body: 'body' }],
    ...extra,
  }
}

describe('collectEvidence', () => {
  it('collects absolute line numbers across multiple hunks', () => {
    const diff = patch('src/app.ts', oldFile, newFile)
    const evidence = collectEvidence(task([change({ path: 'src/app.ts', diff })]))

    expect(evidence).toHaveLength(1)
    expect(evidence[0].path).toBe('src/app.ts')
    expect(evidence[0].isNew).toBe(false)
    expect(evidence[0].removed).toBe(2)
    expect([...evidence[0].added.entries()]).toEqual([
      [1, 'const value = 2'],
      [6, 'const compute = (input: number) => input * 2'],
    ])
    expect(evidence[0].score).toBeGreaterThan(0)
  })

  it('strips CR and handles files without a trailing newline', () => {
    const before = 'const a = 1\r\nconst b = 2\r\nconst c = 3'
    const after = 'const a = 1\r\nconst b = 4\r\nconst c = 3'
    const diff = patch('src/app.ts', before, after)
    expect(diff).toContain('\\ No newline at end of file')

    const evidence = collectEvidence(task([change({ path: 'src/app.ts', diff })]))
    expect(evidence).toHaveLength(1)
    expect(evidence[0].added).toEqual(new Map([[2, 'const b = 4']]))
  })

  it('records CR-stripped lines from a CRLF patch', () => {
    const diff = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,2 +1,3 @@',
      ' export const one = 1\r',
      '+export const two = 2\r',
      ' export const three = 3\r',
      '\\ No newline at end of file',
      '',
    ].join('\n')
    const evidence = collectEvidence(task([change({ path: 'src/app.ts', diff })]))

    expect(evidence).toHaveLength(1)
    expect(evidence[0].added).toEqual(new Map([[2, 'export const two = 2']]))
  })

  it('marks /dev/null additions as new files', () => {
    const diff = patch('src/fresh.ts', '', 'export function fresh() {\n  return 1\n}\n')
    const evidence = collectEvidence(task([change({ path: 'src/fresh.ts', diff })]))

    expect(evidence).toHaveLength(1)
    expect(evidence[0].isNew).toBe(true)
    expect(evidence[0].removed).toBe(0)
    expect(evidence[0].added).toEqual(new Map([
      [1, 'export function fresh() {'],
      [2, '  return 1'],
    ]))
  })

  it('rejects deletions, empty, whitespace-only and comment-only changes', () => {
    const deletion = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,2 +0,0 @@',
      '-const gone = 1',
      '-const goneToo = 2',
      '',
    ].join('\n')
    const whitespace = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,1 +1,2 @@',
      ' const keep = 1',
      '+   \t  ',
      '',
    ].join('\n')
    const comments = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,1 +1,2 @@',
      ' const keep = 1',
      '+// just a note',
      '',
    ].join('\n')
    const evidence = collectEvidence(task([
      change({ path: 'src/deleted.ts', diff: deletion }),
      change({ path: 'src/empty.ts', diff: '' }),
      change({ path: 'src/whitespace.ts', diff: whitespace }),
      change({ path: 'src/comments.ts', diff: comments }),
    ]))

    expect(evidence).toEqual([])
  })

  it('rejects hidden, credential, lockfile and dist changes', () => {
    const added = 'export const value = 1\n'
    const paths = [
      '.hidden/secret.ts',
      'src/.hidden.ts',
      'secrets.json.ts',
      'id_rsa.ts',
      'src/credentials.json',
      'src/token.yml',
      'package-lock.json',
      'pnpm-lock.yaml',
      'dist/app.js',
      'node_modules/pkg/index.js',
      'src/valid.ts.map',
    ]
    const evidence = collectEvidence(task(
      paths.map((path, index) => change({
        id: `00000000-0000-4000-8000-00000000010${index}`,
        path,
        diff: patch(path, '', added),
      })),
    ))

    expect(evidence).toEqual([])
  })

  it('rejects mismatched path headers, undone and non-undoable records', () => {
    const wrongTarget = patch('src/other.ts', '', 'export const value = 1\n')
    const evidence = collectEvidence(task([
      change({ path: 'src/app.ts', diff: wrongTarget }),
      change({ path: 'src/undone.ts', diff: patch('src/undone.ts', '', 'export const undone = 1\n'), undone: true }),
      change({ path: 'src/noundo.ts', diff: patch('src/noundo.ts', '', 'export const noundo = 1\n'), canUndo: false }),
      change({ path: 'src/missing.ts', diff: patch('src/missing.ts', '', 'export const missing = 1\n'), canUndo: undefined }),
    ]))

    expect(evidence).toEqual([])
  })

  it('keeps valid evidence when one record has a broken patch', () => {
    const good = patch('src/good.ts', oldFile, newFile)
    const broken = 'diff --git a/src/bad.ts b/src/bad.ts\n--- a/src/bad.ts\n+++ b/src/bad.ts\n@@ -1,1 +1,1 @@\n+const bad = 1\n'
    const evidence = collectEvidence(task([
      change({ path: 'src/good.ts', diff: good }),
      change({ path: 'src/bad.ts', diff: broken }),
    ]))

    expect(evidence.map((item) => item.path)).toEqual(['src/good.ts'])
    expect(evidence[0].added.get(1)).toBe('const value = 2')
  })
})

describe('matchesFile', () => {
  const diff = patch('src/app.ts', oldFile, newFile)
  const addedLine = 'const compute = (input: number) => input * 2'
  const code = `fill()\n${addedLine}\nfill()`

  function evidenceFor() {
    return collectEvidence(task([change({ path: 'src/app.ts', diff })]))[0]
  }

  it('matches when a note covers the new line and the content is equal', () => {
    const evidence = evidenceFor()
    const withNote = file(code, {
      startLine: 5,
      notes: [{ line: 6, endLine: 6, title: 'title', body: 'body' }],
    })

    expect(matchesFile(withNote, evidence)).toBe(true)
    expect(matchesFile(withNote, { ...evidence, path: 'src/other.ts' })).toBe(false)
  })

  it('rejects a new line outside every note range', () => {
    const evidence = evidenceFor()
    const withoutCoverage = file(code, {
      startLine: 5,
      notes: [{ line: 1, endLine: 5, title: 'title', body: 'body' }],
    })

    expect(matchesFile(withoutCoverage, evidence)).toBe(false)
  })

  it('rejects old content and unrelated lines', () => {
    const evidence = evidenceFor()
    const oldContent = file('const value = 1\nfill()', {
      startLine: 1,
      notes: [{ line: 1, endLine: 2, title: 'title', body: 'body' }],
    })
    const staleNewLine = file(`\nconst compute = (input: number) => input * 3\nfill()`, {
      startLine: 5,
      notes: [{ line: 1, endLine: 10, title: 'title', body: 'body' }],
    })
    const unrelated = file('const compute = 1\n', {
      startLine: 50,
      notes: [{ line: 1, endLine: 10, title: 'title', body: 'body' }],
    })

    expect(matchesFile(oldContent, evidence)).toBe(false)
    expect(matchesFile(staleNewLine, evidence)).toBe(false)
    expect(matchesFile(unrelated, evidence)).toBe(false)
  })

  it('rejects files whose added lines are only partly consistent with the patch', () => {
    const evidence = evidenceFor()
    const mismatched = file(newFile.replace('input * 2', 'input * 3'), {
      notes: [{ line: 1, endLine: 9, title: 'title', body: 'body' }],
    })

    expect(evidence.added.has(1)).toBe(true)
    expect(evidence.added.has(6)).toBe(true)
    expect(matchesFile(mismatched, evidence)).toBe(false)
  })
})
