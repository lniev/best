// Kimi's ACP stream can report a Grep call as "read" throughout the call.
// Only inspect the tool label, never a file's contents or a command's output.
export function isSearchTitle(title: string) {
  return /^(?:Searching for\s+|(?:Grep|Glob)(?:$|[:\s])|使用工具 · (?:Grep|Glob)$|搜索(?:内容|文件|关键词)?(?:$|[：:\s]))/i.test(title.trim())
}
