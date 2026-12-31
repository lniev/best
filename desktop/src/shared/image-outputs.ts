import type { LocalTask } from '@best/contracts'

// The browser's default project copy is also archived as an execution image.
// Older tasks put both references into the transcript. Keep a standalone file
// when there is no archived view or the answer explicitly delivers that path.
const browserCapture = /^best-page-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.png$/

export function outputImages(task: LocalTask, paths: readonly string[] = task.imageOutputs ?? []): readonly string[] {
  if (!paths.some(path => browserCapture.test(path))) return paths
  if (!task.events.some(event => event.text === '查看图像' && !event.activity?.subagent && event.executionImageIds?.length))
    return paths

  const answer = task.events.filter(event => event.kind === 'answer').map(event => event.text).join('')
  return paths.filter(path => !browserCapture.test(path) || answer.includes(path))
}
