import { openRepository } from '../git/reader'
import type { Access } from '../projects/access'

// Use the same verified Git metadata as the review panel, including for
// edits in a linked checkout.
export async function gitStatus(project: Access, path: string, signal: AbortSignal) {
  project.current()
  try {
    const git = openRepository(project, AbortSignal.any([signal, AbortSignal.timeout(2500)]))
    if (!git) return ''
    const status = await git.run(
      [
        'status',
        '--porcelain=v1',
        '-z',
        '--no-renames',
        '--ignore-submodules=all',
        '--untracked-files=normal',
        '--',
        path,
      ],
      16384,
    )
    if (!status.length) return 'Git 未发现变更'
    const xy = status.toString('utf8', 0, 2)
    if (xy === '??') return 'Git 未跟踪'
    const flags = [xy[0] !== ' ' && '已暂存', xy[1] !== ' ' && '未暂存'].filter(Boolean)
    return 'Git ' + flags.join('、')
  } catch {
    return 'Git 状态无法核验'
  }
}
