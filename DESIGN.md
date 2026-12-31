# Everon 设计规范 1.12

适用于 Web 和桌面端共用的 AI 工作台。设计时先回答三个问题。用户现在关注什么？下一步能做什么？哪些信息可以等到用户展开时再看？

**第一期**提供共享主题、语义令牌和可交互的验收页。**第二期**统一 `@best/ui` 中的按钮、图标按钮、输入控件、菜单、浮层、工具提示和对话框。**第三期**由 `@best/workspace` 统一 Web 与桌面端的聊天输入、消息、队列和执行过程。**第四期**统一工作区导航、项目与会话列表、右侧工具栏和面板。**第五期**统一设置、Agent 管理以及插件、应用、MCP 和技能目录。**第六期**统一今日工作台、订阅管理、待我处理和资料空间。**第七期**统一文件树、代码编辑器、Diff 审阅、内置终端和浏览器。**第八期**统一代码导读、架构导读、知识地图和复习。**第九期**统一模型、Agent、技能、上下文用量、执行权限和消息定位。**第十期**统一文件库、附件、图片预览、生成文件、快捷链接和 HTML 交互预览。**第十一期**统一命令审批、电脑操作授权、Cookie 导入、插件运行面板以及异常和加载状态。**第十二期**清理工作台旧主题变量、重复控件和页面硬编码色。Web 和桌面使用同一套预览与自动检查。管理后台继续使用 Ant Design。

## 1. 从真实场景开始

打开左下角 **头像 → 设置 → 设计规范**。Web、已登录桌面和未登录的本机工作台共用[同一页](packages/workspace/src/_components/settings/design-preview.tsx)。这里演示一次审批面板的布局检查。

1. 切到「部分失败」。收起时显示「已完成 6 步，1 步失败」。展开后输入「窄屏」，应只看到相应步骤。折叠重复操作仍按实际调用次数计数。
2. 切到 360 px、宽松密度。标题栏显示实际可用宽度，检查长文案换行和按钮触达。空间不足时预览自动缩小。
3. 点击「重试失败步骤」，进入「等待审批」。允许后显示完成，拒绝后显示停止。也可以单独查看执行中、失败和已停止。
4. 在深色工作台预览浅色，再反向验证。只有示例和令牌展示区变色。重置或离开后，恢复跟随工作台、标准密度、自适应宽度与部分失败。

切换到「基础组件」后，在同一主题、密度和宽度下操作[示例会话](packages/workspace/src/_components/settings/component-preview.tsx)。可以收藏、运行、改名、删除和恢复。打开右上角的「显示选项」调整说明，打开「更多操作」检查菜单、禁用项和弹窗衔接。清空名称会显示输入错误。重置会清除所有演示数据，保留当前页签。

切换到[「聊天」](packages/workspace/src/_components/settings/chat-preview.tsx)，用自适应和 360 px 两种宽度对比同一条消息。展开执行过程，检查成功项与失败项。添加示例附件，用 Shift + Enter 换行，按 Enter 发送。执行中再次发送会排队，能移除单条消息。「完成示例」推进到下一条，停止会清空示例队列。切换执行状态可单独检查等待审批、已停止和失败。

在[「导航与面板」](packages/workspace/src/_components/settings/navigation-preview.tsx)中试用工作台。搜索「工具栏」、清空搜索、折叠项目、置顶会话或新建对话。进入「执行进度」后按 Esc，焦点应回到打开面板的按钮。切换到 520 px 检查双栏，360 px 下依次打开列表、会话和右栏。示例中的项目仅用于演示布局。

依次选择「优化图表筛选」、工具栏会话和「梳理项目结构」，分别检查双文件、单文件和多文件的[变更摘要](packages/workspace/src/_components/settings/turn-change-preview.tsx)。第一条应显示新增 15 行、删除 14 行。点击文件查看示例差异，按 Esc 返回原文件行。第三条有五个同名文件，展开后可按目录区分。试用撤销只改变当前示例，点击「重置预览」可复原。

在[「管理页面」](packages/workspace/src/_components/settings/management-preview.tsx)中，停用「文档助手」，切到「应用」检查同一条记录的状态。点击名称打开抽屉，清空名称检查错误提示，再改名保存。通过「浏览目录」搜索「资料搜索」，检查是否切到 MCP。切换到「通用设置」和「Agent 管理」检查外观选项、模型展开和按钮反馈。重置预览可恢复所有示例。

在[「今日与资料」](packages/workspace/src/_components/settings/workday-preview.tsx)打开本期文章，完成一条待办，切换到「待我处理」重新打开它。进入「我的订阅」暂停推送、修改时间，再到「资料空间」搜索和收藏文件，切换列表与网格。重置后这些操作全部清空。

在[「开发工具」](packages/workspace/src/_components/settings/tools-preview.tsx)里展开 `src`，修改 `status.ts`，切换到「Diff 审阅」比较逐行和并排效果。编辑器保留每个文件的草稿，保存只更新示例，重置后恢复原状。切到 360 px，点文件进入编辑器。试试终端的停止与重启、服务状态和浏览器的前进后退。这里使用模拟输出与两个内置页面，不启动进程或访问网址。

在[「导读与学习」](packages/workspace/src/_components/settings/learning-preview.tsx)里，从“避免重复保存”出发。展开批注，切换改前、改后和对比。在「整体架构」选一条调用关系，点击「查看源码」核对对应行，再返回原视图。在「知识地图」中切到知识图谱，选择一个概念复习。先预测、再看解释，换个条件验证后自评。重置预览会同时清空示例评分和引用草稿。

在[「选择与定位」](packages/workspace/src/_components/settings/choices-preview.tsx)中打开顶部 Agent 入口，试着用“月之暗面”这个别名搜索。切换模型，调整推理强度，选中一项技能，再查看缓存命中和压缩前后的用量。试用执行权限和撤销示例授权。查找“保存”，通过回车在不同轮次间跳转，再从左侧导航预览问答并添加书签。重置后仅恢复这份示例的初始状态。

在[「文件与产物」](packages/workspace/src/_components/settings/files-preview.tsx)搜索“发布”，勾选文件并添加到示例草稿。逐层打开文件预览和图片灯箱，按 Esc 返回，确认焦点回到原操作。对比「快捷链接」里同一文档的行内样式与独立卡片。在 HTML 预览里勾选检查项，展开和收起应保留状态，重置后恢复初始选项。这里不会访问本机目录、下载文件或启动应用。

进入[「授权与反馈」](packages/workspace/src/_components/settings/feedback-preview.tsx)，切换项目命令、临时联网、远程工具和超时状态。检查调用与结果发送分别展示的内容。打开电脑操作示例，用 Esc 拒绝并检查焦点。Cookie 示例可以切换检测失败、部分成功和完成。插件示例可以继续或停止任务，查看分页结果。切换到「异常与加载」可试用重新加载和取消。

在[「视觉检查」](packages/workspace/src/_components/settings/visual-check.tsx)里切换主题。八组样本读取浏览器实际计算的前景色与背景色，按未舍入的比值判定，在表中保留两位小数。检查标题可清空、输入和还原。用 Tab、Enter 和空格检查焦点、禁用和操作顺序。窄窗口使用「预览内容」下拉框，切换窗口宽度时保留当前分类和预览条件。

预览使用本地示例数据，不启动 Agent，不提交命令或授权，不写入外观偏好。真实外观在 **头像 → 设置 → 通用 → 外观** 修改。

## 2. 界面原则

- 内容优先。聊天正文、代码和文件占据主要阅读空间。时间、模型和执行过程保持次级，详情按需展开。
- 密度由任务决定。项目树需要快速扫描，正文需要连续阅读，设置需要清楚的字段关系。缩小窗口时优先收纳低频操作，保留可读字号。
- 层级依次使用留白、对齐、分隔线和轻微底色差。浮层才使用明显阴影。普通列表避免逐行卡片和卡片嵌套。
- 状态只影响它所属的对象。单个命令失败只标记该步骤与失败数。整个任务是否完成依据任务结果判断。
- Web 和桌面相同能力使用相同名称、顺序和反馈。只在有能力的宿主呈现本机项目、终端、浏览器等入口。

## 3. 令牌和职责

| 来源 | 定义 | 谁使用 |
| --- | --- | --- |
| [primitives.css](packages/ui/src/tokens/primitives.css) | 原始色阶和间距 | 语义映射、间距工具 |
| [semantic.css](packages/ui/src/tokens/semantic.css) | 角色色、控件边界、圆角、阴影、焦点 | 共享组件和业务模块 |
| [typography.css](packages/ui/src/tokens/typography.css) | 字号、行高、字重、字体族组合 | 文字角色 |
| [density.css](packages/ui/src/tokens/density.css) | 紧凑、标准、宽松 | 组件或容器 |
| [motion.css](packages/ui/src/tokens/motion.css) | 过渡节奏、减少动态效果 | 需要运动反馈的控件 |
| [UI 主题入口](packages/ui/src/theme.css) | 纯 CSS 令牌与主题作用域 | `@best/ui/theme.css` |
| [工作台主题入口](packages/workspace/src/theme.css) | 直接加载共享 UI 主题，不再定义旧别名 | `@best/workspace/theme.css`，可供独立工具窗口使用 |
| [工作台样式入口](packages/workspace/src/styles.css) | 共享主题、Tailwind v4 语义工具类及深色变体 | Web 和 Electron 主窗口 |

Web 的 [globals.css](web/src/app/globals.css) 与桌面 [styles.css](desktop/src/renderer/src/styles.css) 先加载 Tailwind，再加载 `@best/workspace/styles.css`。禁止各自复制一套调色板。基础组件放在 `packages/ui`，聊天业务、任务状态、审批语义和预览放在 `packages/workspace`，宿主能力与窗口适配留在 `desktop`。仅当组件确有独立变化需求时才增加组件专用令牌。

### 主题优先级

1. [外观偏好](packages/workspace/src/_hooks/use-appearance.ts)按本机配置或账号保存，沿用已有存储键。未设置时工作台默认深色。用户显式选择的浅色或深色优先于操作系统，选「跟随系统」后实时响应系统变化。
2. 工作台根保留 `data-ev-workspace` 和解析后的 `data-light`，不要改变桌面标题栏依赖的根节点层级。根文档同步配色，供挂载到 body 的菜单和登录弹窗继承。工作台外的独立页面默认使用系统主题。
3. 局部演示用 `data-ev-scope` 和 `data-light`，只覆盖子树。浅深值在同一个语义令牌中成对声明，每个主题边界重新计算。这样 Web 构建转换 CSS 后也能独立切换。
4. 独立网页标签的工具栏在宿主提供外观时跟随主窗口，缺少信息时跟随系统。网页内容保持网站自己的配色。终端读取渲染后的 RGB 值。不要向网页注入应用主题，也不要让网页控制宿主外观。

### 色彩

品牌原稿见[朱砂暖玉](assets/brand/everon-symbol.svg)。朱砂红 `#C93D32` 用于品牌识别，墨黑 `#24211E` 和暖玉白 `#FAF5EB` 用于字标和品牌页面。主要动作采用高对比反色。品牌、错误和 Git 删除即使外观接近，也使用独立语义。

| 用途 | CSS 变量 | 浅色 | 深色 |
| --- | --- | --- | --- |
| 阅读背景 | `--ev-surface-canvas` | `#FFFFFF` | `#191919` |
| 项目及设置侧栏 | `--ev-surface-sidebar` | `#F7F7F6` | `#141414` |
| 菜单及浮层 | `--ev-surface-elevated` | `#FFFFFF` | `#242424` |
| 悬停 / 选中 | `--ev-surface-hover` / `--ev-surface-selected` | `#F0F0EF` / `#EAEAE8` | `#292929` / `#303030` |
| 主文字 / 辅助文字 | `--ev-text-primary` / `--ev-text-muted` | `#24211E` / `#696863` | `#F2F2F0` / `#989793` |
| 默认分隔 | `--ev-border-default` | `#E7E6E3` | `#333332` |
| 输入框边界 | `--ev-border-input` | `#85847E` | `#7C7C78` |
| 键盘焦点 | `--ev-focus` | `#255FC0` | `#94BAFF` |
| 进度 / 成功 | `--ev-progress` / `--ev-success` | `#086E64` / `#137353` | `#61CFBC` / `#70D6AC` |
| 警告 / 错误 | `--ev-warning` / `--ev-danger` | `#925300` / `#B32D2D` | `#F7BE71` / `#FF9993` |

品牌首页使用成对的 `--ev-surface-brand` 与 `--ev-brand-title`。子 Agent 头像在消息和摘要里共用 `--ev-avatar-1` 至 `--ev-avatar-8`。头像颜色用于区分身份，避免用它表达任务成败。Canvas 和终端需要具体颜色值时在当前主题范围内解析，主题变更后更新。

主要按钮的底色和文字必须成对使用 `--ev-action-primary`、`--ev-action-on-primary`。分隔线可以弱，辨认输入控件所需的轮廓要更清楚。普通字号文字与实际背景的对比度目标至少 4.5∶1，必要的控件边界及焦点提示至少 3∶1。半透明色按叠加后的结果验证。文字、图标和形状共同表达状态。

### 字体与尺寸

Web 和桌面端的界面只使用 **400、500、600**。先选文字角色，搭配留白、颜色与底色区分层级。同级项目切换选中状态时保持原字重，避免标题宽度跳动。

| 字重 | 适用场景 | Tailwind |
| --- | --- | --- |
| 400 常规 | 正文、会话名称、文件名与目录、变更摘要、执行提示、时间和行数 | `font-normal` |
| 500 中等 | 项目名、按钮、菜单、标签、表头及辅助分组标题 | `font-medium` |
| 600 半粗 | 页面与区块标题、明确强调的文字、Markdown 粗体 | `font-semibold` |

不同平台的系统字体可能把多个 CSS 字重映射到同一字形。共享排版样式设置 `font-synthesis-weight: none`，避免浏览器额外加粗。使用 `strong` 和 `b` 时默认采用 600，避免在已有强调上叠加相对字重。内置终端的普通字与 ANSI 粗体分别为 400 和 600。网页内容、用户文件和独立的第三方文档保留自身排版。

「设计规范 → 视觉检查」中输入中英文或长文件名，可用同一字号对比三档字重。各预览下方的「文字层级」读取字号、行高和 CSS 计算字重。判断实际字体仍需查看宿主使用的字体及屏幕渲染效果。

| 角色 | 令牌后缀（前缀为 `--ev-type-`） | 字号 / 行高 / 字重 |
| --- | --- | --- |
| 页面标题 | `title` | 24 / 32 / 600 |
| 区块标题 | `section` | 16 / 24 / 600 |
| 聊天正文 | `chat` | 15 / 25 / 400 |
| 普通正文 | `body` | 14 / 22 / 400 |
| 操作文字 | `control` | 13 / 20 / 500 |
| 辅助文字 | `caption` | 12 / 18 / 400 |
| 代码与命令 | `code` | 13 / 21 / 400，等宽 |

采用系统字体及中英文回退。动态数值启用 `font-variant-numeric: tabular-nums`。文字令牌用于 `font` 简写。保留代码缩进与水平滚动，正文允许长链接换行。

| 容器密度 | 按钮 | 图标按钮 | 输入框 | 列表行 | 图标 | 控件间距 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `compact` 项目树、文件树、工具栏 | 28 | 24 | 28 | 28 | 14 | 4 |
| `standard` 菜单、设置、表单 | 32 | 28 | 34 | 34 | 16 | 8 |
| `comfortable` 登录、引导、触控 | 40 | 36 | 44 | 44 | 20 | 12 |

单位为 CSS px。省略 `data-density` 时使用标准密度。用 `--ev-button-height`、`--ev-icon-button-size`、`--ev-input-height`、`--ev-row-height`、`--ev-icon-size`、`--ev-control-gap` 消费尺寸。长文案使用最小高度，聊天输入框可增长。已有组件显式声明的尺寸在迁移前保持原状。

- 间距以 4px 为基线，使用 `--ev-space-1/2/3/4/5/6/8/10` 对应 4、8、12、16、20、24、32、40px。边框、光学校正与原生窗口几何可例外。
- `--ev-radius-*` 依次提供行内 4、列表项 6、控件 8、面板 12、对话框 16 和圆形。避免覆盖整套 Tailwind 默认半径。
- 阴影采用 `--ev-shadow-popover` 或 `--ev-shadow-dialog`，只在层叠关系需要时使用。控件反馈使用 120ms，面板过渡 180ms。使用动效令牌并遵守减少动态效果设置。等待与执行中的文字提示始终可见。

## 4. 共用基础组件

组件行为沿用 Base UI 和原生对话框。视觉默认值来自 [controls.css](packages/ui/src/controls.css)、[overlays.css](packages/ui/src/overlays.css) 和 [dialog.css](packages/ui/src/dialog.css)，随主题入口加载。业务页面只指定内容、位置、宽度和确有需要的布局差异。

| 选择 | 入口 | 使用约束 |
| --- | --- | --- |
| Button | [@best/ui/button](packages/ui/src/button.tsx) | `default` 主操作，`secondary` 重要的次操作，`outline` 常规操作，`ghost` 低强调，`destructive` 危险操作，`link` 文字操作。表单提交显式传 `type="submit"` |
| IconButton | 同上 | 单图标操作，必须传 `aria-label` 或 `aria-labelledby`，图标设 `aria-hidden`。持久开关用 `aria-pressed`，保留可理解的动作名称 |
| Input / Textarea / InputGroup | [单行](packages/ui/src/input.tsx)、[多行](packages/ui/src/textarea.tsx)、[组合](packages/ui/src/input-group.tsx) | 保留标签、表单名称、自动填充与输入法行为。错误通过 `aria-invalid` 和 `aria-describedby` 关联。只读时仍可选取文字 |
| Menu / ContextMenu | [@best/ui/menu](packages/ui/src/menu.tsx) | 普通操作菜单用 `Menu`，鼠标位置触发的右键菜单用 `ContextMenu`。沿用方向键、快速查找、单选、多级菜单。禁用项不执行，危险项用 `tone="danger"` |
| Popover | [@best/ui/popover](packages/ui/src/popover.tsx) | 容纳需要阅读或直接调整的短内容。提供标题或可访问名称，例如用量详情。不要把普通开关放进只有菜单项的结构 |
| Tooltip | [@best/ui/tooltip](packages/ui/src/tooltip.tsx) | 包裹一个可聚焦、能转发 ref 的触发器。补充说明随悬停和键盘焦点显示，不能替代按钮名称或承载交互 |
| Dialog | [@best/ui/dialog](packages/ui/src/dialog.tsx) | 需要独立焦点范围的确认或编辑。提供 `title`、`onClose`，按需传 `description`、`footer` 和 `initialFocus`。破坏性确认优先聚焦取消 |
| 侧边抽屉 | 同上，`size="drawer"` | 用于查看详情和编辑长表单，默认宽 600px，窗口不超过 729px 时全宽。保留桌面标题栏与安全区。标题操作放 `headerActions`，常驻操作放 `footer`，正文独立滚动 |

### 组合与行为

- 控件默认跟随所在容器密度。旧的按钮尺寸和变体继续可用。需要精确图标按钮尺寸时使用 `IconButton`，不要通过缩小 SVG 来缩小点击区域。
- 短操作向按钮传 `loading`，按钮保留名称和尺寸、标记忙状态并阻止重复点击。请求本身仍由业务层防重。可停止的任务始终提供可用的停止操作。
- 常规浮层用 `Root → Trigger → Content`。通过 `render={<IconButton aria-label="更多操作" />}` 组合触发器，避免按钮嵌套。默认固定定位，边缘预留 8px，触发点间距 6px。复杂面板可拆成 `Portal → Positioner → Popup` 保留独立锚点、避让边界和多级菜单。
- 需要局部主题和密度穿过 Portal 时使用 [OverlayScope](packages/ui/src/overlay-scope.tsx)。原生 Dialog 内的浮层默认挂到当前对话框内。Esc 每次只关闭最上层，关闭后回到触发点。如果触发点会被删除，用 `returnFocus` 指向仍存在的操作。
- Dialog 可用 `open` 受控显示或由调用方条件挂载。默认点击遮罩不关闭。允许放弃内容时才启用 `dismissOnBackdrop`。提交中设置 `busy`，同时禁用业务动作。确认失败时保留内容和可恢复的焦点。
- 当前已覆盖账号与项目菜单、模型和权限选择、上下文用量、会话删除、订阅与待办表单、登录等入口。图片灯箱与文件预览复用 Dialog。原生网页菜单和安全审批保留各自的窗口与权限逻辑。

## 5. 操作与反馈

| 场景 | 使用方式 |
| --- | --- |
| 常用或可撤销操作 | 保留在对象附近。次要操作进入更多菜单，右键与键盘应能到达同一功能 |
| 临时选择 | 菜单或 Popover。靠近触发点，避免越界，Esc 关闭并恢复焦点 |
| 需要用户决定 | 在发起的聊天输入框上方说明对象、范围、后果和可选操作。避免重复询问，同意范围遵循实际权限策略 |
| 不可逆的高风险操作 | 必要时使用确认对话框，明确目标和后果。不要让遮挡的原生网页继续接收点击 |
| 持续查看 | 文件、Diff、浏览器和导读在右侧工具页打开。终端可放在底部。切换面板保留输入和上下文 |
| 长期偏好 | 从头像菜单进入设置，保留键盘快捷键 |

**状态判定**按对象分层。任务看任务结果，步骤看工具结果，分组统计实际调用。执行中显示当前操作，等待审批提供明确动作。混合结果只突出受影响的计数与条目。全部失败才将整组标成错误。取消、停止和连接中断分别说明原因，避免暗示已撤销文件操作。只有确认可安全重试时才提供重试，禁止自动重放已开始的有副作用操作。

**消息组织**按 Message Parts 原始顺序展示正文、工具和产物。相邻读取、搜索、编辑可聚合，展开保留明细。正文文件引用使用行内链接，独立文件用卡片。执行截图留在过程里，生成图片作为产物展示。真实附件丢失时保留恢复入口。补充指令与排队消息应准确反映当前 Agent 的能力。

**状态组合**覆盖默认、悬停、按下、键盘焦点、选中、禁用、只读、加载和失败。禁用态不能触发操作。加载时防重复提交，保留可用的停止入口。焦点使用 2px 轮廓与 2px 偏移，失效时仍可看清焦点和错误说明。表单用可见标签、`aria-invalid` 与关联的错误信息。

### 聊天组件

主聊天、侧边聊天和临时聊天使用同一套展示组件。各入口负责提供当前会话允许的操作。没有项目授权或没有对应能力时，不展示可用的项目操作。切换会话或收起侧栏不能把草稿、附件和审批带到其他会话。

| 区域 | 共享组件 | 交互和布局 |
| --- | --- | --- |
| 输入 | [ChatInput、ChatTextArea](packages/workspace/src/chat/_components/chat-input.tsx) | 单行起步，随内容增高，超过上限只滚动文本区域。输入法选词优先，再处理命令、引用与补全，最后处理发送。长按 Enter 不重复提交。编辑消息时维持原有细边框，文本插入点指示焦点，输入框外层不叠加高亮描边。工具栏按钮和其他表单保留键盘焦点提示。浮层通过 `[data-chat-composer]` 找到当前输入框。 |
| 工具栏 | [云端工具](packages/workspace/src/chat/_components/cloud-context/index.tsx)、[本机工具](desktop/src/renderer/src/agent/composer-tools.tsx) | 左侧「＋」收纳附件与可用工具，右侧保留用量、模型和发送。项目引用、预约和本机权限按入口能力提供。空草稿可停止，继续输入时由会话决定补充或排队。 |
| 待发送 | [ChatQueue](packages/workspace/src/chat/_components/chat-queue.tsx) | 输入框上方按顺序显示，长文本截断并保留全文提示。移除按消息 ID 执行。后台任务、已送达的补充指令和历史回复不进入草稿队列。 |
| 消息 | [message-view](packages/workspace/src/chat/_components/message-view.tsx)、[MessageParts](packages/workspace/src/chat/_components/message-parts.tsx) | 问题靠右，附件紧随问题。回复元信息、正文和操作分层。正文 15/25，辅助信息 12/18，代码 13/21。长代码和表格在块内横滚，纵向滚轮留给消息列表。审批后任务恢复执行，回复末尾继续显示进度。步骤全部结束也保留任务进度，直到本轮结束或再次等待确认。 |
| 执行过程 | [ChatActivityGroup、ChatActivityList](packages/workspace/src/chat/_components/chat-activity.tsx) | 先按调用计数，再聚合重复操作。点击或按 Enter、空格展开。普通步骤组执行时展开，成功后可自动收起，尊重用户手动展开或收起。收起前把详情中的焦点移回触发器。命令、审批和推理摘要沿用各自的内容与权限边界。 |

验收时至少检查一次主侧并排、一次窄栏和一次临时聊天。使用部分失败、空内容、长中文、长代码、带附件及执行中继续输入的例子。确认只有失败的计数与明细标红，审批、停止、移出队列均不会意外提交表单。

### 本轮文件变更

聊天中的[变更摘要](packages/workspace/src/_components/tools/turn-change-summary.tsx)由共享工作台展示。[桌面适配层](desktop/src/renderer/src/agent/turn-change-card.tsx)在任务结束后提供文件、可查看的差异和撤销权限。主聊天与侧边聊天使用同一组件。云端消息带有 `file_changes` 时按契约只读展示文件列表，不通过消息中的标识访问本机文件。预览页用内存中的样例，不接入本机操作。

- 单个文件只显示一行。多文件标题展示去重后的文件数、总增删行数和比例条，最初列出前三个文件，其余可展开。每行优先展示文件名，目录用次要文字，行数靠右对齐。空间不足时收起比例条和普通目录，同名文件保留目录，悬停可看完整路径。
- 按完整路径分组，合计包含折叠文件。只有每个文件都具备可解析的单文件净差异且记录完整时才显示总数。旧记录的多次写入保留编辑次数。缺少差异、部分撤销和已撤销的记录保留相应状态，不能当作零行变更。
- 有差异时可点标题或文件行打开审阅。允许撤销时，鼠标悬停或键盘聚焦显示撤销按钮，触屏始终可见。只读或不可撤销时不提供该操作。撤销沿用本机确认、项目权限和文件版本核对。

### 聊天选择器与消息定位

模型、技能、权限、用量和定位组件位于 [工作区聊天组件](packages/workspace/src/chat/_components)。主聊天和侧边聊天共用控件。列表由宿主提供，隐藏不支持的能力，刷新时保留可用选项。弹层遵循当前主题和密度，限制在可用窗口内。窄栏优先收纳装饰和次要文字，保留入口及可访问名称。

| 控件 | 展示与交互 |
| --- | --- |
| [模型](packages/workspace/src/chat/_components/model-picker/index.tsx) | 面板向输入框上方展开，常规宽度 414px、高度 312px，可用空间不足时缩小，搜索结果在内部滚动。搜索、刷新、当前项、思考强度和 Fast 共用布局。按模型能力显示可选档位，区分默认和关闭。切换模型不修改历史消息。 |
| [Agent](packages/workspace/src/chat/_components/agent-picker.tsx) | 新建对话可选择目标项目，支持名称、命令和别名搜索。方向键移动焦点，回车选择，中文输入法选词时不提交。桌面端提供本机能力，云端会话只列出实际可用的模型。 |
| [技能](packages/workspace/src/chat/_components/skill-picker.tsx) | 列表展示名称与说明。搜索支持方向键、回车和 Esc。区别首次加载、搜索无结果、失败和技能失效。身份与版本校验由原业务处理，选择失败保留草稿。 |
| [上下文用量](packages/workspace/src/chat/_components/context-usage.tsx) | 窗口占用与本轮或累计消耗分开。缓存命中是输入的一部分，避免重复相加。区分实际值、估算、未上报和采样暂停。按能力呈现手动压缩、自动压缩或服务托管说明。 |
| [权限](packages/workspace/src/chat/_components/permission-menu.tsx) | 用单选项展示只读、默认权限、完全访问。单独说明会话授权和项目记忆。执行中无法撤销的操作保持禁用。选择控件只发出意图，实际权限以宿主返回为准。 |
| [查找](packages/workspace/src/chat/_components/message-find.tsx)与[轮次导航](packages/workspace/src/chat/_components/turn-rail.tsx) | 主侧聊并排时，⌘/Ctrl + F 优先作用于焦点所在会话。按消息和片段标识共同定位。Enter 查找下一处，Shift + Enter 查找上一处。轮次导航支持预览、跳转和书签。临时聊天和设计示例不保存书签。 |

### 导航、列表与工具面板

工作区入口、当前会话和工具标签各自有选中状态。切换工具标签保留会话和草稿。选中、焦点、悬停要能分别辨认，等待审批的标记只跟随对应入口。

| 区域 | 复用入口 | 实现与验收 |
| --- | --- | --- |
| 左侧导航 | [WorkspaceRail](packages/workspace/src/_components/workspace-rail.tsx) | 从上到下依次为会话、今日工作台、资料空间、插件，账号入口在底部。上下方向键和 Home、End 移动焦点，Enter 或空格进入。未登录时由宿主处理登录提示。 |
| 对话侧栏 | [ConversationSidebar、SidebarSearch、ConversationHeading](packages/workspace/src/chat/_components/conversation-sidebar.tsx) | 新对话、临时聊天、搜索和列表按相同顺序组织。搜索框支持输入法，Esc 优先清空搜索。桌面项目查询保留在本机，主动选择「搜索云端消息正文」才将该查询发给云端。 |
| 项目与会话 | [SidebarHeading、SidebarRow](packages/workspace/src/_components/sidebar-list.tsx) | 紧凑行高 28px，触控抽屉使用宽松密度。项目下普通会话缩进 16px，折叠箭头使用这段留白。一级分支再缩进 16px，窄栏分支可缩至 8px。项目名 500，会话名始终 400。通过底色、文字颜色和当前页语义标出选中项，折叠项目可标出包含当前会话。长标题截断，全文保留在标题提示中。行选择与更多按钮并列，悬停或键盘聚焦时显示操作。保留右键、Shift+F10、Esc 还焦和虚拟列表定位。 |
| 左侧分隔条 | [SidebarDivider](packages/workspace/src/chat/_components/sidebar-divider.tsx) | 常驻栏默认 252px，范围 188–400px，按实际右栏宽度给主区预留空间。支持拖动、左右键微调、Home 和 End 到两端、双击复位。抽屉模式不显示分隔条。 |
| 右侧工具栏 | [ToolToolbar、ToolTabs、ToolTabButton](packages/workspace/src/_components/tool-panel.tsx) | 标签区可以横滚，收起、关闭等必要操作保留。方向键和 Home、End 切换标签。窗口缩放后当前项保持可见，普通滚动不抢回位置。桌面工具区不足 520px 时，无痕页、分屏、最大化等入口收进「更多工具操作」。 |
| 右侧面板 | [InspectorHeader](packages/workspace/src/chat/_components/inspector-header.tsx)、[ToolPanel、PanelFacts、PanelSteps](packages/workspace/src/_components/tool-panel.tsx) | 摘要、执行进度共用布局。Web 工作区内部宽度小于 980px 时以抽屉显示，收起再打开保留标签选择。桌面按项目能力提供文件、变更、浏览器等工具，各自负责实际内容和授权。 |

### 设置与扩展管理

公共展示和交互放在 [management.tsx](packages/workspace/src/_components/management.tsx)，尺寸与状态使用[共享样式](packages/workspace/src/_components/management.module.css)。桌面宿主通过 `@best/workspace/management` 引用。页面负责查询、权限、等待状态和错误恢复。只有示例页面可以使用演示数据。

| 区域 | 组件 | 交互和布局 |
| --- | --- | --- |
| 页面 | `ManagementPage`、`ManagementHeader` | 最大内容宽度 960px，左右留白随容器从 32px 收到 16px。标题下的说明只解释操作范围或后果。窄屏允许操作换行，长标题不挤掉操作。 |
| 分类与筛选 | `DirectoryTabs`、`ManagementFilters`、`ManagementSearch` | 插件、应用、MCP、技能使用同一组分类标签。状态和来源用互斥筛选。计数来自目录，仍有后续页时明确标记。搜索支持中文选词，Esc 先清空，清空按钮还焦输入框。 |
| 列表 | `ManagementRow`、`ManagementBadge` | 图标、名称、状态、说明依次排列。主动作和菜单、开关是同级控件。长名称、路径、网址和工具说明可换行。展开详情跟随原行。用文字区分未登录、未检测到、停用、失败。 |
| 表单 | `ManagementSelect`、`ManagementSwitch`、`ManagementNotice` | 保留原生选择框和可访问名称。开关用真实状态驱动，发起确认时不得提前翻转。错误说明靠近操作或字段，保留输入与重试入口。关闭抽屉后还焦原入口，未保存更改按已有规则确认。 |

**设置与 Agent**。未登录桌面与已登录账号复用外观和账号区域。Web 只呈现云端可用能力。程序检测、默认本机 Agent、浏览器和电脑操作由桌面提供。未登录的云端入口保留登录提示，不计入当前可用数量。

**插件与应用**。分类依据实际用途。双用途包共用安装、启停、版本和授权。插件包预览保留本地校验与明确确认，切换账号、快照变化或取消时撤销待提交状态。隔离的本机应用目录继续使用封闭 Shadow DOM，通过继承语义令牌保持外观一致。

**MCP 与技能**。区分已添加的服务、发现的本机服务和来自插件的工具。清除应用数据与服务授权分开。凭据只写入，不能在详情里回显。个人技能与本机全局技能按来源展示，不加载项目技能。保留启用、自动匹配和未保存草稿各自的操作语义。

### 今日工作台、订阅与资料

工作台和资料空间都在 `@best/workspace` 中实现。共用侧栏行、工具栏、管理列表和表单。远端请求、设备执行与资料读写仍由原业务层处理。预览页只向展示组件传入示例记录和本地回调。

| 区域 | 布局与操作 |
| --- | --- |
| [今日工作台](packages/workspace/src/_components/automation/pages.tsx) | 当天摘要和日期放在页首。重点阅读保留插图，待办、其他更新、归档资料分区列出。未读、执行错误和收藏状态属于具体记录。回顾历史日期时，能直接返回今天。 |
| [订阅管理](packages/workspace/src/_components/automation/board-rows.tsx) | 列表支持状态筛选与搜索。名称、时间、类型、最近结果和启用状态同处一行。详情保留立即执行与编辑，次要操作收入更多菜单。长表单放进抽屉，校验失败时展开并定位错误字段。 |
| [订阅助手](packages/workspace/src/_components/automation/assistant.tsx) | 「AI 对话」和「推送计划」共用右侧工具栏。沿用聊天输入和中文选词规则。生成中可停止，生成草稿后由用户检查并保存。收起保留草稿，缩窄窗口不会自动弹出遮挡正文的抽屉。 |
| [待我处理](packages/workspace/src/_components/automation/tasks.tsx) | 支持待处理、已完成、已忽略三种筛选和关键词搜索。完成或重新打开留在行尾。延期、编辑、忽略和删除按状态放入更多菜单。逾期与异常各自标注，删除确认优先聚焦取消。 |
| [资料空间](packages/workspace/src/chat/_components/resource-space/index.tsx) | 搜索、范围、类型、收藏、视图和新建操作按面板宽度排列。窄栏将文件类型收入选择框。列表与网格共享收藏状态。保留云端、本机和项目来源边界。资料详情可以查看、引用或问 AI，返回列表恢复原焦点。 |

验收时检查有无数据、请求失败、长标题、键盘操作和多层弹窗。切换标签和布局不能重复提交。订阅保存失败应保留草稿。资料编辑未保存时先确认放弃。使用隔离账号和临时目录验收，避免创建实际定时任务或改动用户文件。

### 开发工具

Web 和桌面端共用 [开发工具组件](packages/workspace/src/_components/tools)。面板沿用 `ToolToolbar`、`ToolTabs`、`ToolPanel` 和紧凑密度。标题和路径可省略，图标按钮保留可访问名称，错误信息紧邻对应操作。按面板宽高安排控件，尤其要检查上下分屏时的短面板。内容区独立滚动，避免工具栏盖住代码、终端光标或网页。

| 工具 | 展示与交互 |
| --- | --- |
| [文件树](packages/workspace/src/_components/tools/review.tsx) | 按目录展开，刷新保留展开项。上下键移动，左右键折叠、展开或在父子项间移动。空目录、读取失败和截断分别提示。 |
| [代码编辑器](packages/workspace/src/_components/tools/editor.tsx) | 工具栏显示路径、查找、换行和可用的保存操作。底栏显示只读、未保存或已同步，以及位置和编码信息。编辑器、只读源码和代码导读共用 CodeMirror 语言识别与 `--ev-code-*` 语法颜色。磁盘冲突时保留草稿，放弃前先确认。 |
| [Diff 审阅](packages/workspace/src/_components/tools/review.tsx) | 逐行和并排共用差异数据。增删行用 `--ev-diff-add`、`--ev-diff-remove`、正负号和行号区分。长行换行后仍按行对齐。无法解析时显示原文。暂存、提交、合并与冲突处理仅适用于本机仓库。 |
| [内置终端](packages/workspace/src/_components/tools/terminal.tsx) | 终端与服务共用工具栏，显示运行状态或退出码。折叠保留进程，终止和重新启动单独提供。xterm 使用宿主解析的颜色。服务登记、日志和重启保持原授权范围。 |
| [浏览器](packages/workspace/src/_components/tools/browser.tsx) | 地址栏优先保留导航、停止或刷新及更多操作。查找栏随可用宽度调整。宿主提供独立窗口时与侧栏共用导航组件，菜单在原生网页上方打开，Esc 关闭并返回触发项。应用主题只改变浏览器控件。 |

资料空间和云端附件使用[只读源码预览](packages/workspace/src/_components/tools/source-view.tsx)。代码按文本展示，HTML 不执行脚本，`.diff` 和 `.patch` 可切换差异与原文。共享组件不直接访问项目目录、启动 Shell 或控制原生网页。实际文件读写、Git、终端和浏览器操作由桌面适配层接入，保留已有的目录校验和审批。

### 导读、知识地图与复习

Web 和桌面端使用 [同一套阅读与学习组件](packages/workspace/src/_components/code-guide)。导读正文、结构图、知识点和练习共享步骤与源码位置。工具栏复用 `ToolToolbar`、`ToolTabs` 和 `Menu`。方向键切换视图，选中项保持可见，次要入口收入「更多视图」。切换视图时保持文件和步骤，只有显式定位才滚动到指定行。

| 页面 | 交互与反馈 |
| --- | --- |
| [代码导读](packages/workspace/src/_components/code-guide/index.tsx) | 先展示可折叠的概要，再显示实现步骤和相关文件。宽栏并排阅读，窄栏改用步骤和文件选择器。CodeMirror 与编辑器共用语法颜色。行间批注放在对应代码之后，不改变行号、选区和复制内容。对比同时显示正负号与增删底色。 |
| [架构导读](packages/workspace/src/_components/code-guide/architecture.tsx) | 架构图和调用链路优先。时序、数据流、数据库、依赖和对比从更多菜单进入。用实线、虚线和文字区分源码匹配与推断。选中关系后显示调用方文件和批注，定位源码后可返回。图内缩放独立于面板滚动。 |
| [知识地图](packages/workspace/src/_components/code-guide/knowledge.tsx) | 桌面个人进度跨项目复用，项目名标注知识来源。支持搜索别名、按状态筛选、切换列表和图谱、查看概念及来源。合并和拆分使用弹窗，提交失败保留输入。撤权后隐藏无权查看的来源。 |
| [复习](packages/workspace/src/_components/code-guide/learn.tsx) | 问题在前，解释和解法按操作揭示。支持定位源码、分级讲解及复述。按忘了、吃力、记得、很熟自评，仅在返回更新后的记录后显示成功和下次复习时间。等待期间禁用重复提交。 |

桌面端沿用本机项目授权、会话草稿及个人复习记录。资料空间和附件可打开自包含的 `*.guide.json` 阅读快照，只使用文档中的片段。文件预览和设计示例中的练习只在当前页面生效，不能改变个人记录、执行源码或触发模型。详情见[导读设计](docs/design/19-code-guide.md)。

### 文件与产物

Web 和桌面端通过同一组控件呈现从「添加附件」到「打开产物」的全过程。文件名保持首要，大小、来源和时间为次要信息。移动到窄栏时先折行或省略长名称，给预览、移除、下载保留独立点击区域。弹层跟随主题和密度，Esc 每次只关闭最上层，返回后焦点恢复到触发项或列表搜索框。

| 场景 | 规则 |
| --- | --- |
| [文件库](packages/workspace/src/chat/_components/file-library/index.tsx) | 范围、来源和名称共同筛选。列表中点击文件名预览，勾选只改变选择，确认添加后才进入当前草稿。多选跨筛选保留，数量与上限可见。删除前聚焦取消，失败保留重试入口。 |
| [附件](packages/workspace/src/chat/_components/cloud-context/chips.tsx) | 预览和移除是两个独立操作。区分文本内容、图像、代码选区、文件和目录引用。引用失效时保留名称和移除操作。仅有历史名称时显示静态标签，不按文件名推断原件。 |
| [图片](packages/workspace/src/chat/_components/image-preview.tsx) | 附件、文件预览、执行截图和生成图共用灯箱。组图支持方向键切换，支持适应窗口、原始尺寸、缩放和拖动。图片不可用时就地提示，拥有读取能力时允许重试。执行截图留在过程内，生成图留在产物区。 |
| [生成文件](packages/workspace/src/chat/_components/file-library/generated-files.tsx) | 文件卡片按消息片段顺序出现。预览、下载、加入草稿只展示宿主提供的操作。切换账号、删除或卸载后终止未完成读取，旧结果不得回填。右侧摘要沿用来源与产物分组。 |
| [快捷链接](packages/workspace/src/chat/_components/quick-link.tsx) | 文档、图片、代码、目录、应用和网页使用对应图标。正文内保持单行紧凑，独占一行可展示缩略图、大小、页数或启动标识。网页标明目的地，代码保留行列。桌面打开时重新校验项目与目标，脚本和应用沿用启动审批。 |
| [HTML 预览](packages/workspace/src/chat/_components/html-preview.tsx) | 共用标题、展开、收起、重置和能力提示。展开不重新加载页面，重置只影响当前实例。云端 HTML 仅允许静态内容与原生控件，禁用脚本及外部资源。授权项目的交互预览由桌面端在独立来源中运行内嵌脚本。普通 HTML 附件仍按源码查看。 |

验收使用临时目录和隔离账号。检查多图、同名文件、长路径、失效引用、嵌套弹窗、加载失败、删除后撤回展示、键盘和触屏。设计规范页只使用内存样例，实际文件权限、存储和程序启动由业务宿主控制。

### 授权与反馈

用户作决定之前，先说明发起方、具体操作、作用范围和影响。等待确认属于当前任务。只有宿主提供的有效请求才能展示真实操作，禁止从聊天正文或历史记录生成可提交的审批。设计预览不携带本机决策标识，所有动作只更新示例状态。

| 场景 | 表现和交互 |
| --- | --- |
| [命令审批](packages/workspace/src/_components/approval-card.tsx) | 主聊天和侧边聊天只有一个面板承接当前请求。显示命令、来源、有效期和授权范围。命令保持等宽、可复制、可换行。只列出宿主允许的选项。临时联网默认未选，拒绝时不携带联网标记。倒计时沿用请求的绝对截止时间，切换视图不会续期。 |
| [云端工具确认](packages/workspace/src/chat/_components/chat-confirmation.tsx) | 仅在收到确认请求时显示。调用前展示参数和接收服务，发送结果前展示输出和接收模型。切换阶段后短暂禁用同意，避免连击误选。停止生成始终独立。 |
| [电脑操作](packages/workspace/src/_components/computer-approval.tsx) | 设备选择和授权是两个动作。展示当前 Agent、目标、数据去向与可记住的范围。先聚焦拒绝，提交期间防重复，失败保留说明和决定入口。停止并接管不会自动清除已记住的授权。 |
| [Cookie 导入](packages/workspace/src/_components/cookie-import-view.tsx) | 来源、目标、网站范围和覆盖提示应在操作前可见。区分检测中、没有匹配、检测失败、部分导入和完成。桌面入口须由宿主提供导入能力。两端规范页只显示内存示例，不读取浏览器。 |
| [插件运行](packages/workspace/src/_components/plugin-tasks/task-panel.tsx) | 给出任务状态、进度、当前允许的操作和分页结果。关闭面板只收起界面，停止任务与清除结果是独立操作。只读查询停止等待后不承诺撤销已发出的调用。 |
| [加载、空状态和异常](packages/workspace/src/_components/feedback.tsx) | 页面级反馈居中，面板和输入区使用紧凑布局。加载保留文字，遵循减少动态效果设置。空列表说明下一步，部分失败保留已有结果。只有业务层提供可安全重试的回调时才显示重试。 |

原生确认使用独立沙箱窗口。其 [预加载样式](desktop/src/preload/review.css)复用语义令牌和按钮样式，保持窗口独立测量与可信点击校验。先按可用空间选择密度，再按内容收紧窗口，长内容在详情区滚动。不得为复用 UI 给隔离窗口增加工作台访问能力。

## 6. 布局与验收

按面板的可用宽度设计。默认桌面窗口 1200px，减去 52px 导航和 252px 项目栏，工作区余 896px。右侧如占 56%，主聊天约剩 394px。不能用整窗宽度推断输入框可用空间。

| 面板宽度 | 默认收纳策略 |
| --- | --- |
| ≥720px | 显示完整操作和辅助信息，聊天阅读列上限 708px |
| 520–719px | 缩短辅助信息和路径 |
| 380–519px | 低频操作进菜单，图标须有可访问名称 |
| <380px | 允许工具全幅展示，发送、停止、审批和返回仍可达 |

具体断点以实际容器为准。现有桌面工具区域在工作区宽度低于 680px 时全幅显示，双工具并排需工具区至少 580px。标题栏、浏览器原生视图和可拖动区域共享几何约束，修改时同时检查主进程边界。

### 自动检查

在仓库根目录运行 `pnpm run design:check`。工作台的 `lint` 也执行同一检查。发现问题时输出文件、行号、规则和建议，并以非零状态退出。检查只读，不自动改写文件。[规则](packages/workspace/scripts/design-rules.ts)与[回归用例](packages/workspace/test/unit/scripts/design-rules.spec.ts)一起维护。

- 范围包括 `packages/ui/src`、`packages/workspace/src`、`web/src`、`desktop/src/renderer` 以及 `desktop/src/preload` 的 CSS 与 HTML。两个主窗口都先引入 Tailwind，再引入共享工作台样式。独立工具窗口只载入所需主题。
- `weight` 规则检查静态的 CSS 字重、字体简写、文字令牌、可变字体的 `wght`、内联样式、Tailwind 字重类及终端字重配置。数值只允许 400、500、600。避免 `bold`、`bolder`、`lighter` 和其他字重值。运行时生成的样式还要通过实际界面核对。
- PostCSS 检查样式表及 HTML 内的 style 块。TypeScript 解析 JSX、静态字符串和模板片段。查找旧变量、未定义令牌、越层使用基础色、常见硬编码颜色、同一规则内重复声明及绕开共享控件的写法。图标按钮显式标注可访问名称。
- 文件、单选、多选等保留原生语义。日期选择、只写凭据、消息刻度、搜索候选、抽屉及需要宿主交接的弹窗按用途保留。品牌矢量图按指定素材识别。特殊情况在规则中限定文件和具体写法，写明原因并补测试，禁止整目录忽略或用存量总数抵消新增问题。
- 运行时拼接、第三方渲染、半透明叠层及原生窗口仍需实际检查。预览测量只针对可解析的不透明 sRGB 样本，无法判定的组合显示「需复核」。检查遮挡、滚动、点击区域和文字截断时使用真实窗口。

### 交付检查

- 先查已有令牌和组件。新角色写入共享令牌，并为其补上两种主题值和实际用例。不要为单个页面复制新色表。
- 在预览页和受影响的真实页面都检查浅色、深色、跟随系统、系统与显式偏好相反、宽窄面板及中文长文本。
- 用键盘检查 Tab 顺序、Enter/空格按钮行为、Esc 返回和焦点恢复。涉及弹层、原生窗口时检查 100%、125%、150% 缩放下的文字、遮挡和点击区域。
- 在修改过的工作区运行已有类型检查、lint 和针对性测试。宿主联调标明真实交互、模拟数据和未覆盖平台。预览通过不能替代业务验收。
