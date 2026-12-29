// 参考 Orca MIT src/main/skills/discovery/skill-root-file-walk.ts；许可：desktop/third-party/orca-LICENSE.txt
import { lstat, opendir, realpath } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import type { SkillRoot } from './sources'
export type Candidate = { root: SkillRoot; logical: string; physical: string }
const SKIP = new Set(['node_modules', 'vendor', 'assets', 'scripts', 'references'])
const id = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/
const under = (target: string, base: string) => {
  const rel = relative(base, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep))
}
const orca = (physical: string, home: string): boolean => {
  const prefix = `${home.replace(/[\\/]+$/, '')}/.orca/plugins/`
  if (!physical.startsWith(prefix)) return false
  const parts = physical.slice(prefix.length).split('/')
  return parts.length === 3 && parts[1] === 'skills' && id.test(parts[0]) && id.test(parts[2])
}
export function allowedSkillDirectory(physical: string, roots: SkillRoot[], home: string): boolean {
  return roots.some((root) => under(physical, root.path)) || orca(physical, home)
}
export async function walkSkills(
  roots: SkillRoot[],
  home: string,
): Promise<{ candidates: Candidate[]; truncated: boolean; unreadable: number }> {
  const candidates: Candidate[] = []
  let truncated = false,
    depthLimited = false,
    unreadable = 0,
    dirs = 0,
    entries = 0
  for (const root of roots) {
    const visited = new Set<string>()
    const stack: { logical: string; physical: string; depth: number }[] = [
      { logical: root.path, physical: root.path, depth: 0 },
    ]
    while (stack.length) {
      if (truncated) break
      const { logical, physical, depth } = stack.pop()!
      if (dirs >= 2048) {
        truncated = true
        break
      }
      if (visited.has(physical)) continue
      visited.add(physical)
      dirs++
      const current = await realpath(logical).catch(() => null)
      if (current !== physical) continue
      let dir
      try {
        dir = await opendir(physical)
      } catch {
        unreadable++
        continue
      }
      const subdirs: string[] = []
      let found = false
      try {
        for await (const item of dir) {
          if (entries >= 10000) {
            truncated = true
            break
          }
          entries++
          const name = item.name
          if (name.startsWith('.') || SKIP.has(name)) continue
          if (name === 'SKILL.md') {
            if (item.isFile()) found = true
            break
          }
          if (!item.isDirectory() && !item.isSymbolicLink()) continue
          subdirs.push(name)
        }
      } catch {
        unreadable++
      }
      if (truncated) break
      if (found) {
        candidates.push({ root, logical, physical })
        continue
      }
      for (const name of subdirs) {
        if (truncated) break
        const child = join(logical, name)
        let target: string
        try {
          target = await realpath(child)
        } catch {
          continue
        }
        if (!allowedSkillDirectory(target, roots, home) || visited.has(target)) continue
        const info = await lstat(target).catch(() => null)
        if (!info?.isDirectory()) continue
        if (depth + 1 > 5) {
          depthLimited = true
          continue
        }
        if (target.startsWith(`${child}${sep}`)) continue
        stack.push({ logical: child, physical: target, depth: depth + 1 })
      }
    }
  }
  return { candidates, truncated: truncated || depthLimited, unreadable }
}
