# AGENTS.md

本文件约定 best 全仓库（`server`、`web`、`admin`、`packages/*` 及后续新增应用/包）的架构职责边界与测试组织方式。`web/AGENTS.md`、`server/AGENTS.md` 中的框架约定继续有效；涉及架构归属、测试目录、命名和命令时以本文件及项目实际配置为准，框架或脚手架自带的默认示例不覆盖本约定。

## 架构与职责边界

- 共享的对外类型、业务码和 Zod 校验规则统一归 `packages/contracts`（`@best/contracts`），应用与共享包从这里引用，不各自复制一套契约。
- 鉴权、续期、并发协调和身份隔离归 `packages/auth-client`（`@best/auth-client`）；该包只负责会话与认证注入，不管理路由、页面缓存或页面状态。
- 普通 API 传输、超时、取消、响应解包、`ApiError`、Orval 生成和 Hook 适配归 `packages/api-client`（`@best/api-client`）；根入口不引入 React 或 Query，由应用注入请求与认证实例，包内不得保存认证状态、用户缓存或全局默认实例。普通接口复用现有共享契约和生成器，契约或接口调整时更新契约或生成配置后重新生成，禁止手改生成产物。
- `web` 与 `admin` 分别注入认证实例，使用独立主机、Cookie、内存状态和 `QueryClient`；SSR 每次请求隔离，绝不跨请求或跨应用共享可变单例，也绝不向外站发送认证凭据，浏览器认证仅用于本应用可信的同源 `/api` 请求。
- 页面专属的组件、Hooks、局部状态和校验就近放在对应页面目录，仅跨页面复用时上移到公共目录；不要把页面业务代码放进共享包。
- AI 对话增量、SSE 协议、工作流事件和生成状态按需求留在 `web` 业务层，不默认整段读取流或统一按 JSON 解包；生成、工具调用等有副作用的操作必须显式禁用自动重放并保留取消能力，收到开始事件后不得重发。不得把尚未实现的流式功能、独立 AI 包或协议写成现状，未实际提供的功能、导出或命令不要假设存在。
- 遇到跨端改动（`server`、`web`、`admin`、共享包）时，检查相关端兼容性并完成必要回归；测试仍按原有归属、目录、命名和发现规则放置。

## 界面设计与双端一致性

- 新增或调整产品界面前先读根目录 [DESIGN.md](DESIGN.md)，检查已有组件、语义令牌与同类页面。先确定操作位置、信息层级和窄面板收纳顺序，再写代码。
- Web 与桌面端共用 `@best/ui/theme.css` 和 `@best/workspace/styles.css`。通用视觉规则归 `packages/ui`，工作台业务和设计预览归 `packages/workspace`。宿主只做能力与窗口适配，避免在两端分别实现同一界面。
- 普通按钮、图标按钮、输入框、菜单、浮层、提示和弹窗优先使用 [共享基础组件](DESIGN.md#4-共用基础组件)。复用焦点、键盘、禁用与加载行为。新增通用变体时同步更新「设计规范 → 基础组件」示例。专用控件保留必要的原生窗口、授权及输入法处理。
- 新样式优先使用 `--ev-*` 语义令牌或配套 Tailwind 工具类。基础色阶只供令牌层使用。缺少通用角色时补齐浅深映射、预览示例与文档。不要在页面内复制色表或覆盖全局默认尺寸。品牌原稿、语法高亮、原生几何等例外需说明原因。
- 尊重用户显式外观选择，检查弹层、分屏和独立窗口。以容器可用宽度选择密度，保留关键操作及键盘焦点。按真实结果区分任务与步骤，部分失败只突出受影响的条目和计数。
- 改动 Web、桌面渲染层或共享 UI 后运行 `pnpm run design:check`。按 [自动检查](DESIGN.md#自动检查) 修正问题，保留必要的原生语义。新增例外限定到具体用途，注明原因并补回归用例。
- 修改共享视觉规则时，在「头像 → 设置 → 设计规范」和受影响的真实界面验证浅色、深色、跟随系统及宽窄布局。涉及交互时验证键盘和异常状态。交付时说明实测宿主、模拟范围和未验证项。

## 验证范围

- 默认只运行本次改动涉及的检查和用例。先根据实际差异、调用方和受影响的用户操作确定范围，优先按文件或用例名筛选。提交、推送前不重复运行同一版本已通过的检查。
- 修改共享契约或公共组件时，覆盖受影响的消费端和关键交互。失败时先定位原因，再按影响扩大验证。只有用户明确要求或影响确实覆盖整个套件时才跑全量，并说明原因。
- 只改文档时核对相关路径、命令和差异。交付时说明实际验证范围、结果及仍未验证的关键路径。

## 测试归属与目录布局

- 应用和包的测试放在各自的 `test/` 下，不设跨包共享测试目录，不把测试放进 `src/`。仓库根目录的 `test/desktop/` 专用于真实 Electron 窗口验收，桌面端单测仍放在 `desktop/test/`。
- 项目自有单测放在 `<app-or-package>/test/unit/`，目录结构镜像 `src/`：去掉 `src/` 前缀，保留其余相对路径。例如：
  - `server/src/modules/auth/password.service.ts` → `server/test/unit/modules/auth/password.service.spec.ts`
  - `server/src/common/pipes/request-validation.pipe.ts` → `server/test/unit/common/pipes/request-validation.pipe.spec.ts`
- 测试命名遵循该应用/包已有后缀：`server` 单测用 `*.spec.ts`，E2E 用 `*.e2e-spec.ts`。
- 既有 `test/` 下的 E2E 测试、夹具和支撑文件保持原位，例如 `server/test/*.e2e-spec.ts` 与 `server/test/validation.fixture.ts`，不要迁入 `test/unit/`。新增应用或包级 E2E 放在所属应用/包的 `test/` 下并沿用该命名约定。夹具和支撑文件也归 `test/`，不要放进业务源码。
- 测试配置可按工具要求留在应用/包的根目录，例如 `server/vitest.config.ts` 和 `server/vitest.config.e2e.ts`。
- 依赖方向只能是 `test/` → `src/`：测试可以引用业务源码，但 `src/` 业务代码不得导入 `test/` 下的测试、夹具或支撑文件；测试专用文件不得夹在业务源码中。

## 桌面自动化验收

- 功能开发或修复后需要实测桌面端时，先读[使用说明和示例](test/README.md)，优先复用 `test/desktop/`。先查已有用例能否覆盖本次需求，缺少的交互和断言按需补齐。只跑无关用例不能算本次验收通过。
- 模拟 Agent 时优先复用 `test/desktop/scenarios/` 下的 JSON。已有最新构建时用 `pnpm test:desktop:scenario <场景文件.json>` 直接运行。通过 `turns` 配置主侧聊天、分片、审批、文件编辑、用量、压缩和异常。需要自定义交互时用 `support/desktop.mjs` 的 `desktopTest` 加载 `{ scenario }` 或内联 `{ turns }`，复用 `support/chat.mjs`。使用临时项目和示例数据，避免接入个人配置、凭据或真实工作目录。
- 从仓库根目录单跑相关流程，例如 `node --test test/desktop/specs/thread-terminal.e2e.mjs`。桌面端或依赖的构建产物过期时，先用 `pnpm --filter desktop... --if-present run build` 更新构建。全量桌面回归才使用 `pnpm test:desktop`（含构建）或 `pnpm test:desktop:run`（使用已有构建）。根目录的 `pnpm test` 不包含这套验收。
- **临时验收**在 `test/desktop/artifacts/` 下新建独立目录，将脚本放在该目录内，从 `../../support/` 导入工具，用 `node --test <脚本路径>` 单独运行。无论成功或失败，都要清理本次临时脚本、夹具和进程，确认临时项目及用户目录已释放。只保留排障或交付所需的截图和日志，不提交产物，不清空其他任务的目录。
- **核心回归**保留在 `test/desktop/specs/*.e2e.mjs`，覆盖关键流程、易回归行为和已修复的重要缺陷。长期使用的 JSON 放入 `test/desktop/scenarios/` 并在 `specs/scenarios.e2e.mjs` 注册。优先扩展已有用例，重复使用的操作和模拟能力分别归入 `support/` 和 `fixtures/`。保留的用例应能独立复跑。
- 在真实窗口操作并核对结果，涉及文件写入或撤销时核对磁盘内容。原生审批期间保持窗口在前台，失焦时先查报错和截图，不自动重放写操作。交付时区分真实操作、模拟范围和未验证项。要求真实 Agent 或服务联调时，另做对应实测。

## 新建与移动测试

- 不再在 `src/` 新建单测；`src/` 下不应残留 `*.spec.ts`。
- 新建或移动测试时，同步修正相对导入和夹具引用；`server` 的相对导入保留 `.js` 后缀，例如 `test/unit/modules/auth/password.service.spec.ts` 使用 `../../../../src/modules/auth/password.service.js`。同时检查并更新测试配置的 `include`/排除规则，保持匹配范围与目录布局一致。
- 单测与 E2E 发现必须互斥：`server/vitest.config.ts` 只匹配 `test/unit/**/*.spec.ts`，`server/vitest.config.e2e.ts` 只匹配 `test/**/*.e2e-spec.ts`。不要使用 `src/**/*.spec.ts` 或会同时命中 `test/unit` 的模式。
- 不为没有测试的应用/包新建测试目录、样例或命令；后续确需新增测试时，先在该应用/包配置测试框架和 `package.json` 脚本，再按上述布局放置测试。

## 命令与核对

各应用/包的测试脚本、测试框架和测试目录以各自实际配置为准；未配置 `test` 脚本的工作区不要调用或假设 `test` 命令。根级 `pnpm test` 只会转发给已定义 `test` 脚本的工作区，不会运行未配置脚本的工作区。

- 仓库根目录：根 `package.json` 的 `test` 脚本是 `pnpm -r run test`，会向所有定义了 `test` 脚本的工作区转发，但不包含 `server` 的 E2E，E2E 需单独执行 `pnpm --filter server run test:e2e`。根目录没有 `test:e2e`、`test:watch` 等脚本，不要假设存在。
- `server`（在仓库根使用 `--filter server`，或进入 `server/` 后执行同名脚本）：
  - `pnpm --filter server run test`：单测（`vitest run`，使用 `vitest.config.ts`）
  - `pnpm --filter server run test:watch`：单测 watch 模式
  - `pnpm --filter server run test:cov`：单测覆盖率
  - `pnpm --filter server run test:debug`：单测调试模式
  - `pnpm --filter server run test:e2e`：E2E（`vitest run --config ./vitest.config.e2e.ts`）
  - 单个单测：`pnpm --filter server exec vitest run test/unit/modules/auth/password.service.spec.ts`；单个 E2E：`pnpm --filter server exec vitest run --config vitest.config.e2e.ts test/auth.e2e-spec.ts`。
- 比对测试发现，确认无漏跑或交叉：
  - 分别运行 `pnpm --filter server exec vitest list --config vitest.config.ts --filesOnly` 和 `pnpm --filter server exec vitest list --config vitest.config.e2e.ts --filesOnly` 获取单测、E2E 文件清单（去掉 `--filesOnly` 可列出用例名）。两份清单应无交集，并集应覆盖 `server/test/` 下全部 `*.spec.ts` 与 `*.e2e-spec.ts` 测试文件，且 `server/src/` 下没有 `*.spec.ts`。
  - 新增或移动测试前后，比对相关测试文件路径与用例名清单，按对应配置运行受影响的文件，确认无漏跑或重复。涉及测试发现规则时，核对完整的单测和 E2E 发现清单。
  - 根 `pnpm test` 只运行带 `test` 脚本的包，不能代替 `test:e2e`，也不代表所有应用/包都已配置测试或已有测试覆盖。
