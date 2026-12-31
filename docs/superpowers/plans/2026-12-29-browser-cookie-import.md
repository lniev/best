# Best 浏览器 Cookie 导入与刷新 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 Best 当前账号的内置浏览器手动导入本机 Chrome、Edge、Arc、Firefox、Safari 的站点登录 Cookie，并能在之后从同一来源刷新，同时避免覆盖用户已在 Best 中更新的登录状态。

**Architecture:** 主进程按浏览器来源读取并快照 Cookie 数据库，按平台解密、校验和按站点过滤；通过目标分区的隐藏 `WebContentsView` + CDP 写入 Electron 会话。导入记录只保存来源和 Cookie 指纹，按账号 scope 落盘；刷新时比对当前会话指纹，默认保留用户在 Best 中已修改的站点。渲染进程只拿来源摘要、数量、站点和警告码。

**Tech Stack:** Electron 45 / React / TypeScript / Zod / `node:sqlite` / `tldts` / CDP via `webContents.debugger`。

**Spec:** [docs/design/23-browser-cookie-import.md](../../design/23-browser-cookie-import.md)

## Global Constraints

- 一期只实现 macOS；浏览器注册表保留平台扩展点，不把 macOS 路径写进业务逻辑。
- 只导入 Cookie；不导入密码、浏览历史、扩展，不提供后台监听/定时同步。
- 导入目标固定为当前账号的 `ordinaryPartition(account)`；无痕页隐藏入口，主进程拒绝无痕页发起。
- 不把 Cookie 明文写入 renderer state、日志、错误消息或导入记录；记录只保存 value 的 SHA-256 截断摘要。
- 所有源路径、profile 目录和浏览器 family 由主进程 allowlist 解析；renderer 只传 family + profile 标识。
- 导入/刷新/清除必须按目标分区串行化；账号切换、清除站点数据或浏览器销毁后，旧操作不得继续写入。
- 测试命令统一在仓库根执行：`pnpm --filter desktop exec vitest run <test>`；改契约后先执行 `pnpm --filter @best/contracts run build`。
- 不把现有 `SidebarBrowserState` 的 `library` 持久结构改成 Cookie 导入记录；导入记录单独按账号文件存储。

## Review Focus

- 源浏览器打开并正在写 WAL 时，复制到一半的数据库必须被拒绝或重试，不能把半份 Cookie 当成成功导入。
- Chrome/Edge 使用 `v20` 应用绑定加密或 Keychain 拒绝访问时，必须产生明确警告/错误，不能静默显示“导入成功”。
- 写入时必须保留 host-only（省略 CDP `domain`）与 `partitionKey`；不能把 host-only 扩成域 Cookie，也不能丢掉 CHIPS。
- 用户在 Best 内重新登录后执行刷新，默认必须保留其在 Best 中已更改的站点；只有 `includeChanged` 才覆盖。
- `clearSiteData` 与导入/刷新并发，或账号 session 被销毁时，旧任务不能写回或把刷新记录当成新的来源。
- 导入的无过期时间 Cookie 只保证本次运行有效；界面和文档不得暗示退出应用后仍会保留。

---

## Task 1: 契约、领域类型与 Cookie 纯规则

**Files:**
- Modify: `packages/contracts/src/agent/workbench.ts`
- Create: `desktop/src/main/browser/cookie-import/types.ts`
- Create: `desktop/src/main/browser/cookie-import/plan.ts`
- Test: `desktop/test/unit/main/browser/cookie-import/plan.spec.ts`
- Test: `packages/contracts/test/unit/agent/workbench.spec.js`

**Interfaces:**
- Produces:
```ts
export type BrowserFamily =
  | "chrome" | "edge" | "arc" | "brave" | "chromium" | "vivaldi"
  | "firefox" | "safari";
export type CookieSourceRef = { family: BrowserFamily; profile: string };
export type CookieSource = {
  family: BrowserFamily; label: string;
  profiles: { id: string; name: string }[];
  selectedProfile?: string;
};
export type CookieSite = { site: string; cookies: number };
export type SameSite = "unspecified" | "no_restriction" | "lax" | "strict";
export type PartitionKey = { topLevelSite: string; hasCrossSiteAncestor: boolean };
export type SourceCookie = {
  name: string; value: string; domain: string; hostOnly: boolean;
  path: string; secure: boolean; httpOnly: boolean; sameSite: SameSite;
  expirationDate?: number; partitionKey?: PartitionKey;
  priority?: "Low" | "Medium" | "High";
};
export type CookieImportWarning =
  | { code: "app-bound-encryption"; count: number }
  | { code: "undecryptable"; count: number }
  | { code: "keyring-unavailable"; count: number }
  | { code: "partition-skipped"; count: number }
  | { code: "write-rejected"; count: number }
  | { code: "google-cookies-skipped"; count: number };
export type CookieImportSummary = {
  importedCookies: number; skippedCookies: number; domains: string[];
  warnings: CookieImportWarning[];
  refresh?: { refreshedSites: string[]; upToDateSites: string[]; keptChangedSites: string[] };
};
export type CookieImportStatus = {
  source: { family: BrowserFamily; label: string; profile: string; profileName: string };
  siteCount: number; lastImportAt: number; lastRefreshedAt?: number;
};
export type CookieImportErrorCode =
  | "browser-not-found" | "profile-not-found" | "database-not-found" | "database-copy-failed"
  | "database-changed" | "permission-denied" | "safari-full-disk-access"
  | "keychain-denied" | "blocked" | "no-refresh-source" | "not-authorized";
export class CookieImportError extends Error {
  constructor(readonly code: CookieImportErrorCode, message: string);
}
export function cookieSlot(cookie: SourceCookie): string;
export function planCookieWrites(cookies: SourceCookie[], nowSeconds: number): {
  writes: SourceCookie[];
  skipped: { expired: number; invalid: number; googleIntegrity: number; invalidHost: number };
};
```
- Contract ops added to `sidebarBrowserCommandSchema`:
  `cookieImportStatus`, `cookieSources`, `cookieSourceSites` (`{ source: CookieSourceRef }`), `cookieImport` (`{ source: CookieSourceRef; sites?: string[] }`), `cookieRefresh` (`{ includeChanged?: boolean }`).
- `sidebarBrowserStateSchema` adds optional `cookieImport`, `cookieSources`, `cookieSourceSites`, `cookieImportResult`.

- [ ] **Step 1: Write failing tests** in `plan.spec.ts` covering: expired cookies skipped while session cookies kept; empty/invalid names/values and unsafe domains skipped; `__Host-` requires Secure + path `/` + host-only; `__Host-`/`__Secure-` rules; Google integrity names (`SIDCC`, `__Secure-1PSIDCC`, `__Secure-3PSIDCC`, `__Secure-STRP`, `AEC`) skipped only for `google.com` and subdomains; duplicate cookie slots collapse to one write; and in `workbench.spec.js` valid/invalid command payloads for the five new ops.
- [ ] **Step 2: Run the tests and confirm they fail** with `pnpm --filter desktop exec vitest run test/unit/main/browser/cookie-import/plan.spec.ts` and `pnpm --filter @best/contracts run test`.
- [ ] **Step 3: Implement types and schema additions.** `plan.ts` must apply filters in a deterministic order and return counts; `cookieSlot` identity is `[name, canonicalDomain, path || "/", hostOnly, partitionKey ?? null]` serialized. Keep `sameSite` normalization in the source readers; do not convert it in the plan filter.
- [ ] **Step 4: Rebuild contracts and re-run the tests** with `pnpm --filter @best/contracts run build` then the two commands from Step 2; both pass.
- [ ] **Step 5: Commit** the contract, types, plan and tests.

## Task 2: 浏览器来源发现与站点归一化

**Files:**
- Create: `desktop/src/main/browser/cookie-import/sources.ts`
- Create: `desktop/src/main/browser/cookie-import/sites.ts`
- Create: `desktop/src/main/browser/cookie-import/snapshot.ts`
- Modify: `desktop/package.json` (add `tldts`)
- Test: `desktop/test/unit/main/browser/cookie-import/sources.spec.ts`
- Test: `desktop/test/unit/main/browser/cookie-import/sites.spec.ts`
- Test: `desktop/test/unit/main/browser/cookie-import/snapshot.spec.ts`

**Consumes:** `BrowserFamily`, `CookieSource`, `CookieSourceRef`, `CookieSite` from Task 1.
- Produces:
```ts
export function detectCookieSources(options?: {
  platform?: NodeJS.Platform; home?: string; env?: NodeJS.ProcessEnv;
}): Promise<CookieSource[]>;
export async function listCookieSourceSites(
  ref: CookieSourceRef,
  options?: { platform?: NodeJS.Platform; home?: string; env?: NodeJS.ProcessEnv },
): Promise<CookieSite[]>;
export function siteOfHost(host: string): string | null;
export function cookieMatchesSites(cookie: SourceCookie, sites: ReadonlySet<string>): boolean;
export function snapshotSqlite(file: string, extra?: string[]): { databasePath: string; cleanup(): void };
```

- [ ] **Step 1: Write failing tests** using temporary home directories: Chrome/Edge profile discovery from `Local State` `profile.info_cache` + `Network/Cookies`; invalid profile dirs (`..`, `/`, NUL) filtered; duplicate display names disambiguated; default profile selection follows `last_active_profiles`/`last_used`; Firefox `profiles.ini` discovery; Safari path detection; `siteOfHost("www.example.co.uk") === "example.co.uk"`, private suffix/IP/localhost behavior; `listCookieSourceSites` counts only unexpired cookies; site scope matches subdomains and excludes other registrable domains; `snapshotSqlite` copies `-wal`, retries when the stat changes, and cleans its temp directory on success/failure.
- [ ] **Step 2: Run tests** `pnpm --filter desktop exec vitest run test/unit/main/browser/cookie-import/sources.spec.ts test/unit/main/browser/cookie-import/sites.spec.ts test/unit/main/browser/cookie-import/snapshot.spec.ts` and confirm failure.
- [ ] **Step 3: Implement** the registry for Chrome, Edge, Arc, Brave, Chromium, Vivaldi, Firefox, Safari (macOS paths + Keychain service/account fields); add `tldts` and use `getDomain` with private domains allowed, with IP/localhost special cases. `listCookieSourceSites` reads only host/expiry fields without decryption and uses `snapshotSqlite`. `snapshotSqlite` copies the DB + sidecars to a temp directory, compares dev/ino/size/mtime/ctime before and after, retries up to 5 times, opens read-only with `DatabaseSync`, sets `PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;`, disables attach, and always exposes `cleanup()`.
- [ ] **Step 4: Run tests again** and make them pass.
- [ ] **Step 5: Commit**.

## Task 3: Chromium Cookie 解密和读取

**Files:**
- Create: `desktop/src/main/browser/cookie-import/decrypt.ts`
- Create: `desktop/src/main/browser/cookie-import/chromium.ts`
- Test: `desktop/test/unit/main/browser/cookie-import/decrypt.spec.ts`
- Test: `desktop/test/unit/main/browser/cookie-import/chromium.spec.ts`

**Consumes:** `CookieSourceRef`, `SourceCookie`, `CookieImportWarning`; `sources.ts` registry.
- Produces:
```ts
export type SourceRead = { cookies: SourceCookie[]; warnings: CookieImportWarning[] };
export type ChromiumKey = {
  mode: "aes-128-cbc" | "aes-256-gcm";
  keysByVersion: Record<string, Buffer>;
  hostVerifiedKeysByVersion?: Record<string, Buffer>;
  portalKeys?: Buffer[];
};
export function getMacChromiumKey(service: string, account: string): Promise<ChromiumKey | null>;
export function decryptChromiumValue(
  encrypted: Buffer, key: ChromiumKey, host: string, schemaVersion: number | null,
): string | null;
export async function readChromiumCookies(ref: CookieSourceRef, options?: {
  platform?: NodeJS.Platform; home?: string; now?: () => number;
  getKey?: (service: string, account: string) => Promise<ChromiumKey | null>;
}): Promise<SourceRead>;
```

- [ ] **Step 1: Write failing tests.** Build a temp `Cookies` SQLite DB with `node:sqlite` and columns for value, encrypted_value, expires_utc, samesite, partition columns; include plaintext, AES-128-CBC `v10` (known key/PBKDF2 vector), expired, `v20` (must warn `app-bound-encryption`, never return plaintext), missing-key cases, and schema v24 host-hash prefix cases. `decrypt.spec.ts` checks empty/garbage input returns `null`.
- [ ] **Step 2: Run tests** `pnpm --filter desktop exec vitest run test/unit/main/browser/cookie-import/decrypt.spec.ts test/unit/main/browser/cookie-import/chromium.spec.ts`; confirm failure.
- [ ] **Step 3: Implement.** `decrypt.ts` implements macOS `security find-generic-password -s <service> -a <account> -w`, PBKDF2-SHA1 (`saltysalt`, 1003 iterations, 16 bytes), AES-128-CBC with 16-space IV and PKCS#7 validation; treat `v20` as app-bound, skip. `chromium.ts` uses `snapshotSqlite` from Task 2, converts Chromium expiry (1601 microseconds), sameSite 0/1/2 mapping, partition columns and host-only; returns warnings rather than throwing for per-row failures.
- [ ] **Step 4: Run tests again** and make them pass.
- [ ] **Step 5: Commit**.

## Task 4: Firefox 与 Safari 读取

**Files:**
- Create: `desktop/src/main/browser/cookie-import/firefox.ts`
- Create: `desktop/src/main/browser/cookie-import/safari.ts`
- Test: `desktop/test/unit/main/browser/cookie-import/firefox.spec.ts`
- Test: `desktop/test/unit/main/browser/cookie-import/safari.spec.ts`

**Consumes:** `SourceRead`, `SourceCookie`, `snapshotSqlite`.
- Produces:
```ts
export async function readFirefoxCookies(ref: CookieSourceRef, options?: {
  home?: string; now?: () => number;
}): Promise<SourceRead>;
export async function readSafariCookies(options?: {
  home?: string; now?: () => number;
}): Promise<SourceRead>;
export function parseBinaryCookies(buffer: Buffer): SourceCookie[];
```

- [ ] **Step 1: Write failing tests.** Firefox fixture DB/Cookie rows cover expiry in seconds vs milliseconds by `user_version`, `isSecure`/`isHttpOnly`/`sameSite`, and isolated `originAttributes` being skipped. Safari synthetic binary-cookie fixture covers names/values/domain/path/secure/httpOnly/sameSite/expiry and malformed buffers returning an empty list. Permission failures throw `CookieImportError` with `permission-denied`/`safari-full-disk-access` codes from Task 1.
- [ ] **Step 2: Run tests** `pnpm --filter desktop exec vitest run test/unit/main/browser/cookie-import/firefox.spec.ts test/unit/main/browser/cookie-import/safari.spec.ts`; confirm failure.
- [ ] **Step 3: Implement.** Firefox uses `snapshotSqlite` on `cookies.sqlite`, skips isolated contexts, does not parse `sessionstore` in Phase 1. Safari parses binary cookies for both container and legacy paths. Both return `SourceCookie[]` and warnings; expired rows may be left for the Task 1 plan filter.
- [ ] **Step 4: Run tests again** and make them pass.
- [ ] **Step 5: Commit**.

## Task 5: CDP CookieJar 写入器

**Files:**
- Create: `desktop/src/main/browser/cookie-import/writer.ts`
- Test: `desktop/test/unit/main/browser/cookie-import/writer.spec.ts`

**Consumes:** `SourceCookie`, `PartitionKey`, `CookieImportWarning`.
- Produces:
```ts
export type JarCookie = SourceCookie & { session?: boolean };
export interface CookieJar {
  readAll(): Promise<JarCookie[]>;
  write(cookies: SourceCookie[]): Promise<{ written: number; rejected: number }>;
  remove(cookies: { name: string; domain: string; path: string; partitionKey?: PartitionKey }[]): Promise<void>;
  flush(): Promise<void>;
  dispose(): Promise<void>;
}
export function toCdpCookie(cookie: SourceCookie): Record<string, unknown>;
export function fromCdpCookie(cookie: Record<string, unknown>): JarCookie | null;
export function createCookieJar(session: Session, signal?: AbortSignal): Promise<CookieJar>;
export async function writePlannedCookies(jar: CookieJar, cookies: SourceCookie[]): Promise<{ written: number; rejected: number }>;
```

- [ ] **Step 1: Write failing tests** for `toCdpCookie`: host-only omits `domain`; domain cookie includes it; `partitionKey` is copied; `sameSite` maps `strict`→`Strict`, `no_restriction`→`None`, `lax`→`Lax`; no `expirationDate` leaves session cookie; priority copied; empty/expired not written. Fake `CookieJar` verifies chunked writes and per-cookie fallback on batch rejection, and `writePlannedCookies` never deletes outside the plan.
- [ ] **Step 2: Run test** `pnpm --filter desktop exec vitest run test/unit/main/browser/cookie-import/writer.spec.ts`; confirm failure.
- [ ] **Step 3: Implement.** `createCookieJar` constructs an offscreen `WebContentsView` with `restrictedPreferences(session)` (no preload/node integration), attaches `webContents.debugger` at protocol 1.3, uses `Network.setCookies` in batches, falls back to individual `Network.setCookie` on failure, verifies with `Network.getAllCookies`, deletes shadowing same-name cookies only within the allowed plan, flushes with `session.cookies.flushStore()`, and always detaches/destroys. Register the view if the partition policy requires ownership for its navigation; no navigation should be needed.
- [ ] **Step 4: Run test again** and make it pass; also add a mocked-Electron test if the existing browser tests can exercise attach/dispose.
- [ ] **Step 5: Commit**.

## Task 6: 导入记录、指纹与刷新差异

**Files:**
- Create: `desktop/src/main/browser/cookie-import/records.ts`
- Test: `desktop/test/unit/main/browser/cookie-import/records.spec.ts`

**Consumes:** `BrowserFamily`, `CookieSourceRef`, `CookieImportStatus`, `JarCookie`.
- Produces:
```ts
export type CookieFingerprint = {
  name: string; domain: string; path: string; hostOnly: boolean;
  valueHash: string; expires?: number; httpOnly?: boolean;
};
export type CookieImportRecord = {
  version: 1;
  source: { family: BrowserFamily; profile: string; name: string };
  fullImportAt: number | null; lastRefreshedAt?: number;
  sites: Record<string, { importedAt: number; cookies: CookieFingerprint[] }>;
};
export function fingerprintCookie(cookie: SourceCookie | JarCookie): CookieFingerprint;
export function changedSites(record: CookieImportRecord, current: JarCookie[], nowSeconds: number): string[];
export function createCookieRecordStore(file: string): {
  generation(): number;
  read(): Promise<CookieImportRecord | null>;
  write(record: CookieImportRecord): Promise<void>;
  forget(): Promise<void>;
};
```

- [ ] **Step 1: Write failing tests** for: value hash is `sha256(value).base64url().slice(0,16)`; record JSON contains no original value; file mode is `0600`; atomic write replaces the file and corrupt records are ignored; `forget` increments generation; `changedSites` detects value change, missing cookie, new host-only cookie, but not unchanged cookies; generated timestamps use injected now.
- [ ] **Step 2: Run test** `pnpm --filter desktop exec vitest run test/unit/main/browser/cookie-import/records.spec.ts`; confirm failure.
- [ ] **Step 3: Implement**. Validate disk JSON with a Zod schema, load in a tolerant way (invalid -> `null`), write temp + `rename`, `chmod 0600` where supported, and never store `value` plaintext. Use canonical cookie identity (name/domain/path/hostOnly/partitionKey) for comparison.
- [ ] **Step 4: Run test again** and make it pass.
- [ ] **Step 5: Commit**.

## Task 7: 主进程导入服务与浏览器命令接入

**Files:**
- Create: `desktop/src/main/browser/cookie-import/service.ts`
- Modify: `desktop/src/main/browser/index.ts`
- Modify: `desktop/src/main/browser/partition.ts` (export account scope helper)
- Test: `desktop/test/unit/main/browser/cookie-import/service.spec.ts`
- Test: `desktop/test/unit/main/browser/index.spec.ts`

**Consumes:** all previous tasks.
- Produces:
```ts
export type CookieImportOutcome =
  | { ok: true; summary: CookieImportSummary; status: CookieImportStatus }
  | { ok: false; code: CookieImportErrorCode; message: string };
export type CookieImportService = {
  sources(): Promise<CookieSource[]>;
  sites(ref: CookieSourceRef): Promise<CookieSite[]>;
  status(): Promise<CookieImportStatus | null>;
  import(request: { source: CookieSourceRef; sites?: string[] }): Promise<CookieImportOutcome>;
  refresh(options: { includeChanged?: boolean }): Promise<CookieImportOutcome>;
  forget(): Promise<void>;
  dispose(): void;
};
export function createCookieImportService(options: {
  partition: string; session: Session; recordFile: string;
  now?: () => number;
  detect?: typeof detectCookieSources;
  read?: (ref: CookieSourceRef) => Promise<SourceRead>;
  listSites?: (ref: CookieSourceRef) => Promise<CookieSite[]>;
  createJar?: (signal: AbortSignal) => Promise<CookieJar>;
}): CookieImportService;
```
- [ ] **Step 1: Write failing tests** for service using fakes: import only selected sites; `sites` omitted means all sites; plan filters are applied before writing; `refresh` returns `refreshedSites` and `upToDateSites`; sites changed in Best are in `keptChangedSites` and are not written unless `includeChanged`; missing source -> error code; concurrent import/refresh are serialized; `forget` clears status and invalidates an in-flight operation; jar failures become `write-rejected` warnings, not thrown cookie details. Add `index.spec.ts` cases for the five new commands returning `cookieImportResult`/`cookieImport`/`cookieSources`/`cookieSourceSites`, `COOKIE_IMPORT_ERROR` on failure, and `clearSiteData` calling `imports.forget()`.
- [ ] **Step 2: Run tests** `pnpm --filter desktop exec vitest run test/unit/main/browser/cookie-import/service.spec.ts` and the main browser spec; confirm failure.
- [ ] **Step 3: Implement.** Instantiate one service per `createSidebarBrowser` for the `ordinary` partition; record file name is `browser-cookie-imports-<ordinary account scope>.json` under `app.getPath("userData")`. Main `request` handles the five new ops before `pageFor`; return one-shot fields via `empty`+`pageId`; do not create a page for import. `createSidebarBrowser.dispose()` disposes service. In the `clearSiteData` result path call `forget()` only after the clear succeeds. Map service failures to `errorCode: "COOKIE_IMPORT_ERROR"` and a safe message; never include cookie values/paths beyond approved display fields.
- [ ] **Step 4: Run tests again** and make them pass.
- [ ] **Step 5: Commit**.

## Task 8: 渲染层菜单、导入弹窗与设置页

**Files:**
- Modify: `desktop/src/renderer/src/workbench/browser-menu.tsx`
- Modify: `desktop/src/renderer/src/workbench/sidebar-browser.tsx`
- Modify: `desktop/src/renderer/src/workbench/sidebar-browser.module.css`
- Create: `desktop/src/renderer/src/workbench/cookie-import-dialog.tsx`
- Create: `desktop/src/renderer/src/workbench/cookie-import-dialog.module.css`
- Modify: `desktop/src/renderer/src/workbench/browser-settings.tsx`
- Modify: `desktop/src/renderer/src/workbench/browser-settings.module.css`
- Test: `desktop/test/unit/renderer/src/workbench/browser-menu.spec.tsx`
- Test: `desktop/test/unit/renderer/src/workbench/cookie-import-dialog.spec.tsx`

**Consumes:** contract state fields and ops from Task 1/Task 7.
- Produces:
```ts
// BrowserMenu props additions
cookieImport?: CookieImportStatus | null;
cookieBusy?: boolean;
onImportCookies(): void;
onRefreshCookies(): void;

// cookie-import-dialog.tsx
export function CookieImportDialog(props: {
  bridge: LocalAgentBridge;
  pageSite: string | null;
  onClose(): void;
  onImported(result: CookieImportSummary): void;
  onReload(): void;
}): ReactNode;
```
- [ ] **Step 1: Write failing renderer tests** in `browser-menu.spec.tsx`: normal menu shows `导入浏览器 Cookie…`; when `cookieImport` is present it shows `从 <label>（<profileName>）刷新`; `cookieBusy` disables/spins refresh; private mode hides both; existing menu items remain. Add dialog SSR tests for title/cancel/import buttons and site-scope labels from static initial state.
- [ ] **Step 2: Run tests** `pnpm --filter desktop exec vitest run test/unit/renderer/src/workbench/browser-menu.spec.tsx test/unit/renderer/src/workbench/cookie-import-dialog.spec.tsx`; confirm failure.
- [ ] **Step 3: Implement.** Add menu items at the top (before page tools), new `CookieImportDialog` with source/profile select, site scope (`所有网站`/`当前网站` only when available/`选择…` with search + counts + max 200 + SSO hint), warning copy, result summary/warnings and reload. Wire `SidebarBrowser` to fetch `cookieImportStatus` on active non-private page, open the dialog, trigger `cookieImport`/`cookieRefresh`, update status state, and show notice/errors. Add a settings section in `browser-settings.tsx` showing source summary and import/refresh buttons, reusing the same dialog logic. Ensure modal has `role="dialog"` so existing overlay logic hides the native guest, and Esc/outside behavior is correct.
- [ ] **Step 4: Run tests again** and make them pass; run desktop typecheck after the renderer changes.
- [ ] **Step 5: Commit**.

## Task 9: 文档、验收与最终检查

**Files:**
- Modify: `desktop/README.md` (侧栏浏览器 section)
- Optionally update: `docs/design/23-browser-cookie-import.md` if implementation changes decisions.

- [ ] **Step 1: Document** import/refresh behavior, supported macOS browsers, site scope, the hostOnly/partitioned/CDP detail, where records live, clearing behavior, and the session-cookie limitation.
- [ ] **Step 2: Run** `pnpm --filter @best/contracts run build`, `pnpm --filter desktop run typecheck`, `pnpm --filter desktop run lint`, and the targeted tests from Tasks 1–8; then `pnpm --filter desktop run build`.
- [ ] **Step 3: Manual QA on macOS** with at least Chrome and Edge: no-browser case, multi-profile selection, all/current/chosen sites, search/count, import result warnings, menu refresh row, source browser/profile removed, refresh after logging out/in inside Best (changed site kept), includeChanged path, keychain allow/deny, Safari Full Disk Access allow/deny, Firefox isolated context skipped, cleared site data forgets record, private page hides import, account switch doesn't show other account record, app restart session-cookie expectation.
- [ ] **Step 4: Verify no secrets** in logs, renderer state, import record file, and error messages; verify temp copies are gone after both success and failure.
- [ ] **Step 5: Commit** documentation and final verification notes.

## Follow-ups (not part of this plan)

- Windows DPAPI / Linux keyring and portal key providers.
- Firefox `sessionstore` session-cookie reading.
- JSON Cookie 文件导入 fallback.
- Orca-style encrypted session-cookie snapshot and restart restore.
- Sign-in page import offer, agent-initiated import approval, per-profile import, remote/SSH hosts, team policy switch.
