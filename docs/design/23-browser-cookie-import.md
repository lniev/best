# 23 浏览器 Cookie 导入与刷新

> **后续状态（2026-12-29）**：本文的“结论”“Best 现状”“实现决策”（尤其是“暂不做与后续项”）记录的是最初一期的设计背景，已被后续实现取代。当前已补上 Windows/Linux 来源与密钥、完整公共后缀表、Worker 扫描、取消、单独清理 Cookie/Google Cookie、Firefox sessionstore、会话 Cookie 加密恢复、Best 多浏览器配置、Chromium/Firefox 历史导入、Chromium 密码加密库、Chromium 扩展导入、登录页提示和 Agent 逐次授权导入。仍有限制：Firefox/Safari 密码和 Safari 历史未支持；扩展仅随主配置加载；Linux 暂不支持 KWallet/portal，Windows/Linux 解密代码已落地但尚无对应平台真机验证；团队策略、远程主机和更细阶段进度仍未实现。以 `desktop/README.md` 与当前代码为准。

## 当前授权、刷新与清除规则

- 从普通标签打开时预选当前网站及子域。设置页没有当前站点，默认不选。浏览器和文件导入命令都必须显式指定范围、目标配置和操作编号。主进程拒绝已关闭、无痕或配置与站点不符的页面。范围限制作用于写入，不代表底层来源仅读取所选网站。
- Agent 请求逐次单独审批。完全访问、会话授权和项目授权均不适用。接管、导航或 MCP 请求中断会取消待处理的请求。界面只取消对应编号的操作。已经开始写入时不可取消，等待实际结果，不承诺回滚。
- 同一目标配置同时只允许一次变更。覆盖确认只针对上次保留的站点和当时的数据，限时两分钟、单次有效。重新刷新、切换配置或清理后重新确认。缺失、写入失败、无变化和已更新分别统计。来源数据不完整时跳过该站点，保留本地登录状态，由用户决定是否清除。
- 清除前等待旧会话恢复结束，随后清除分区及本地快照和备份。部分清除使旧备份失效。删除配置成功前须完成分区、记录和恢复数据清理，失败时允许重试。重启按标签保存的配置恢复，旧数据按主配置，删除配置时清除关联标签记录。

## 结论

Best 需要让内置浏览器复用用户本机 Chrome、Edge 等浏览器中已经登录的站点。Orca 1.4.326 的做法是：**手动触发一次读取，把源浏览器 Cookie 数据库做一致性快照，按平台解密，按站点筛选校验后写入目标 Electron 会话，并把来源和 Cookie 指纹记下来用于下次“从某浏览器刷新”。** 它不是后台实时同步，也不监听浏览器数据库。

我们复用同样的主流程，但不照搬 Orca 的多浏览器配置、远程主机、团队策略和密码/历史/扩展导入：

- 目标会话是 Best 当前账号唯一的普通持久分区（`ordinaryPartition(account)`），无痕分区永不参与。
- 一期只做 macOS 和 Cookie；Best 当前桌面构建也只配置了 macOS 目标。
- 不把 Cookie 明文交给渲染进程，不写日志，不存导入记录；记录只保存 SHA-256 摘要。
- 用户手动触发，不增加 Agent 自动导入入口。
- Orca 另外实现了“会话级 Cookie（无过期时间）加密快照与重启恢复”。Best 目前没有这套机制，见文末「暂不做与后续项」。

## Orca 1.4.326 的实现

以下结论来自对本机 `/Applications/Orca.app` 的 `app.asar` 与 `app.asar.unpacked` 拆读。主要实现集中在：

- `out/main/chunks/main-lazy-browser-*.js`：导入协调、刷新、导入记录、CDP 写 Cookie。
- `out/main/chunks/packed-workers-*.js`：SQLite/二进制 Cookie 读取、平台与站点归一化、Firefox/Safari 解析。
- `out/main/chunks/node-workers-zod-light-*.js`：浏览器列表、路径、Keychain 名称和配置发现。
- `out/main/browser-cookie-source-sites-worker-entry.js`：按站点列出 Cookie 数量。

### 1. 支持的来源

检测通过已知目录和浏览器自己的配置完成，不读取注册表外的路径：

| 类型 | macOS 位置 | 说明 |
| --- | --- | --- |
| Chrome / Edge / Arc / Brave / Chromium / Vivaldi（以及 Comet、Helium） | `~/Library/Application Support/<browser root>` | 读取 `Local State` 的 `profile.info_cache` 得到配置目录和显示名；Cookie 在 `<profile>/Network/Cookies`，兼容旧的 `<profile>/Cookies` |
| Firefox | `~/Library/Application Support/Firefox` | 读取 `profiles.ini`，Cookie 在 `<profile>/cookies.sqlite` |
| Safari | `~/Library/Containers/com.apple.Safari/.../Cookies.binarycookies`，兼容 `~/Library/Cookies/Cookies.binarycookies` | 仅 macOS；需要完全磁盘访问权限 |

Chromium 系每个浏览器还记录了 Keychain service/account，例如 `Chrome Safe Storage` / `Chrome`、`Microsoft Edge Safe Storage` / `Microsoft Edge`。Orca 会过滤非法配置目录名，合并重复目录，按 `last_used`/`last_active_profiles` 选择默认配置；没有 Cookie 数据库的配置不会进入可选列表。

Orca 在 Windows 和 Linux 也有对应根目录、DPAPI/Secret Service/KWallet/portal 密钥实现。Best 一期不做这两个平台，但接口按平台拆分，不把 macOS 路径写死到业务层。

### 2. 读取数据库

Orca 不直接读正在被其他浏览器写入的数据库文件。它把 `Cookies` 和 `-wal`、`-shm` 复制到系统临时目录，读取前后比对 `dev/ino/size/mtime/ctime`，不一致就重试（最多 5 次），仍不稳定则提示用户关闭源浏览器。之后用 `node:sqlite` 只读打开，设置 `query_only`、`trusted_schema=OFF`、禁止 attach。Firefox 的 `cookies.sqlite` 也采用同样的复制与只读方式。

读取到的字段包括 `host_key`、`name`、`value`/`encrypted_value`、`path`、`is_secure`、`is_httponly`、`samesite`、`expires_utc`，以及较新版本里的 `top_frame_site_key`、`has_cross_site_ancestor`。Chromium 的过期时间是 1601 年起的微秒，必须转换；Firefox 的 `expiry` 还随 schema `user_version` 在秒和毫秒之间变化。

### 3. 解密

Orca 按平台选择密钥，不在磁盘保存解密后的 Cookie：

- **macOS Chromium**：执行 `security find-generic-password -s <service> -a <account> -w` 取 Keychain 密码，按 `PBKDF2-SHA1(password, "saltysalt", 1003, 16)` 生成 AES-128-CBC 密钥，IV 为 16 个空格。数据库版本较新时会校验并去掉 `SHA-256(host_key)` 前缀。
- **Windows Chromium**：读取 `Local State` 的 `os_crypt.encrypted_key`，用 DPAPI 解出密钥后走 AES-256-GCM。
- **Linux Chromium**：通过 Secret Service/KWallet（必要时 portal）取密钥；兼容 `v10` 的空密码密钥、`v11` 的 keyring 密钥和 `v12` portal key。
- **应用绑定加密**：该版本 Orca 明确把 `v20` 前缀视为 app-bound encryption，不解密，计入 `appBoundFailed`，最终以警告告知用户，并建议改用「Cookie 文件…」导入。
- **Firefox**：Cookie 值不加密，直接读取数据库和 `sessionstore-backups/recovery.jsonlz4`（mozLz4）。`originAttributes` 为隔离容器/隐私上下文时跳过，普通分区按 `partitionKey` 还原。
- **Safari**：直接解析 `Cookies.binarycookies` 二进制格式。

Keychain 被拒绝、钥匙串锁定、缺少 `secret-tool`、缺少完全磁盘访问权限等，都有各自的错误码和中文提示，不会把它们混成“导入失败”。

### 4. 筛选、站点范围和写入

Orca 先把 Cookie 按可注册域名（public suffix 感知）分组，弹窗展示带 Cookie 数量的站点列表。用户可以选「所有网站」「当前网站」（若可识别）或「选择…」；选择模式支持搜索、计数、最多 200 个站点，并提示通过 Google 等第三方登录的网站也要一并选择对应站点。

写入前会过滤：

- 已过期、`name`/`value` 非法、域名为空或不安全的 Cookie；
- 违反 `__Host-`/`__Secure-` 前缀约束的 Cookie；
- 无法读取站点分区（CHIPS）的 Cookie；
- Google 的设备完整性 Cookie：`SIDCC`、`__Secure-1PSIDCC`、`__Secure-3PSIDCC`、`__Secure-STRP`、`AEC`（仅 `google.com` 及其子域）；
- 同一 Cookie 槽位冲突的候选，按顺序回退写入。

目标会话的写入不是直接调用 `session.cookies.set`，而是像 Orca 一样，在一个使用目标分区的隐藏 `WebContents` 上 attach debugger，用 CDP `Network.setCookies`/`Network.setCookie` 写入。这样能正确表达 host-only（省略 `domain`）和 `partitionKey`，并保留 SameSite、HttpOnly、Secure、过期时间、priority。写入后通过 `Network.getAllCookies` 回读确认，处理会遮挡新 Cookie 的旧同名 Cookie，最后调用 `session.cookies.flushStore()` 落盘。整个过程按目标分区串行化。

### 5. 导入记录与刷新

Orca 在用户数据目录保存 `browser-cookie-import-records.json`，按目标分区记录：

- 来源：浏览器 family、配置目录、配置显示名；
- `fullImportAt`、`lastRefreshedAt`；
- 每个站点下的 Cookie 指纹：名称、域名、路径、host-only、value 的 SHA-256 截断摘要、过期时间、HttpOnly 标记（不保存 value）。

刷新时它重新读取**同一个来源配置**的当前 Cookie，并和 Best（Orca）会话里的当前 Cookie 比对。自上次导入后在 Orca 中被用户改过的站点默认**不覆盖**，只在结果里列出；用户显式选择「一并刷新」（`includeChanged`）才覆盖。没有来源时返回 `noRefreshSource`，UI 提示重新选来源。清除站点数据会同时删除该分区的导入记录。导入操作使用分区 generation 和串行锁，避免配置切换/清理过程中写入旧结果。

### 6. 界面

- 浏览器菜单最上方有「导入浏览器数据…」；导入成功后出现「从 Edge（用户配置 1）刷新」，刷新中显示转圈。
- 导入弹窗可选择浏览器配置、数据类型（Cookie、密码、历史、扩展；Orca 的完整版）和站点范围。
- 结果以 toast 显示导入数量，并分别提示无法解密、app-bound、分区不可读、写入拒绝等情况；可提供「重新加载」。
- 设置里的会话/Cookie 区域可查看导入来源、刷新时间和站点数，也可清除 Cookie。
- 文件菜单提供 JSON Cookie 文件导入，作为 app-bound 加密无法解密时的后备。
- 登录页面还会主动提示从本机其他浏览器导入该站点较新的 Cookie；Agent 也可以发起请求，但会弹出明确的授权确认。

## Best 现状

- `desktop/src/main/browser/index.ts` 的 `createSidebarBrowser` 管所有普通和无痕页面；`ordinaryPartition(account)` 是按 `[api, userId]` 哈希生成的唯一持久分区。没有多浏览器配置（profiles）。
- `desktop/src/main/browser/profile.ts` 只保存代理、历史、收藏、下载和恢复地址；Cookie 由 Electron 持久会话自己保存。
- `packages/contracts/src/agent/workbench.ts` 的 `sidebarBrowserCommandSchema` 是主进程与渲染进程唯一的浏览器命令契约；`SidebarBrowserState` 是唯一状态回传。
- 浏览器能力入口在 `desktop/src/renderer/src/workbench/sidebar-browser.tsx`、`browser-menu.tsx` 和 `browser-settings.tsx`。
- Best 已经有通过 `webContents.debugger` 做 CDP 的 `EmbeddedProtocol`（`src/main/browser/harness/protocol.ts`），以及 `restrictedPreferences()`、分区权限拦截和账号隔离。
- Best 没有会话 Cookie 的加密备份/恢复机制；也没有 Orca 的多主机、远程 runtime、团队策略。

## Best 的实现决策

### 目标与账号范围

导入到当前账号的 `ordinaryPartition(account)`。无痕分区、临时页面和未来可能加入的浏览器配置都不参与。导入记录文件放在 `userData` 下，按同一账号 scope 命名（格式 `browser-cookie-imports-<account scope>.json`，权限 0600），以后若引入浏览器 profile，只需把文件按 partition 分片/映射，不改变接口。

菜单和设置项只在非无痕页面显示；主进程也拒绝来自无痕页的导入命令。清除站点数据（`clearSiteData`）成功时同时删除导入记录，避免用户清掉 Cookie 后刷新却能拿到旧指纹。

### 读取与来源

一期实现 macOS：Chrome、Edge、Arc、Brave、Chromium、Vivaldi、Firefox、Safari。Comet/Helium 暂不投入验证，注册表留扩展位。Firefox 一期只读 `cookies.sqlite`，不解析 `sessionstore` 中的会话 Cookie。

源浏览器的数据库复制、稳定性重试、只读打开与 `node:sqlite` 策略照搬 Orca 的做法。检测、站点计数和读取放在 worker thread 或独立异步任务中，避免大数据库阻塞 Electron 主线程；具体是否独立 worker 以实测为准，接口不暴露实现。

### 站点选择

使用 `tldts` 做可注册域名归一化（等价 Orca 的 public-suffix 处理），支持 IP、localhost 和常见多级后缀。站点列表只展示未过期、可读取的 Cookie 数量；顺序按数量降序、站点名升序。

弹窗默认使用 Orca 的「所有网站」，同时提供「当前网站」（有可识别页面站点时）和「选择…」（搜索、最多 200 个）。保留「通过其他站点登录时也要导入那个站点」的提示。

### 写入方式

使用与 Orca 相同的 CDP 写入：为本次操作创建使用目标 session 的隐藏 `WebContentsView`（无 preload、无 nodeIntegration，`restrictedPreferences()` 约束），attach debugger 后走 `Network.setCookies`/`setCookie`，回读验证后 `cookies.flushStore()`，最后 detach 并销毁。**不**把 Cookie 交给可见页面、不 attach 用户的 Agent 页面，也不通过 renderer 的桥接对象传明文。操作按分区串行化，清理站点数据、切换账号和销毁浏览器都会使旧操作失效。

之所以不用 `session.cookies.set`：Electron 45 的该 API 没有 `partitionKey`，而且传入 `domain` 会规范成带点的域 Cookie，不能严格保持 host-only 和 CHIPS 语义。

### 导入记录与刷新

参考 Orca 的 v1 记录格式和指纹字段，但 Best 每账号一个记录文件。指纹是 value 的 `sha256(...).base64url().slice(0,16)`，不落盘明文。

刷新只针对记录里的来源浏览器 + 配置目录。先比较当前 Best 会话的 Cookie 指纹与导入记录，找出用户已经在 Best 里登录/改过的站点，默认保留并在结果里返回。只有提交本次 `confirmationId` 才会对列出的站点确认覆盖。返回 `refreshedSites`、`upToDateSites`、`keptChangedSites`、`missingSites`、`failedSites`。来源浏览器或配置消失时提示重新选择来源。

### 界面

- 浏览器菜单顶部加「导入浏览器 Cookie…」；存在导入来源时追加「从 <浏览器>（<配置>）刷新」，刷新时禁用并转圈。
- 新建 `CookieImportDialog`：选来源配置、站点范围、确认与结果。导入完成后当前页若属于导入站点，可点「重新加载」。结果里显示未解密/应用绑定加密/分区跳过等警告。
- 设置 → 浏览器 增加「Cookie 导入」区域，显示来源摘要、导入/刷新按钮和刷新时间。
- 一期只做 Cookie；菜单文案用「导入浏览器 Cookie…」，避免用户以为会导入密码和历史。

### 安全与隐私

- 明文 Cookie 只存在于主进程内存和源数据库的临时副本；不进入 renderer state、日志、错误详情或磁盘记录。
- 临时副本创建在 `app.getPath('temp')` 专属目录，读取完立即清理；读取 DB 时使用只读、query-only、禁 attach、trusted_schema=OFF。
- 路径、profile ID、浏览器 family 都只在主进程 allowlist 内解析；renderer 只能传 family + profile 标识。
- 导入是高风险操作：弹窗必须明确说明会覆盖所选站点在 Best 中的登录状态，且获得浏览器访问授权的 Agent/共享任务可能使用这些登录状态。导入不自动开启浏览器共享。
- 导入记录按账号隔离；清除站点数据、清除 Cookie、退出账号或销毁浏览器时遗忘对应记录。

### 暂不做与后续项

- Windows / Linux 的 DPAPI、Linux keyring/portal 解密（接口保留平台扩展点）。
- Firefox sessionstore 中的会话 Cookie、JSON Cookie 文件导入；若验收发现 Chrome/Edge 大量使用 app-bound `v20`，优先补 JSON 文件导入。
- 会话 Cookie 的加密持久化与重启恢复。一期导入的无过期 Cookie 只保证本次运行有效，退出后消失；要实现 Orca 的跨重启效果，需另做 Best 的 `safeStorage` 快照与恢复子系统。
- 多浏览器配置（Best profiles）。当前只有一个账号级普通分区。
- 登录页自动提示导入、Agent 发起的 Cookie 导入授权、团队策略开关、多主机/SSH/云浏览器。

## 数据流

1. 用户点「导入浏览器 Cookie…」→ 主进程检测本机来源 → 弹窗选来源和站点范围。
2. 主进程复制源 Cookie DB（含 WAL）到临时目录并校验一致性 → 只读打开 → 按平台解密 → 校验/过滤 → 按站点聚合。
3. 主进程通过隐藏 WebContents 的 CDP 写入当前账号普通分区 → 回读确认 → `flushStore()` → 清理临时文件。
4. 主进程计算指纹、写导入记录（0600，原子 rename），返回摘要与警告；渲染进程只收到数量、站点名和警告码。
5. 之后点「从 Edge（配置）刷新」：加载记录 → 读取同一来源 → 比较 Best 当前 Cookie 找出已更改站点 → 刷新未更改站点 → 更新记录与摘要。
6. 用户清除站点数据或清除 Cookie：主进程清除 session 数据并 forget 导入记录。

## 代码落点

新增主进程模块放在 `desktop/src/main/browser/cookie-import/`：

- `types.ts`：来源、Cookie、警告、摘要、状态类型。
- `sites.ts`：站点归一化、匹配和站点列表聚合。
- `sources.ts`：浏览器注册表、macOS 路径与配置发现。
- `snapshot.ts`：数据库一致性快照、只读 SQLite 打开、清理。
- `decrypt.ts`：Chromium 密钥提供与 Cookie 解密。
- `chromium.ts`、`firefox.ts`、`safari.ts`：各来源读取与解析。
- `plan.ts`：过期/非法/Google 完整性/`__Host-` 等过滤与去重。
- `writer.ts`：隐藏 WebContents + CDP CookieJar。
- `records.ts`：导入记录、指纹和刷新差异。
- `service.ts`：`createCookieImportService` 协调读取、写入、串行锁、generation 和刷新。

契约改 `packages/contracts/src/agent/workbench.ts`；主进程接入改 `desktop/src/main/browser/index.ts`（以及 `partition.ts` 复用账号 scope）；渲染层改 `browser-menu.tsx`、`sidebar-browser.tsx`、新增弹窗组件和 `browser-settings.tsx`。

具体按任务拆分、文件清单、接口签名与测试见 [实施计划](../superpowers/plans/2026-12-29-browser-cookie-import.md)。
