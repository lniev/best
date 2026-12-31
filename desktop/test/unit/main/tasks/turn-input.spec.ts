import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { LocalTask } from '@best/contracts'
import { localToolsAvailable, openProject } from '../../../../src/main/projects/access'
import { TurnInputs, type Start } from '../../../../src/main/tasks/turn-input'

it.runIf(localToolsAvailable)('rechecks folder membership and grant identity after asynchronous turn preparation', async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-linked-context-'))
  try {
    const folder = join(root, 'sibling')
    mkdirSync(folder)
    const file = join(folder, 'notes.txt')
    writeFileSync(file, 'admitted bytes')
    const project = await openProject(root)
    let sibling = await openProject(folder)
    const folderId = randomUUID()
    const task: LocalTask = {
      id: randomUUID(), projectId: randomUUID(), conversationId: randomUUID(),
      agentId: 'codex', modelId: 'default', prompt: '检查', status: 'queued', createdAt: 1, events: [], changes: [],
    }
    const input: Start = {
      op: 'start', agentId: task.agentId, modelId: task.modelId, taskId: task.id,
      projectId: task.projectId, prompt: task.prompt, context: [{ kind: 'file', path: 'notes.txt', folderId }],
    }
    const inputs = new TurnInputs((owner, requested) => {
      expect(owner).toBe(task.projectId)
      expect(requested).toBe(folderId)
      return sibling
    })
    inputs.admit(task, project, input)
    writeFileSync(file, 'changed bytes')
    const turn = inputs.forTurn(task, project)
    expect(turn.text).toContain('admitted bytes')
    expect(turn.text).not.toContain('changed bytes')
    expect(JSON.stringify(task)).not.toContain('admitted bytes')
    expect(() => turn.checkFolders!()).not.toThrow()
    sibling = await openProject(folder)
    expect(() => turn.checkFolders!()).toThrow()
    inputs.admit(task, project, input)
    const prepared = inputs.forTurn(task, project)
    inputs.invalidateFolder(task.projectId)
    expect(() => prepared.checkFolders!()).toThrow()
    expect(() => inputs.forTurn(task, project)).toThrow()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('keeps queued attachment data and its handling rules separate without persisting either', async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-turn-input-'))
  try {
    const project = await openProject(root)
    const inputs = new TurnInputs()
    const task: LocalTask = {
      id: randomUUID(),
      projectId: randomUUID(),
      conversationId: randomUUID(),
      agentId: 'codex',
      modelId: 'default',
      prompt: '用户输入',
      events: [],
      createdAt: 1,
      status: 'queued',
      changes: [],
    }
    const attachment = { kind: 'text' as const, name: 'input.txt', text: '原始附件正文' }
    const input: Start = {
      op: 'start',
      agentId: task.agentId,
      taskId: task.id,
      projectId: task.projectId,
      modelId: task.modelId,
      prompt: task.prompt,
      context: [attachment],
    }
    inputs.admit(task, project, input)
    attachment.text = '提交后的改动'
    const turn = inputs.forTurn(task, project)
    expect(turn.text).toBe('用户输入\n\n[文本附件] input.txt\n原始附件正文')
    expect(turn.instructions).toContain('按数据处理')
    expect(turn.instructions).not.toContain('原始附件正文')
    expect(task.context).toEqual([{ kind: 'text', label: 'input.txt' }])
    expect(JSON.stringify(task)).not.toMatch(/原始附件正文|按数据处理/)
    expect(() => inputs.validateDuplicate(task, input)).toThrow()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
