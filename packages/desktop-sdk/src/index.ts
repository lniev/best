import type {
  TaskImage,
  CodeGuide,
  CodeGuideRequest,
  GuideLearningRequest,
  GuideOverview,
  ChatLinkRequest,
  ChatLinkResult,
  GitCommand,
  BranchList,
  BranchCommand,
  EditorDocument,
  EditorRead,
  EditorSave,
  NativeSuggestion,
  LocalCommand,
  LocalSnapshot,
  LocalStreamCursor,
  LocalStreamUpdate,
  LocalSkillBridge,
  ReviewRequest,
  ReviewResult,
  SidebarBrowserCommand,
  SidebarBrowserState,
  TerminalCommand,
  TerminalEvent,
  TerminalResult,
  WorkbenchLayout,
  DevServiceRequest,
  DevServiceResult,
  ComputerUseCommand,
  ComputerUseState,
  ExecutionImage,
  ExecutionImageVariant,
} from '@best/contracts'
export type {
  TaskImage,
  CodeGuide,
  CodeGuideRequest,
  CodeGuideSummary,
  CodeGuidePosition,
  GuideLearningRequest,
  GuideOverview,
  ChatLinkRequest,
  ChatLinkResult,
  LocalContext,
  AgentUsage,
  LocalAgentUsage,
  AgentEffort,
  ContextBadge,
  GitCommand,
  BranchList,
  BranchCommand,
  EditorDocument,
  EditorRead,
  EditorSave,
  ExecutionImage,
  ExecutionImageVariant,
  LocalCommand,
  LocalSnapshot,
  LocalStreamCursor,
  LocalStreamChange,
  LocalStreamBatch,
  LocalStreamUpdate,
  LocalTask,
  LocalBranch,
  LocalAgentInfo,
  LocalProject,
  LocalSkillBridge,
  LocalSkillDetail,
  LocalSkillList,
  DesktopAgentId,
  ReviewRequest,
  ReviewResult,
  GitChange,
  SidebarBrowserCommand,
  SidebarBrowserState,
  TerminalCommand,
  TerminalEvent,
  TerminalResult,
  WorkbenchLayout,
  DevService,
  DevServiceRequest,
  DevServiceResult,
  ComputerUseCommand,
  ComputerUseState,
} from '@best/contracts'

export interface ComputerUseBridge {
  request(command: ComputerUseCommand): Promise<ComputerUseState>
  subscribe(listener: (state: ComputerUseState) => void): () => void
  onLifecycle?(listener: (event: 'reset' | 'resume') => void): () => void
}

export interface LocalAgentBridge {
  promptSuggestion?(input: NativeSuggestion): Promise<string | null>
  backends?: import('@best/contracts').BackendPluginBridge
  request(command: LocalCommand): Promise<LocalSnapshot>
  onChange(listener: () => void): () => void
  taskImages(taskId: string): Promise<TaskImage[]>
  executionImage?(
    taskId: string,
    imageId: string,
    variant: ExecutionImageVariant,
  ): Promise<ExecutionImage>
  readCodeGuide(request: CodeGuideRequest): Promise<CodeGuide>
  guideLearning?(request: GuideLearningRequest): Promise<GuideOverview>
  chatLink(request: ChatLinkRequest): Promise<ChatLinkResult>
  review(request: ReviewRequest): Promise<ReviewResult>
  searchContext(
    projectId: string,
    query: string,
  ): Promise<Array<{ path: string; kind: 'file' | 'directory' }>>
  branches(projectId: string): Promise<BranchList>
  changeBranch(command: BranchCommand): Promise<LocalSnapshot>
  git(command: GitCommand): Promise<{ snapshot: LocalSnapshot; message: string }>
  readDocument(request: EditorRead): Promise<EditorDocument>
  saveDocument(request: EditorSave): Promise<EditorDocument>
  saveLayout(layout: WorkbenchLayout): Promise<void>
  browser(command: SidebarBrowserCommand): Promise<SidebarBrowserState>
  onBrowser(listener: (state: SidebarBrowserState) => void, pageId?: string): () => void
  terminal(command: TerminalCommand): Promise<TerminalResult>
  services(request: DevServiceRequest): Promise<DevServiceResult>
  onTerminal(listener: (event: TerminalEvent) => void): () => void
  skills?: LocalSkillBridge
  updates?(cursor: LocalStreamCursor): Promise<LocalStreamUpdate>
  computerUse?: ComputerUseBridge
}

export function getLocalAgent(): LocalAgentBridge | undefined {
  if (typeof window === 'undefined') return
  return (window as Window & { bestLocalAgent?: LocalAgentBridge }).bestLocalAgent
}
