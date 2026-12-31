import type {
  TaskImage,
  CodeGuide,
  CodeGuideRequest,
  GuideLearningRequest,
  GuideOverview,
  ChatLinkRequest,
  ChatLinkResult,
  CloudProjectRequest,
  GitCommand,
  BranchList,
  BranchCommand,
  EditorDocument,
  EditorRead,
  EditorSave,
  NativeSuggestion,
  CodexThreadQuery,
  CodexThreadState,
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
  GeneratedImageAction,
} from '@best/contracts'
export type {
  TaskImage,
  CloudProjectRequest,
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
  GeneratedImageAction,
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
  /** Write the text chosen by a foreground copy action. No read access. */
  copyText?(text: string): Promise<void>
  /** A startup hint only. Never exposes a credential or grants account access. */
  startup?(): Promise<'offline' | 'local' | 'restore'>
  /** Open the isolated device profile when there is no Best session. */
  openLocal?(): Promise<boolean>
  promptSuggestion?(input: NativeSuggestion): Promise<string | null>
  codexThreadState?(input: CodexThreadQuery): Promise<CodexThreadState>
  backends?: import('@best/contracts').BackendPluginBridge
  request(command: LocalCommand): Promise<LocalSnapshot>
  onChange(listener: () => void): () => void
  taskImages(taskId: string): Promise<TaskImage[]>
  generatedImageAction?(input: GeneratedImageAction): Promise<boolean>
  recoverArtifacts?(taskId: string): Promise<void>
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
  projectFiles?(input: CloudProjectRequest): Promise<void>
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
