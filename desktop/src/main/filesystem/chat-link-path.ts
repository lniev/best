import { basename, dirname, isAbsolute, relative } from 'node:path'
import { requireTool } from '../projects/access'
import { reviewable } from './explorer'

// Adapted from Orca 1.4.214 shared/file-links/file-link-location.ts,
// file-uri-path.ts and native-chat/file-access/native-chat-href-routing.ts
// (MIT, desktop/third-party/orca-LICENSE.txt). Positions are one-based.
function parsePosition(digits: string | undefined) {
  const position = Number(digits)
  return Number.isSafeInteger(position) && position > 0 && position <= 2147483647 ? position : undefined
}

function parseLineColumn(lineDigits?: string, columnDigits?: string) {
  const line = parsePosition(lineDigits)
  const column = line && parsePosition(columnDigits)
  return { ...(line && { line }), ...(column && { column }) }
}

function parseFileLinkLocation(value: string) {
  const match = /^(.*?)(?::(\d+))?(?::(\d+))?$/.exec(value)
  if (!match?.[1]) return
  return { pathText: match[1], ...parseLineColumn(match[2], match[3]) }
}

function decode(value: string) {
  // A literal percent is legal in filenames. Never decode a second time.
  return decodeURIComponent(value.replace(/%(?![0-9A-Fa-f]{2})/g, '%25'))
}

const invalid = '请打开当前项目中的普通文件或目录'

export function chatLinkPath(root: string, href: string) {
  // Reject authority, traversal and encoded separators before any URL or
  // path normalization can hide them. Only a local file: URI has a host.
  const hash = href.indexOf('#')
  const pathText = hash < 0 ? href : href.slice(0, hash)
  const fragment = hash < 0 ? '' : decode(href.slice(hash + 1))
  const anchor = /^(?:l|line-?)(\d+)(?:c(\d+))?(?:-l?\d+(?:c\d+)?)?$/i.exec(fragment)
  requireTool(!/[?\\]|%(?:2f|5c)/i.test(pathText), invalid)
  const source = pathText.replace(/^(?:file:(?:\/\/(?:localhost)?)?|sandbox:)(?=\/)/i, '')
  const decoded = decode(source)
  requireTool(!decoded.includes('//') && !/[\p{Cc}\p{Cf}\p{Cs}\\]/u.test(decoded), invalid)
  requireTool(!/^(?:javascript|vbscript|data|http|https|mailto|file|blob|sandbox):/i.test(decoded), invalid)
  const parsed = parseFileLinkLocation(decoded)
  requireTool(parsed, invalid)
  // A fragment takes precedence over a :line:column suffix, including ranges.
  const { pathText: name, ...suffix } = parsed
  const position = anchor ? parseLineColumn(anchor[1], anchor[2]) : suffix
  const clean = name.replace(/^\.\/|\/$/g, '')
  requireTool(!clean.split('/').some(part => part === '..' || part === '.'), invalid)
  const absolute = clean.replace(/^\/(?=tmp\/|var\/)/, '/private/')
  const installed = ['/Applications', '/System/Applications'].includes(dirname(absolute))
    && /\.app$/i.test(absolute)
  const path = installed ? basename(absolute) : isAbsolute(absolute) ? relative(root, absolute) : absolute
  requireTool(reviewable(path) && !path.split('/').slice(0, -1).some(part => /\.app$/i.test(part)), invalid)
  return { path, position, installed: installed ? absolute : undefined }
}
