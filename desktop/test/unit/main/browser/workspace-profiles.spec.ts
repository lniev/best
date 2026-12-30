import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  createBrowserProfileStore, DEFAULT_BROWSER_PROFILE_ID,
} from '../../../../src/main/browser/workspace-profiles'

it('persists named browser profiles, active selection and deletion rules', () => {
  const dir = mkdtempSync(join(tmpdir(), 'best-browser-profiles-'))
  const file = join(dir, 'profiles.json')
  try {
    const store = createBrowserProfileStore(file)
    expect(store.list()).toEqual([
      expect.objectContaining({ id: DEFAULT_BROWSER_PROFILE_ID, name: '主配置' }),
    ])
    store.create('工作账号')
    const work = store.list().find((item) => item.name === '工作账号')!
    store.switch(work.id)
    expect(store.activeId()).toBe(work.id)
    expect(() => store.remove(work.id)).toThrow('当前配置不能删除')
    expect(() => store.remove(DEFAULT_BROWSER_PROFILE_ID)).toThrow('主配置不能删除')
    store.switch(DEFAULT_BROWSER_PROFILE_ID)
    expect(store.remove(work.id).removed.name).toBe('工作账号')

    const reopened = createBrowserProfileStore(file)
    expect(reopened.activeId()).toBe(DEFAULT_BROWSER_PROFILE_ID)
    expect(reopened.list()).toHaveLength(1)
    expect(() => reopened.create('工作账号')).not.toThrow()
    expect(() => reopened.create(' 工作账号 ')).toThrow('同名')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('retains the last saved profile list and selection when a disk operation fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'best-browser-profiles-'))
  const file = join(dir, 'profiles.json')
  try {
    const store = createBrowserProfileStore(file)
    const before = store.create('工作账号')
    const id = before.find((item) => item.name === '工作账号')!.id
    expect(store.assertRemovable(id).name).toBe('工作账号')
    expect(() => store.assertRemovable('default')).toThrow('主配置不能删除')
    renameSync(file, join(dir, 'saved.json'))
    mkdirSync(file)
    expect(() => store.remove(id)).toThrow()
    expect(() => store.create('新配置')).toThrow()
    expect(() => store.switch(id)).toThrow()
    expect(store.list()).toEqual(before)
    expect(store.activeId()).toBe('default')
    expect(readdirSync(dir).sort()).toEqual(['profiles.json', 'saved.json'])
    rmSync(file, { recursive: true })
    expect(store.remove(id).removed.id).toBe(id)
    expect(createBrowserProfileStore(file).list()).toHaveLength(1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
