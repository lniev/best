import { z } from 'zod';
import { codeGuidePositionSchema } from './code-guide.js';

const projectId = z.uuidv4().lowercase();
const component = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (name) => name !== '.' && name !== '..' && !/[\p{Cc}\p{Cf}\\/]/u.test(name),
  );
const path = z
  .string()
  .min(1)
  .max(1024)
  .refine((name) =>
    name.split('/').every((part) => component.safeParse(part).success),
  );
const position = z.int().positive().max(2147483647);
const pageId = z.uuidv4().lowercase();
export const chatLinkRequestSchema = z.strictObject({
  op: z.enum(['inspect', 'open']),
  projectId,
  taskId: projectId.optional(),
  href: z.string().min(1).max(4096).regex(/^[^\p{Cc}\p{Cf}\p{Cs}]+$/u),
});
export type ChatLinkRequest = z.infer<typeof chatLinkRequestSchema>;

const previewImage = z.string().regex(/^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,[a-zA-Z0-9+/]+={0,2}$/);
export const taskImageRequestSchema = z.strictObject({ taskId: projectId });
export const taskImageSchema = z.strictObject({
  path,
  thumbnail: previewImage.max(256 * 1024).optional(),
  bytes: z.int().nonnegative(),
});
export type TaskImage = z.infer<typeof taskImageSchema>;
export const chatLinkResultSchema = z.strictObject({
  kind: z.enum(['image', 'document', 'code', 'folder', 'app']),
  path,
  line: position.optional(),
  column: position.optional(),
  bytes: z.int().nonnegative().optional(),
  pages: z.int().positive().optional(),
  inline: z.boolean().optional(),
  thumbnail: previewImage.max(256 * 1024).optional(),
  image: previewImage.max(12 * 1024 * 1024).optional(),
});
export type ChatLinkResult = z.infer<typeof chatLinkResultSchema>;
const stage = z.enum(['staged', 'unstaged', 'untracked']);
const target = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('file'),
    path,
    line: position.optional(),
    column: position.optional(),
  }),
  z.strictObject({ kind: z.literal('folder'), path }),
  z.strictObject({ kind: z.literal('diff'), path, stage }),
  z.strictObject({
    kind: z.literal('change'),
    path,
    taskId: z.uuidv4(),
    changeId: z.uuidv4(),
  }),
]);
// Only references and dimensions are durable. In particular no draft, file
// content, terminal data or authorization can be restored from the tab strip.
export const workbenchLayoutSchema = z.strictObject({
  tabs: z
    .array(
      z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('cloud'), conversationId: z.uuid() }),
        z.strictObject({
          kind: z.literal('local'),
          conversationId: z.uuidv4(),
        }),
        z.strictObject({ kind: z.literal('preview'), projectId, target }),
      ]),
    )
    .max(40),
  side: z.enum(['info', 'progress', 'files', 'changes', 'browser', 'hidden']),
  width: z.int().min(280).max(720),
  height: z.int().min(120).max(640),
  // Sidebar grouping only. A cloud conversation never inherits a directory grant.
  cloudProjects: z.record(z.uuid(), projectId).optional(),
  // Optional for older desktops. Each workspace saves references, never live processes or URLs.
  toolGroups: z.array(z.strictObject({
    projectId: projectId.nullable(),
    open: z.boolean(),
    ratio: z.int().min(200).max(800),
    active: z.int().min(0).max(39),
    split: z.int().min(0).max(39).optional(),
    tools: z.array(z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('preview'), target }),
      z.strictObject({ kind: z.enum(['home','files','changes','info','progress']) }),
      z.strictObject({ kind: z.literal('browser'), restoreId: pageId.optional() }),
      z.strictObject({ kind: z.literal('side'), conversationId: z.uuidv4().lowercase() }),
      z.strictObject({
        kind: z.literal('guide'),
        taskId: z.uuidv4().lowercase(),
        guideId: z.uuidv4().lowercase(),
        position: codeGuidePositionSchema,
      }),
    ])).max(40),
  })).max(101).refine(groups =>
    groups.reduce((count, group) => count + group.tools.length, 0) <= 40 &&
    new Set(groups.map(g => g.projectId)).size === groups.length
  ).optional(),
});
export type WorkbenchLayout = z.infer<typeof workbenchLayoutSchema>;

// Adapted from Orca 1.4.214 src/shared/git/branch-switch-target.ts (MIT).
// Git also validates the ref in the host before any mutation.
const ref = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[^\p{Cc}\p{Cf}\p{Cs}]+$/u);
export const branchNameSchema = ref
  .max(255)
  .refine(
    (name) =>
      name !== '@' &&
      name !== 'HEAD' &&
      !name.startsWith('-') &&
      !name.endsWith('.') &&
      !/[\s~^:?*[\\]/.test(name) &&
      !name.includes('..') &&
      !name.includes('@{') &&
      !name
        .split('/')
        .some(
          (part) => !part || part.startsWith('.') || part.endsWith('.lock'),
        ),
  );
export const branchQuerySchema = z.strictObject({ projectId });
export const branchCommandSchema = z.strictObject({
  op: z.enum(['createBranch', 'switchBranch', 'createWorktree']),
  projectId,
  branch: branchNameSchema,
});
export const branchListSchema = z.strictObject({
  current: ref.optional(),
  branches: z
    .array(z.strictObject({ name: ref, checkedOut: z.boolean() }))
    .max(5000),
  dirty: z.boolean(),
  linked: z.boolean(),
});
export type BranchList = z.infer<typeof branchListSchema>;
export type BranchCommand = z.infer<typeof branchCommandSchema>;

export const gitCommandSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('stage'), projectId, path }),
  z.strictObject({ op: z.literal('unstage'), projectId, path }),
  z.strictObject({
    op: z.literal('commit'),
    projectId,
    message: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .refine(
        (text) => !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(text.replace(/[\t\n]/g, '')),
      ),
  }),
  z.strictObject({
    op: z.literal('merge'),
    projectId,
    branch: branchNameSchema,
  }),
  z.strictObject({ op: z.literal('abortMerge'), projectId }),
  z.strictObject({
    op: z.literal('resolve'),
    projectId,
    path,
    choice: z.enum(['ours', 'theirs', 'manual']),
  }),
  z.strictObject({ op: z.literal('recycle'), projectId }),
]);
export type GitCommand = z.infer<typeof gitCommandSchema>;

export const editorReadSchema = z.strictObject({ projectId, path });
export const editorDocumentSchema = z.strictObject({
  content: z.string().max(512 * 1024),
  version: z.string().regex(/^[a-f0-9]{64}$/),
});
export const editorSaveSchema = editorReadSchema.extend(
  editorDocumentSchema.shape,
);
export type EditorRead = z.infer<typeof editorReadSchema>;
export type EditorDocument = z.infer<typeof editorDocumentSchema>;
export type EditorSave = z.infer<typeof editorSaveSchema>;

export const reviewRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('search'),
    projectId,
    query: z.string().max(256),
  }),
  z.strictObject({
    op: z.literal('tree'),
    projectId,
    path: z.union([z.literal(''), path]),
  }),
  z.strictObject({ op: z.literal('file'), projectId, path }),
  z.strictObject({ op: z.literal('status'), projectId }),
  z.strictObject({ op: z.literal('diff'), projectId, path, stage }),
]);

const gitChange = z.strictObject({
  path,
  stage,
  previousPath: path.optional(),
  status: z.enum([
    'added',
    'modified',
    'deleted',
    'renamed',
    'untracked',
    'conflict',
  ]),
  additions: z.int().nonnegative().optional(),
  deletions: z.int().nonnegative().optional(),
});
export const reviewResultSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('search'),
    entries: z
      .array(z.strictObject({ kind: z.enum(['file', 'directory']), path }))
      .max(40),
  }),
  z.strictObject({
    op: z.literal('tree'),
    entries: z
      .array(
        z.strictObject({
          name: component,
          kind: z.enum(['file', 'directory']),
        }),
      )
      .max(2000),
    truncated: z.boolean(),
  }),
  z.strictObject({
    op: z.literal('file'),
    content: z.string().max(512 * 1024),
  }),
  z.strictObject({
    op: z.literal('status'),
    git: z.boolean(),
    branch: z.string().max(1024).optional(),
    merging: z.boolean().optional(),
    conflicts: z.int().nonnegative().optional(),
    files: z.array(gitChange).max(2000),
    truncated: z.boolean(),
  }),
  z.strictObject({ op: z.literal('diff'), patch: z.string().max(1024 * 1024) }),
]);

// Sent only by the desktop shell. Navigation and the page's session belong to the main process.
const pixel = z.int().min(0).max(65536);
const browserProxyRuleSchema = z.strictObject({
  host: z.string().min(1).max(300),
  mode: z.enum(['direct', 'manual']),
  server: z.string().max(300),
});
const browserProxySchema = z.strictObject({
  mode: z.enum(['system', 'direct', 'manual']),
  server: z.string().max(300),
  rules: z.array(browserProxyRuleSchema).max(64).optional(),
});
const libraryEntrySchema = z.strictObject({
  url: z.string().min(1).max(8192),
  title: z.string().max(1024),
  at: z.int().nonnegative().max(8640000000000000),
});
const libraryDownloadSchema = z.strictObject({
  id: z.string().min(1).max(128),
  name: z.string().max(1024),
  received: z.int().nonnegative(),
  total: z.int().nonnegative(),
  status: z.enum(['progress', 'completed', 'cancelled', 'failed']),
});
const browserLibrarySchema = z.strictObject({
  proxy: browserProxySchema,
  history: z.array(libraryEntrySchema).max(200),
  bookmarks: z.array(libraryEntrySchema).max(200),
  downloads: z.array(libraryDownloadSchema).max(100),
});
const extensionId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9][a-z0-9._@-]*$/i);
const extensionName = z.string().max(256).regex(/^[^\p{Cc}\p{Cf}\p{Cs}]*$/u);
const extensionVersion = z.string().max(64).regex(/^[^\p{Cc}\p{Cf}\p{Cs}]*$/u);
const extensionError = z.string().max(512).regex(/^[^\p{Cc}\p{Cf}\p{Cs}]*$/u);
const extensionPermission = z
  .string()
  .min(1)
  .max(2048)
  .regex(/^[^\p{Cc}\p{Cf}\p{Cs}]+$/u);
const extensionSchema = z.strictObject({
  id: extensionId,
  name: extensionName,
  version: extensionVersion,
  enabled: z.boolean(),
  permissions: z.array(extensionPermission).max(200),
  source: z.enum(['local', 'store', 'imported']),
  popup: z.boolean(),
  error: extensionError.optional(),
});
const plainText = (max: number) =>
  z.string().max(max).regex(/^[^\p{Cc}\p{Cf}\p{Cs}]*$/u);
const browserDiagnosticsSchema = z.strictObject({
  logs: z.array(z.strictObject({
    at: z.int().nonnegative().max(8640000000000000),
    level: z.enum(['info', 'warn', 'error', 'debug']),
    text: plainText(1200),
    source: plainText(512),
  })).max(200),
  requests: z.array(z.strictObject({
    at: z.int().nonnegative().max(8640000000000000),
    method: plainText(32),
    url: plainText(2048),
    status: z.int().min(0).max(999),
    ms: z.int().nonnegative(),
    type: plainText(64),
    error: plainText(256).optional(),
  })).max(200),
});
const browserServiceSchema = z.strictObject({
  url: plainText(2048),
  source: z.enum(['process', 'terminal']),
});
const feedbackImage = z
  .string()
  .max(3 * 1024 * 1024)
  .regex(/^data:image\/jpeg;base64,[a-zA-Z0-9+/]+={0,2}$/);
const browserFeedbackSchema = z.strictObject({
  id: z.uuid(),
  selector: plainText(512),
  description: z.string().max(8000),
  url: plainText(2048),
  image: feedbackImage.optional(),
});
export const browserScopeSchema = z.union([projectId, z.literal('cloud')]);
export const externalBrowserIdSchema = z.enum(['default', 'chrome', 'edge', 'safari', 'brave', 'firefox']);
export type ExternalBrowserId = z.infer<typeof externalBrowserIdSchema>;
const browserProfileIdSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
const browserProfileSchema = z.strictObject({
  id: browserProfileIdSchema,
  name: z.string().trim().min(1).max(40),
  createdAt: z.int().nonnegative(),
});
export type BrowserProfile = z.infer<typeof browserProfileSchema>;
const browserSavedPasswordSchema = z.strictObject({
  id: z.uuid(),
  origin: z.string().min(1).max(2048),
  username: z.string().max(1024),
  createdAt: z.int().nonnegative(),
  updatedAt: z.int().nonnegative(),
});
export type BrowserSavedPassword = z.infer<typeof browserSavedPasswordSchema>;
const browserDataImportKindSchema = z.enum(['history', 'passwords', 'extensions']);
export const browserCookieFamilySchema = z.enum([
  'chrome', 'edge', 'arc', 'brave', 'chromium', 'vivaldi', 'firefox', 'safari',
]);
export type BrowserCookieFamily = z.infer<typeof browserCookieFamilySchema>;
const browserCookieSourceRefSchema = z.strictObject({
  family: browserCookieFamilySchema,
  profile: z.string().min(1).max(256),
});
export type BrowserCookieSourceRef = z.infer<typeof browserCookieSourceRefSchema>;
const browserDataImportResultSchema = z.strictObject({
  source: browserCookieSourceRefSchema,
  historyCount: z.int().nonnegative(),
  passwordCount: z.int().nonnegative(),
  extensionCount: z.int().nonnegative(),
  skipped: z.int().nonnegative(),
  warnings: z.array(plainText(512)).max(20),
});
export type BrowserDataImportResult = z.infer<typeof browserDataImportResultSchema>;
const browserCookieSourceSchema = z.strictObject({
  family: browserCookieFamilySchema,
  label: z.string().max(100),
  profiles: z.array(z.strictObject({
    id: z.string().min(1).max(256),
    name: z.string().max(256),
  })).max(100),
  selectedProfile: z.string().max(256).optional(),
  // A disabled entry identifies an installed app only. It cannot name a profile.
  unavailable: z.enum(['permission-denied', 'no-profile', 'read-failed']).optional(),
}).refine((source) => !source.unavailable ||
  (source.profiles.length === 0 && source.selectedProfile === undefined));
export type BrowserCookieSource = z.infer<typeof browserCookieSourceSchema>;
const browserCookieSiteSchema = z.strictObject({
  site: z.string().min(1).max(255),
  cookies: z.int().nonnegative().max(1000000),
});
export type BrowserCookieSite = z.infer<typeof browserCookieSiteSchema>;
const cookieImportWarningSchema = z.strictObject({
  code: z.enum([
    'app-bound-encryption', 'undecryptable', 'keyring-unavailable',
    'partition-skipped', 'write-rejected', 'google-cookies-skipped',
  ]),
  count: z.int().nonnegative().max(1000000),
});
export type BrowserCookieImportWarning = z.infer<typeof cookieImportWarningSchema>;
const cookieSites = z.array(z.string().min(1).max(255)).max(5000);
const cookieScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('page'), site: z.string().min(1).max(255) }),
  z.strictObject({ kind: z.literal('chosen'), sites: cookieSites.min(1).max(200) }),
  z.strictObject({ kind: z.literal('all') }),
]);
const cookieDestination = {
  pageId: pageId.optional(), profileId: browserProfileIdSchema,
  scope: cookieScopeSchema, operationId: z.uuidv4(),
};
const browserCookieImportSummarySchema = z.strictObject({
  importedCookies: z.int().nonnegative().max(1000000),
  skippedCookies: z.int().nonnegative().max(1000000),
  domains: cookieSites,
  warnings: z.array(cookieImportWarningSchema).max(20),
  refresh: z.strictObject({
    refreshedSites: cookieSites,
    upToDateSites: cookieSites,
    keptChangedSites: cookieSites,
    missingSites: cookieSites,
    failedSites: cookieSites,
    confirmationId: z.uuidv4().optional(),
  }).optional(),
});
export type BrowserCookieImportSummary = z.infer<typeof browserCookieImportSummarySchema>;
const browserCookieImportStatusSchema = z.strictObject({
  source: z.strictObject({
    family: browserCookieFamilySchema,
    label: z.string().max(100),
    profile: z.string().max(256),
    profileName: z.string().max(256),
  }),
  siteCount: z.int().nonnegative().max(5000),
  lastImportAt: z.int().nonnegative().max(8640000000000000),
  lastRefreshedAt: z.int().nonnegative().max(8640000000000000).optional(),
});
export type BrowserCookieImportStatus = z.infer<typeof browserCookieImportStatusSchema>;
export const sidebarBrowserCommandSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('detachTab'), pageId, projectId: projectId.optional(), fromDrag: z.literal(true).optional(),
  }),
  z.strictObject({ op: z.literal('browserChoices'), pageId }),
  z.strictObject({
    op: z.literal('openInBrowser'), pageId, browser: externalBrowserIdSchema,
    expectedUrl: z.string().min(1).max(8192), remember: z.boolean().optional(),
  }),
  z.strictObject({
    op: z.literal('forgetBrowser'), pageId, expectedUrl: z.string().min(1).max(8192),
  }),
  z.strictObject({
    op: z.literal('navigate'), pageId: pageId.optional(), url: z.string().min(1).max(8192),
    privateMode: z.boolean().optional(),
  }),
  z.strictObject({
    op: z.literal('bounds'), pageId: pageId.optional(), x: pixel, y: pixel, width: pixel.min(1), height: pixel.min(1),
    projectId: projectId.optional(), primary: z.boolean().optional(),
  }),
  z.strictObject({
    op: z.enum(['back', 'forward', 'reload', 'hardReload', 'stop', 'close', 'pick','cancelPick']),
    pageId: pageId.optional(),
  }),
  z.strictObject({
    op: z.literal('zoom'), pageId: pageId.optional(), direction: z.enum(['in', 'out', 'reset']),
  }),
  z.strictObject({ op: z.literal('hide'), pageId: pageId.optional(), covered: z.literal(true).optional() }),
  // Requests a one-shot frame of the currently visible guest before it is hidden. Never cached.
  z.strictObject({ op: z.literal('coverFrame'), pageId }),
  z.strictObject({ op: z.literal('takeover'), pageId }),
  z.strictObject({ op: z.literal('mountAgentTab'), pageId, projectId: browserScopeSchema }),
  z.strictObject({ op: z.literal('shareBrowser'), pageId, enabled:z.boolean() }),
  z.strictObject({ op:z.literal('browserScope'), scope: browserScopeSchema, pageId:z.never().optional() }),
  z.strictObject({
    op: z.literal('state'), pageId: pageId.optional(),
    privateMode: z.boolean().optional(), restoreId: pageId.optional(),
  }),
  z.strictObject({ op: z.literal('dispose'), pageId }),
  z.strictObject({ op: z.literal('library'), pageId: pageId.optional() }),
  z.strictObject({ op: z.literal('browserProfiles'), pageId: pageId.optional() }),
  z.strictObject({
    op: z.literal('createBrowserProfile'), name: z.string().trim().min(1).max(40),
    pageId: pageId.optional(),
  }),
  z.strictObject({
    op: z.literal('switchBrowserProfile'), profileId: browserProfileIdSchema,
    pageId: pageId.optional(),
  }),
  z.strictObject({
    op: z.literal('removeBrowserProfile'), profileId: browserProfileIdSchema,
    pageId: pageId.optional(),
  }),
  z.strictObject({ op: z.literal('browserPasswords'), pageId: pageId.optional() }),
  z.strictObject({
    op: z.literal('revealBrowserPassword'), id: z.uuid(),
    pageId: pageId.optional(),
  }),
  z.strictObject({
    op: z.literal('removeBrowserPassword'), id: z.uuid(),
    pageId: pageId.optional(),
  }),
  z.strictObject({ op: z.literal('clearBrowserPasswords'), pageId: pageId.optional() }),
  z.strictObject({
    op: z.literal('importBrowserData'), source: browserCookieSourceRefSchema,
    kinds: z.array(browserDataImportKindSchema).min(1).max(3),
    pageId: pageId.optional(),
  }),
  z.strictObject({
    op: z.literal('configure'), pageId: pageId.optional(), proxy: browserProxySchema,
  }),
  z.strictObject({ op: z.literal('clearHistory'), pageId: pageId.optional() }),
  z.strictObject({ op: z.literal('clearSiteData'), pageId: pageId.optional() }),
  z.strictObject({ op: z.literal('clearCookies'), pageId: pageId.optional() }),
  z.strictObject({ op: z.literal('clearGoogleCookies'), pageId: pageId.optional() }),
  z.strictObject({ op: z.literal('cookieImportStatus'), pageId: pageId.optional() }),
  z.strictObject({ op: z.literal('cookieSources'), pageId: pageId.optional() }),
  z.strictObject({ op: z.literal('cookieSourceSites'), pageId: pageId.optional(), source: browserCookieSourceRefSchema }),
  z.strictObject({
    op: z.literal('cookieImport'), ...cookieDestination, source: browserCookieSourceRefSchema,
  }),
  z.strictObject({ op: z.literal('cookieImportFile'), ...cookieDestination }),
  z.strictObject({ op: z.literal('cookieImportCancel'), pageId: pageId.optional(), operationId: z.uuidv4() }),
  z.strictObject({ op: z.literal('cookieRefresh'), pageId: pageId.optional(), confirmationId: z.uuidv4().optional() }),
  z.strictObject({
    op: z.literal('download'), pageId: pageId.optional(),
    id: z.string().min(1).max(128), action: z.enum(['cancel', 'show', 'remove']),
  }),
  z.strictObject({ op: z.literal('bookmark'), pageId }),
  z.strictObject({
    op: z.literal('removeBookmark'), pageId: pageId.optional(),
    url: z.string().min(1).max(8192),
  }),
  z.strictObject({ op: z.literal('devTools'), pageId }),
  z.strictObject({ op: z.literal('extensions'), pageId: pageId.optional() }),
  z.strictObject({
    op: z.literal('installExtension'),
    storeUrl: z.string().min(1).max(4096).optional(),
    pageId: pageId.optional(),
  }),
  z.strictObject({
    op: z.literal('manageExtension'),
    extensionId,
    action: z.enum(['enable', 'disable', 'remove', 'popup']),
    pageId: pageId.optional(),
  }),
  z.strictObject({ op: z.literal('diagnostics'), pageId }),
  z.strictObject({ op: z.literal('clearDiagnostics'), pageId }),
  z.strictObject({ op: z.literal('services'), projectId, pageId: pageId.optional() }),
  z.strictObject({
    op: z.literal('find'), pageId, query: plainText(256), forward: z.boolean(), next: z.boolean(),
  }),
  z.strictObject({ op: z.literal('feedback'), pageId }),
  z.strictObject({ op: z.literal('cancelFeedback'), pageId }),
  z.strictObject({ op: z.literal('verifyFeedback'), pageId, id: z.uuid() }),
  z.strictObject({
    op: z.literal('prepareReview'),
    pageId: z.uuid(), id: z.uuid(), taskId: z.uuid(), projectId: z.uuid(), conversationId: z.uuid(),
    expected: z.string().max(300),
  }),
  z.strictObject({
    op: z.literal('openLink'), action: z.enum(['window', 'external', 'save']),
    projectId: browserScopeSchema.optional(),
    url: z.string().min(1).max(8192), pageId: z.never().optional(),
  }),
]);
export const sidebarBrowserStateSchema = z.strictObject({
  pageId: pageId.optional(),
  picking: z.boolean().optional(),
  pickedText: z.string().max(2000).optional(),
  shortcut: z.enum(['new', 'close', 'address', 'find', 'reopen', 'reload', 'history']).optional(),
  url: z.string().max(8192),
  title: z.string().max(1024),
  loading: z.boolean(),
  zoom: z.number().min(0.25).max(5).optional(),
  canGoBack: z.boolean(),
  canGoForward: z.boolean(),
  error: z.string().max(512).optional(),
  privateMode: z.boolean().optional(),
  errorCode: z.string().min(1).max(128).optional(),
  library: browserLibrarySchema.optional(),
  browserChoices: z.strictObject({
    origin: z.string().min(1).max(8192),
    available: z.array(z.strictObject({ id: externalBrowserIdSchema, name: plainText(64) })).max(6),
    preferred: externalBrowserIdSchema.optional(),
  }).optional(),
  extensions: z.array(extensionSchema).max(50).optional(),
  // One-shot JPEG data URL returned only by the coverFrame reply. Not cached or pushed.
  coverFrame: z.string().max(4 * 1024 * 1024).startsWith('data:image/jpeg;base64,').optional(),
  diagnostics: browserDiagnosticsSchema.optional(),
  services: z.array(browserServiceSchema).max(16).optional(),
  findResult: z.strictObject({
    index: z.int().nonnegative(),
    total: z.int().nonnegative(),
  }).optional(),
  feedbackPicking: z.boolean().optional(),
  feedback: browserFeedbackSchema.optional(),
  feedbackResult: z.strictObject({
    description: z.string().max(8000),
    image: feedbackImage.optional(),
  }).optional(),
  cookieImport: browserCookieImportStatusSchema.nullable().optional(),
  cookieSite: z.string().min(1).max(255).optional(),
  cookieSources: z.array(browserCookieSourceSchema).max(20).optional(),
  cookieSourceSites: z.strictObject({
    source: browserCookieSourceRefSchema,
    sites: z.array(browserCookieSiteSchema).max(5000),
  }).optional(),
  cookieImportResult: browserCookieImportSummarySchema.optional(),
  loginHint: z.strictObject({
    origin: z.string().min(1).max(2048),
    site: z.string().min(1).max(255),
  }).optional(),
  browserProfiles: z.array(browserProfileSchema).max(12).optional(),
  browserProfileId: browserProfileIdSchema.optional(),
  browserPasswords: z.array(browserSavedPasswordSchema).max(2000).optional(),
  browserPasswordReveal: z.strictObject({
    id: z.uuid(), password: z.string().max(2048),
  }).optional(),
  browserDataImportResult: browserDataImportResultSchema.optional(),
  // One-shot requests from the main process. The renderer owns the tool strip.
  agentTab: z.strictObject({ op: z.enum(['open','switch','close']), projectId:browserScopeSchema, pageId }).optional(),
  tabWindow: z.strictObject({
    op: z.enum(['detached', 'dock', 'closed', 'dragStart', 'dragEnd', 'settings']),
    pageId, projectId: browserScopeSchema, privateMode: z.literal(true).optional(),
    title: z.string().max(1024).optional(),
    intent: z.enum(['quote', 'review', 'share']).optional(),
  }).optional(),
  sharedBrowser: z.strictObject({ phase:z.enum(['off','connecting','online','error']), name:z.string().max(80).optional() }).optional(),
  agentActive: z.boolean().optional(),
  popupPageId: z.uuidv4().optional(),
  popupClosed: z.boolean().optional(),
  notice: plainText(512).optional(),
});
export type SidebarBrowserCommand = z.infer<typeof sidebarBrowserCommandSchema>;
export type SidebarBrowserState = z.infer<typeof sidebarBrowserStateSchema>;

export const browserStepSchema = z.strictObject({
  op: z.enum([
    'read', 'click', 'fill', 'verify', 'screenshot',
    'inspect', 'scroll', 'wait', 'navigate', 'diagnostics',
    'tabs', 'open', 'switch', 'close', 'back', 'forward', 'reload',
    'ax', 'frames', 'hover', 'drag', 'doubleClick', 'rightClick', 'press',
    'select', 'upload', 'download', 'network', 'response', 'dialog', 'highlight',
    'js', 'changes', 'record', 'replay', 'report', 'help',
  ]),
  ref: z.string().min(1).max(64).optional(),
  toRef: z.string().min(1).max(64).optional(),
  label: z.string().trim().min(1).max(160).optional(),
  tab: pageId.optional(),
  frame: z.string().min(1).max(80).optional(),
  text: z.string().max(2000).optional(),
  condition: z.enum(['text','visible','hidden','load','idle']).optional(),
  timeout: z.int().min(100).max(15000).optional(),
  x: z.int().min(0).max(32767).optional(),
  y: z.int().min(0).max(32767).optional(),
  width: z.int().min(1).max(16384).optional(),
  height: z.int().min(1).max(16384).optional(),
  full: z.boolean().optional(),
  save: z.boolean().optional(),
});
export type BrowserStep = z.infer<typeof browserStepSchema>;
// A single, bounded invocation. Keep form plans out of nested steps.
const formOptions = {
  fields: z.record(z.string().min(1).max(160), z.string().max(2000))
    .refine(v => Object.keys(v).length > 0 && Object.keys(v).length <= 24)
    .optional(),
  submit: z.string().trim().min(1).max(160).optional(),
  waitFor: z.string().trim().min(1).max(500).optional(),
};
export const browserActionSchema = browserStepSchema.extend({
  ...formOptions,
  op: z.enum([...browserStepSchema.shape.op.options, 'batch', 'form', 'import']),
  steps: z.array(browserStepSchema).min(1).max(8).optional(),
});
export type BrowserAction = z.infer<typeof browserActionSchema>;

// Cloud callers receive no local path, file, raw protocol or OS delegation.
const pairedStep = browserStepSchema.omit({ save: true }).extend({
  op: browserStepSchema.shape.op.exclude(['upload', 'download']),
});
export const remoteBrowserActionSchema = pairedStep.extend({
  ...formOptions,
  op: z.enum([...pairedStep.shape.op.options, 'batch', 'form']),
  steps: z.array(pairedStep).min(1).max(8).optional(),
});
export type RemoteBrowserAction = z.infer<typeof remoteBrowserActionSchema>;


const terminalId = z.uuidv4().lowercase();
const terminalOwnerId = z.uuidv4().lowercase();
// Ownership is created by Main, never supplied by a terminal query or MCP tool.
export const terminalOwnerSchema = z.strictObject({
  kind: z.enum(['conversation', 'draft']),
  id: terminalOwnerId,
});
export type TerminalOwner = z.infer<typeof terminalOwnerSchema>;
const terminalTitle = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[^\p{Cc}\p{Cf}\p{Cs}]+$/u);
const size = { cols: z.int().min(2).max(600), rows: z.int().min(1).max(300) };
export const terminalCommandSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('start'),
    projectId,
    // Omit for the project's bottom terminal. Each tab owns a stable session ID.
    sessionId: z.uuidv4().lowercase().optional(),
    owner: terminalOwnerSchema.optional(),
    title: terminalTitle.optional(),
    ...size,
  }),
  z.strictObject({ op: z.literal('activate'), projectId, terminalId }),
  z.strictObject({
    op: z.literal('input'),
    projectId,
    terminalId,
    data: z.string().min(1).max(16384),
  }),
  z.strictObject({ op: z.literal('resize'), projectId, terminalId, ...size }),
  z.strictObject({ op: z.literal('stop'), projectId, terminalId }),
]);
export const terminalResultSchema = z.strictObject({ terminalId });
const terminalPort = z.int().min(1).max(65535);
export const threadTerminalInfoSchema = z.strictObject({
  terminalId,
  title: terminalTitle,
  active: z.boolean(),
  cwd: z.string().min(1).max(4096).optional(),
  command: z.string().min(1).max(4096).optional(),
  state: z.enum(['idle', 'running', 'unknown']),
  ports: z.array(terminalPort).max(64),
  serviceIds: z.array(z.string().min(1).max(128)).max(100).optional(),
});
export type ThreadTerminalInfo = z.infer<typeof threadTerminalInfoSchema>;
export const threadTerminalInputSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('list') }),
  z.strictObject({
    op: z.literal('read'),
    terminalId: terminalId.optional(),
    lines: z.int().min(1).max(500).optional(),
  }),
]);
export type ThreadTerminalInput = z.infer<typeof threadTerminalInputSchema>;
export const threadTerminalResultSchema = z.union([
  z.strictObject({ terminals: z.array(threadTerminalInfoSchema).max(64) }),
  z.strictObject({
    terminal: threadTerminalInfoSchema,
    output: z.string().max(16000),
    truncated: z.boolean(),
  }),
]);
export type ThreadTerminalResult = z.infer<typeof threadTerminalResultSchema>;
export const terminalEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('data'),
    projectId,
    terminalId,
    data: z.string().max(65536),
  }),
  z.strictObject({
    kind: z.literal('exit'),
    projectId,
    terminalId,
    exitCode: z.int(),
  }),
]);
export type ReviewRequest = z.infer<typeof reviewRequestSchema>;
export type ReviewResult = z.infer<typeof reviewResultSchema>;
export type GitChange = z.infer<typeof gitChange>;
export type TerminalCommand = z.infer<typeof terminalCommandSchema>;
export type TerminalEvent = z.infer<typeof terminalEventSchema>;
export type TerminalResult = z.infer<typeof terminalResultSchema>;
