import { unlinkSync } from 'node:fs'

export function removeSessionCookieFiles(file: string): void {
  const failures: unknown[] = []
  for (const path of [`${file}.bak`, file]) {
    try {
      unlinkSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failures.push(error)
    }
  }
  if (failures.length) throw new AggregateError(failures, '未能清除已保存的浏览器会话，请重试。')
}
