import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { localProjectSchema, type BranchCommand } from '@best/contracts'
import { branches, changeBranch } from '../../../../src/main/git/branches'
import { inspectProject } from '../../../../src/main/git'
import { gitStatus } from '../../../../src/main/terminal/git'
import { access, localToolsAvailable, openProject } from '../../../../src/main/projects/access'
import { ProjectCatalog } from '../../../../src/main/projects/catalog'
import { openPersistence } from '../../../../src/main/storage/persistence'

const gitPath = [
  '/Library/Developer/CommandLineTools/usr/bin/git',
  '/Applications/Xcode.app/Contents/Developer/usr/bin/git',
].find(existsSync)
const local = it.runIf(localToolsAvailable && !!gitPath)
const temporary: string[] = []
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})
async function fixture() {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), 'best-worktree-'))
  temporary.push(temp)
  const root = join(temp, 'demo repo')
  mkdirSync(root)
  const git = (...args: string[]) =>
    execFileSync(gitPath!, args, {
      cwd: root,
      encoding: 'utf8',
      env: {
        HOME: temp,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'Fixture',
        GIT_COMMITTER_NAME: 'Fixture',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      },
    }).trim()
  git('init', '-q', '-b', 'main')
  writeFileSync(join(root, 'file.txt'), 'original\n')
  git('add', 'file.txt')
  git('update-ref', 'HEAD', git('commit-tree', git('write-tree'), '-m', 'fixture'))
  writeFileSync(join(root, '.git/hooks/post-checkout'), '#!/bin/sh\n: > "' + join(root, 'executed') + '"\n', {
    mode: 0o755,
  })
  const catalog = new ProjectCatalog()
  const projectId = await catalog.authorize(root, () => {})
  const project = catalog.project(projectId)
  const signal = new AbortController().signal
  const change = (op: BranchCommand['op'], branch: string, confirm = async () => true) =>
    changeBranch(project, { op, branch, projectId }, signal, confirm)
  return { catalog, root, git, project, projectId, signal, change, temp }
}

function restoreProjects(profile: string, catalog: ProjectCatalog) {
  const open = () => openPersistence(profile, 'https://api.example.test', 23)
  const store = open()
  try {
    store.save({ ...store.load(), projects: [...catalog.records.values()] })
  } finally {
    store.close()
  }
  const next = open()
  try {
    return new ProjectCatalog(next.load().projects)
  } finally {
    next.close()
  }
}

local('creates and switches local branches with clean, approved and rechecked state', async () => {
  const { project, root, change, signal, git } = await fixture()
  await expect(change('createBranch', 'bad..name')).rejects.toThrow()
  await expect(change('createBranch', 'feature', async () => false)).rejects.toThrow('取消')
  expect((await branches(project, signal)).branches).toEqual([{ name: 'main', checkedOut: true }])
  await change('createBranch', 'topic/test')
  expect(git('branch', '--show-current')).toBe('topic/test')
  await expect(
    change('switchBranch', 'main', async () => {
      writeFileSync(join(root, '.env'), 'pending')
      return true
    }),
  ).rejects.toThrow('未提交')
  expect(git('branch', '--show-current')).toBe('topic/test')
  expect((await branches(project, signal)).dirty).toBe(true)
  rmSync(join(root, '.env'))
  writeFileSync(join(root, 'file.txt'), 'other branch\n')
  writeFileSync(join(root, 'ignored.txt'), 'work\n')
  git('add', 'file.txt', 'ignored.txt')
  git('update-ref', 'HEAD', git('commit-tree', git('write-tree'), '-p', 'HEAD', '-m', 'topic'))
  await change('switchBranch', 'main')
  expect(git('branch', '--show-current')).toBe('main')
  expect(readFileSync(join(root, 'file.txt'), 'utf8')).toBe('original\n')
  writeFileSync(join(root, '.git/info/exclude'), 'ignored.txt\n')
  writeFileSync(join(root, 'ignored.txt'), 'keep\n')
  await expect(change('switchBranch', 'topic/test')).rejects.toThrow()
  expect(git('branch', '--show-current')).toBe('main')
  expect(readFileSync(join(root, 'ignored.txt'), 'utf8')).toBe('keep\n')
  expect(existsSync(join(root, 'executed'))).toBe(false)
})

local(
  'creates an independent worktree, retains dirty main, restores Git review and rejects forged links',
  async () => {
    const { project, projectId, root, change, signal, catalog, temp } = await fixture()
    writeFileSync(join(root, 'file.txt'), 'unsaved\n')
    const path = (await change('createWorktree', 'feat/peer'))!
    const peerId = await catalog.authorizeWorktree(path, project, () => {})
    const peer = catalog.project(peerId)
    const projects = catalog.list().map((item) => localProjectSchema.parse(item))
    expect(projects.find((item) => item.id === projectId)).not.toHaveProperty('parentProjectId')
    expect(projects.find((item) => item.id === peerId)).toMatchObject({
      parentProjectId: projectId,
      isLinkedWorktree: true,
    })
    expect(JSON.stringify(projects)).not.toContain(temp)
    const imported = new ProjectCatalog()
    await imported.authorize(root, () => {})
    const importedId = await imported.authorize(path, () => {})
    const importedPeer = imported.list().find((item) => item.id === importedId)
    expect(importedPeer).not.toHaveProperty('parentProjectId')
    expect(importedPeer).not.toHaveProperty('isLinkedWorktree')
    expect(readFileSync(join(path, 'file.txt'), 'utf8')).toBe('original\n')
    expect(readFileSync(join(root, 'file.txt'), 'utf8')).toBe('unsaved\n')
    expect((await branches(project, signal)).branches).toContainEqual({ name: 'feat/peer', checkedOut: true })
    expect(await branches(peer, signal)).toMatchObject({ linked: true, current: 'feat/peer', dirty: false })
    expect(existsSync(join(root, 'executed'))).toBe(false)
    await expect(branches(await openProject(path), signal)).rejects.toThrow('无法安全读取')
    await expect(
      changeBranch(peer, { op: 'switchBranch', branch: 'main', projectId: peerId }, signal, async () => true),
    ).rejects.toThrow('使用')
    const reopened = restoreProjects(temp, catalog)
    expect(reopened.get(peerId)).not.toHaveProperty('parentProjectId')
    expect(reopened.list().find((p) => p.id === peerId)).toMatchObject({
      authorized: true,
      parentProjectId: projectId,
      isLinkedWorktree: true,
    })
    reopened.records.delete(projectId)
    expect(reopened.list()[0]).toMatchObject({ id: peerId, isLinkedWorktree: true })
    expect(reopened.list()[0]).not.toHaveProperty('parentProjectId')
    const newMainId = await reopened.authorize(root, () => {})
    expect(reopened.list().find((p) => p.id === peerId)?.parentProjectId).toBe(newMainId)
    const grant = reopened.project(peerId)
    await changeBranch(
      grant,
      { op: 'createBranch', projectId: peerId, branch: 'next' },
      signal,
      async () => true,
    )
    expect((await branches(grant, signal)).current).toBe('next')
    expect((await branches(project, signal)).current).toBe('main')
    writeFileSync(join(path, 'file.txt'), 'revision\n')
    expect(await gitStatus(access(grant), 'file.txt', signal)).toBe('Git 未暂存')
    const diff = await inspectProject(
      grant,
      { op: 'diff', projectId: peerId, stage: 'unstaged', path: 'file.txt' },
      signal,
    )
    expect(diff).toMatchObject({ patch: expect.stringContaining('-original\n+revision') })
    writeFileSync(join(path, '.git'), 'gitdir: ' + join(root, '.git') + '\n')
    await expect(branches(grant, signal)).rejects.toThrow('登记')
    await expect(inspectProject(grant, { op: 'status', projectId: peerId }, signal)).rejects.toThrow('登记')
    expect(() => reopened.project(peerId)).toThrow('登记')
    expect(reopened.list().find((p) => p.id === peerId)?.authorized).toBe(false)
    const tampered = restoreProjects(temp, reopened)
    expect(tampered.list().find((p) => p.id === peerId)?.authorized).toBe(false)
    expect(tampered.list().find((p) => p.id === newMainId)?.authorized).toBe(true)
  },
)
