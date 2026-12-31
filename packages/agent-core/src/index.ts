import type { BrowserAction, LocalAgentInfo, LocalAgentUsage, LocalQuestion, LocalQuestionAnswer, LocalTask } from '@best/contracts'

export type AgentEventKind = LocalTask['events'][number]['kind']
export type AgentActivity = NonNullable<LocalTask['events'][number]['activity']>
// Transient hints for the host. These fields are never serialized as tool events.
// null means a missing file; an omitted side means the provider did not report it.
export type AgentFileEdit = {
  phase: 'start' | 'done' | 'failed'
  path: string
  id: string
  before?: string | null
  after?: string | null
  patch?: string
}
/** Ephemeral execution hints. A command is never proof that a file changed. */
export type AgentCommand = {
  id: string
  /** prepare may capture a before-image but never establishes execution. */
  phase: 'prepare' | 'start' | 'done' | 'failed' | 'cancelled'
  command?: string
  cwd?: string
  paths?: string[]
  startedAtMs?: number
}
/** Transient provider request. Never accept an approval scope from the renderer. */
export type AgentApproval = {
  kind: 'read' | 'command' | 'edit' | 'network' | 'tool' | 'model'
  tool: string
  id?: string
  target?: string
}
export type AgentMcp = {
  name: string
  url: string
  token: string
  /** Host-only fallback for clients that can read MCP instructions but have no system prompt. */
  setInstructions?(instructions: string): void
}
export interface AgentTurn {
  readonly task: Readonly<LocalTask>
  readonly root: string
  readonly input?: { text: string; images: string[] }
  /** Host-authored rules only. User data, history and skills remain in input. */
  readonly instructions?: string
  /** Withhold tool-specific instructions until ACP negotiates HTTP MCP. */
  readonly toolInstructions?: string
  /** Optional, transient handoff after the visible turn has finished. */
  readonly prediction?: {
    offer(sample: (signal: AbortSignal) => Promise<string | null>): Promise<void>
  }
  usage?(usage: LocalAgentUsage): void
  onSteer?(steer: ((text: string) => Promise<void>) | undefined): void
  readonly nativeId?: string
  /** Model requested on the preceding dispatched turn, excluding queue entries and compaction. */
  readonly previousModelId?: string
  readonly previousEffort?: string
  readonly previousFast?: boolean
  readonly model?: LocalAgentInfo['models'][number]
  readonly history: { role: 'user' | 'assistant'; content: string }[]
  readonly signal: AbortSignal
  /** Bound only by the desktop main process after the browser grants control to this turn. */
  readonly browser?: {
    execute(action: BrowserAction, requestSignal?: AbortSignal): Promise<string | { text: string; image: { data: string; mimeType: string } }>
    dispose?(): void
    mcp?: AgentMcp
  }
  /** Bound only by the desktop main process for this task's terminal service. */
  readonly terminalServicesMcp?: AgentMcp
  /** Bound only by the desktop main process for this turn's computer-use tools. */
  readonly computerUseMcp?: AgentMcp
  /** Bound only by the desktop main process for this turn's plugin tools service. */
  readonly pluginToolsMcp?: AgentMcp & {
    globalSkills?: true
    parentContext?: true
    codeGuide?: true
    pluginTools?: false
  }
  /** ACP can apply this instruction only when it actually injects the named server. */
  readonly visualAcceptance?: { readonly instructions: string; readonly serverName: string }
  active(): void
  bind(nativeId: string): void
  /** Main-only identity for the provider's journal. Never a renderer-supplied path. */
  bindCodexTurn?(turnId: string, rolloutPath?: string): void
  emit(kind: AgentEventKind, text: string, activity?: AgentActivity): void
  /** CLI initialization can overlap the host checkpoint. Wait only before sending the prompt. */
  readonly filesReady?: Promise<void>
  command?(event: AgentCommand): void
  fileEdit?(edit: AgentFileEdit): void
  /** Records raw base64 image data (without a data URL prefix) viewed during the turn. */
  recordImages?(images: ReadonlyArray<{ data: string; mimeType: string }>, source?: 'generated'): void
  /** Records an explicit file-view event for the given path. */
  recordImagePath?(path: string, source?: 'generated'): void
  turnDiff?(diff: string): void
  approve(title: string, detail: string, scope?: AgentApproval): Promise<boolean>
  /** A live clarification always needs an explicit response, regardless of tool grants. */
  askUser?(questions: LocalQuestion[], signal: AbortSignal): Promise<LocalQuestionAnswer[] | null>
}

// A single turn owns all provider resources until run settles. Its handle,
// never a renderer-supplied native id, is what can be resumed next time.
export interface AgentAdapter<T extends AgentTurn = AgentTurn> {
  info: LocalAgentInfo
  run(turn: T): Promise<void>
  models?(root: string, signal: AbortSignal, forModel?: string): Promise<LocalAgentInfo['models']>
}
