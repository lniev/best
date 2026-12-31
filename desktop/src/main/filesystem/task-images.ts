import { isAbsolute, relative } from 'node:path'
import type { LocalTask } from '@best/contracts'
import { outputImages } from '../../shared/image-outputs'
import { reviewable } from './explorer'

export function imageRequest(task: LocalTask) {
  return (
    task.agentId !== 'best-local' &&
    !task.compact &&
    /logo|图标|图片|配图|插图|插画|海报|画一|出图|渲染|\.(?:svg|png|webp|jpe?g)\b/i.test(task.prompt)
  )
}

const image = /\.(?:png|jpe?g|webp|gif|svg)$/i
const writeLabel =
  /^(?:(?:writing|wrote|written|creating|created|editing|edited|saving|saved|write|create|edit|save)\s+|(?:写入|新建|已修改文件|生成|已保存)\s*(?:·\s*)?)/i
const outputLabel =
  /(?:已生成|生成了|已输出|已保存|已写入|保存到|输出目录|生成目录|已创建|\b(?:generated|saved|output|created|written)\b)/i
const stemName = /^(?:[a-z\d]+(?:[-_][a-z\d]+)+|logo|icon)$/i
const maxPaths = 24

// Candidates only. The host still has to verify the live grant, file identity,
// type, size and provenance before reading a candidate or exposing any bytes.
function projectPath(root: string, raw: string) {
  if (!raw || raw.length > 4096 || /%(?:2f|5c)/i.test(raw)) return
  let name = raw.replace(/^(?:file:(?:\/\/(?:localhost)?)?|sandbox:)(?=\/)/i, '')
  try {
    name = decodeURIComponent(name.replace(/%(?![\da-f]{2})/gi, '%25'))
  } catch {
    return
  }
  if (!name || name.startsWith('//') || /[?*#\\:\p{Cc}\p{Cf}\p{Cs}]/u.test(name)) return
  name = name.replace(/^\.\//, '').replace(/\/$/, '')
  if (
    name
      .replace(/^\//, '')
      .split('/')
      .some((part) => !part || part === '.' || part === '..')
  )
    return
  if (isAbsolute(name)) {
    if (root.startsWith('/private/')) name = name.replace(/^\/(?=tmp\/|var\/)/, '/private/')
    name = relative(root, name)
  }
  const safe = name.startsWith('.temp/') ? name.slice(6) : name
  return name.length <= 1024 && reviewable(safe) ? name : undefined
}

export function imageOutputPath(root: string, value: string) {
  const path = projectPath(root, value)
  return path && image.test(path) ? path : undefined
}

// Adapted from Orca 1.4.214 native-chat-generated-image-answers.ts
// (MIT, desktop/third-party/orca-LICENSE.txt). Deduplicate within one turn,
// suppress already-rendered Markdown, and never use a command's input images.
export function taskImagePaths(task: LocalTask, root: string): string[] {
  const paths = new Set<string>()
  const shown = new Set<string>()
  const undone = new Set<string>()
  const add = (name: string) => {
    const path = projectPath(root, name)
    if (path && image.test(path) && paths.size < maxPaths) paths.add(path)
  }
  for (const path of task.imageOutputs ?? []) add(path)
  for (const change of task.changes) {
    const path = projectPath(root, change.path)
    if (!path || !image.test(path)) continue
    if (change.undone) undone.add(path)
    else if (paths.size < maxPaths) paths.add(path)
  }
  const failed = new Set(
    task.events.flatMap(({ activity }) =>
      activity && (activity.state === 'failed' || activity.state === 'cancelled') ? [activity.id] : [],
    ),
  )
  for (const { kind, text, activity } of task.events) {
    if (kind !== 'file' || (activity && failed.has(activity.id))) continue
    const line = text.trim()
    if (!writeLabel.test(line) && (activity?.action !== 'edit' || /\s/.test(line))) continue
    for (const part of line.replace(writeLabel, '').split('、'))
      add(part.trim().replace(/^[`'"]|[`'"]$/g, ''))
  }

  const answer = task.events
    .filter((event) => event.kind === 'answer')
    .map((event) => event.text)
    .join('')
  const dirs = new Set<string>()
  const names = new Set<string>()
  let fence = ''
  for (const row of answer.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(row)?.[1]
    if (marker) {
      if (!fence) fence = marker
      else if (marker.startsWith(fence)) fence = ''
      continue
    }
    if (fence) continue
    const plain = row.replace(
      /!?\[[^[\]\n]*\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+"[^"]*")?\s*\)/g,
      (_match: string, quoted: string, bare: string) => {
        const path = projectPath(root, (quoted ?? bare).split('#')[0])
        if (path && image.test(path)) {
          if (path.startsWith('.temp/') || /\.svg$/i.test(path)) add((quoted ?? bare).split('#')[0])
          else shown.add(path)
        }
        return ' '
      },
    )
    const output = outputLabel.test(plain)
    for (const token of plain.split(/[\s`*'"<>()[\]{}，。！？、：；（）【】“”‘’,;|]+/u)) {
      if (!token) continue
      if (image.test(token) && (token.includes('.temp/') || output)) add(token)
      if (token.endsWith('/') && dirs.size < 4) {
        const path = projectPath(root, token)
        if (path && (path.startsWith('.temp/') || output)) dirs.add(path)
      }
      if (names.size < maxPaths && stemName.test(token.replace(image, ''))) names.add(token)
    }
  }
  for (const dir of dirs) {
    for (const name of names) add(dir + '/' + (image.test(name) ? name : name + '.png'))
  }

  // A legacy browser capture can also be named by a file event. Filter after
  // collecting all candidates, before looking for companion PNG/SVG files.
  const candidates = outputImages(task, [...paths])
  const result = new Set<string>()
  function include(path: string) {
    if (result.size < maxPaths && !shown.has(path) && !undone.has(path)) result.add(path)
  }
  for (const path of candidates) include(path)
  for (const path of candidates) {
    if (undone.has(path) || shown.has(path)) continue
    if (/\.svg$/i.test(path)) include(path.slice(0, -4) + '.png')
    if (/\.png$/i.test(path)) include(path.slice(0, -4) + '.svg')
  }
  return [...result]
}
