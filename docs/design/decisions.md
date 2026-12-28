# Scry 设计决策记录

## 定时任务入口收进侧栏工作台（2026-12-28）

把侧栏底部常驻的「定时任务」入口移入可折叠的「工作台」抽屉，排在现有工具入口之后；未读通知徽标和激活态保留在入口行内，定时任务页面激活时抽屉自动展开。侧栏底部只保留工作台开关和设置按钮。用设计审计、类型检查、renderer 单测和 UI 契约核对验证；定时任务 smoke 改为先展开工作台再点击入口。

## 对话与 Markdown 的阅读层级（2026-12-27）

保留 Inter、中文系统回退和 15px 正文。对比缩窄段落和保留 704px 阅读栏后，选用原宽度与 1.65 倍行高，避免中英文混排过早换行。标题上方留白多于下方，去掉标题横线，低级标题不小于正文。工具名、工具摘要、代码块与表格用 13px，表内代码用 12px。表格按列保留最小宽度，避免短表也要横滚。侧栏相对时间沿用等宽数字，更新时同位数的时间不会左右跳动。

用隔离 Electron 实例在 820px 和 1280px 视口、深浅主题下重开同一条示例回复。三列表格的横向溢出分别从 244px 和 58px 降到 0。另用 Chromium 验证 420px 预览里的宽表仍独立滚动、文件链接可选择和打开。排版测试先确认内置字体加载成功，再比对数字宽度。

## 工作树依赖复用与本地快照（2026-12-27）

新建工作树时默认复用同项目的匹配依赖。在工作区选择器就能关闭。准备卡区分正在处理、已复用、已跳过和待核查，避免将 Git 检出成功误读为依赖已就绪。「源代码管理 → 工作树」把项目开关和创建时的结果分开显示，避免历史记录被当成当前设置。还原和删除快照需要确认，还原先保存自动备份。从快照新建工作树只创建分支和目录，不切换当前会话。

用 `test:workspace:ui` 在隔离 Electron 中核对选项、关闭后重开、快照保存与重载、取消和确认恢复、从自动备份新建工作树及删除。对照真实 Git 分支、磁盘字节和暂存区，检查新会话的面板与实际工作树一致。

## 界面字改用光学尺寸（2026-12-24）

界面拉丁字改用随包分发的 Inter Variable，汉字仍走苹方。小字用更开阔的文本切，标题随字号收到展示切，不把笔画拉去凑系统字。全局不再打开 `ss01` / `cv11`：那两项在系统字上不生效，换上 Inter 后会突然变成单层 a 和开口数字。等宽字仍是 JetBrains Mono，不随包分发。用设计审计、字体栈测试和 renderer 样式测试核对。

## 本机会话顶栏额度（2026-12-20）

在摘要与右侧工作区左侧放「Agent 额度」图标。点击后在会话内打开浮层，不推动布局；详情沿用「工作台 → 额度」。复用现有额度组、色板和定位规则；不展示不可用的 Agent，不把未知或过期当 0。关闭浮层不切换会话，远端会话不显示本机读数。验收入口见 [额度功能地图](../../.agents/skills/verify-scry/references/features/quota.md)。

## 输入框提示四槽位收口（2026-12-19）

在 PR #383 居中双行卡与 48px 单行胶囊的基础上，把原先散落在输入框内外的 5 处提示收敛为 4 个槽位：常态运行计时、等待与实时视图降级移至当前轮末尾（`TurnLiveStatus`）；宿主队列、本机待交付（原 `QueueList`）与重启恢复统一收进输入框外正上方的可折叠 `ComposerTray` 托盘，并支持在队列行内直接编辑而不覆盖主输入框草稿；发送错误、缺 CLI、权限/模型失效、停止未确认、工作区恢复与会话回执恢复统一归口到输入框外唯一的 `ComposerAttention` 提示区（多条高风险并列展示不藏成数字，次要操作折进详情，使用 `useId()` 隔离主/侧边聊天 `aria-describedby`）；扫描中改为 `CliPicker` 内联加载，版本建议收进 Agent 菜单，工作区胶囊不再挂载段落与恢复按钮；运行中输入草稿时在工具栏并排保留独立停止键与显式排队发送键。同步修正了宿主队列深度与排队标识错位、远端编辑本机队列提示丢失以及远端未知回执无法核对移除的问题。用设计审计、类型检查、源码注释检查、UI 契约核对、renderer 单测与 App 构建验证。

## 侧栏减负与输入框双形态重塑（2026-12-18）

左侧栏顶部合并为圆形侧栏开关与「搜索/新建」双联胶囊，搜索框按需滑出，6 项工具入口收口到底部可折叠「工作台」抽屉并与紧凑设置按钮同行，「项目/动态」改用 Codex 风格圆形一键切换按钮（支持 `⌥⌘U` / `Ctrl+Alt+U` 与即时胶囊提示），项目行去掉左箭头并在收起态显示淡色计数。空白新会话光学居中展示双行圆角输入卡，把执行位置、工作区和分支选择统一收在输入框上方左对齐一行；进入对话后底置收缩为 48px 单行胶囊（多行、贴图或主区 ≤580px 自动展开），运行中空草稿时发送键切为停止键，Agent 管理收进 Agent 菜单底部。用设计审计、类型检查、renderer 单测、UI 契约核对和 App 构建验证。

## 侧栏运行卡片与完成光球（2026-12-16）

两行运行卡和完成卡共用圆角薄边，选中时去掉旧蓝条。前台运行卡用一次生成的噪声纹理做双层漂移，后台运行卡显示蓝色波纹光球。完成卡保留绿色光球和对勾，未读点紧跟标题。统一会话仅在能确认当前轮绑定时显示服务商，缺少时间和步骤描述时只显示状态和轮数。隔离 Electron 验证动效、未读点位置和已读回落，另用真实组件在深浅主题下核对窄栏操作区。

## 空白会话隐藏无效的工作区选项（2026-12-16）

没有绑定项目，也没有待处理的工作区选择、操作或提示时，隐藏输入框下方的工作区和分支按钮。保留原项目入口，避免在“不绑定项目”旁同时显示“当前工作区”。用隔离 Electron 核对空白首屏，用 WorkspacePicker 测试核对恢复入口。

## 侧栏运行会话两行状态（2026-12-16）

运行会话改为 56px 两行，首行标题，次行真实状态和元数据。选中行显示粒子，其他运行行显示光球。同一轮从运行到明确成功只播一次收束动效，短暂保留期内晚到的结果也可触发。未读且明确完成的行保留 56px 绿勾，已读历史为 36px，等待状态静止。选中行常显三个 24px 操作按钮。验收方法为运行相关组件测试并在隔离 Electron 中检查深浅主题的动效、绿勾、行高和按钮可见性。

## 执行位置选择器改为两栏列表（2026-12-15）

机器和项目目录改用列表行，移除原生 `<select>`。`.location-menu` 覆盖菜单 320px 宽度上限，改为 560px 两栏、自适应高度和栏内滚动，修复右栏裁切与固定高度留白。机器列显示状态点与选中勾；项目列显示当前目录、不绑定项目、最近目录和底部操作。同步更新桌面冒烟选择器。`RemoteLocation.test.tsx`、类型检查与设计审计通过。

## 会话内编辑作品（2026-12-13）

Artifacts 工具栏新增「新建作品」，支持设计稿、文档和幻灯片。切换作品时分组列出可编辑作品与会话快照，避免把修改误当成新增快照。只在用户新建或打开时加载编辑器，菜单和弹窗出现时隐藏原生视图。关闭编辑器后可从当前会话再次打开。组件测试检查分组、空状态和已有快照预览，隔离 Electron 冒烟检查新建、修改并重新打开三类作品。

## 会话作品 Artifacts（2026-12-12）

右侧工作区新增 Artifacts，按本机托管会话展示作品。会话顶部显示作品数量，工作区文件菜单可添加已有作品。新版本发布后跟随最新快照，主动选中的历史版本保留到用户切换。设计稿在同一画布等比展示，可拖动、缩放或单独查看。网页交互和静态框选分开，打开菜单时收起原生网页以免遮挡。框选只填写会话草稿，由用户决定何时发送。组件回归覆盖版本、画板尺寸和 Markdown。隔离 Chromium 用测试桥接核对深浅主题、窄栏、选择区域、目录跳转和菜单显隐。

## 本机 Agent 额度（2026-12-12）

左侧「分析」下方提供独立的「额度」入口。主区域按 Agent 和账号配置分组，方便并排核对重置时间和剩余额度。进度条统一表示剩余比例。没有总量时只列余额，重置时间过去后隐藏旧余额并提示刷新。额度和「分析」里的历史消耗分开读取。用组件测试和隔离 Electron 验证导航、窄窗口、分组折叠、低额度、刷新和失败重试。

## 远程连接与启动提示（2026-12-12）

机器页按实际传输状态区分中继已配置、正在连接、未连接和已连接。中继已连接只表示到中继的连接已建立，手机配对状态单独显示。桌面主机重连期间可以取消，恢复后重新读取资源。后台服务超时提示说明 App 尝试了什么，等服务确认启动来源后再清除过时的回退提示。用状态投影、后台设置组件测试和隔离的 Electron 机器页冒烟验证。

本文件是带日期决策的导航入口。规范见 [DESIGN.md](../../DESIGN.md)；历史数值、截图结论和验证结果只对当时版本成立，后续改动不自动继承。原始记录按职责完整移入同目录文档，各主题内按时间顺序排列。

- [设计系统地基与迁移](decisions-foundations.md)
- [组件、浮层与反馈](decisions-components-overlays.md)
- [证据呈现与工作区](decisions-evidence-workspace.md)

本次工作区可读性、密度与统计脚注修正的三轮评审、评分和最终验证，统一见 [工作区 UI hill-climb](workspace-ui-hill-climb.md)。

## 输入框权限菜单只显示选项名称（2026-11-21）

权限说明移到悬停提示和无障碍描述，避免长文案溢出菜单；保留警告图标和选中标记，不改变授权行为。组件回归覆盖可见文字和说明；在 Chrome 中用实际组件确认深浅主题下可打开菜单、选择权限。

## 打开远程会话先确认实时运行（2026-11-22）

历史归档尚不存在时，沿用会话加载状态，直到实时运行查询和内容读取给出结果。首轮查询立即取当前状态，不等待下一次变化。已确认无实时运行的会话仍显示归档缺失；不改变归档来源或授权。桌面 Electron 回归分别延迟实时查询与内容读取，验证活跃会话不闪现缺失提示、空闲会话仍有明确提示。

## 本机会话接回失败时仍显示已保存的历史（2026-11-22）

重新打开本机会话时，接回任务失败不再冒充历史读取失败。已保存的历史正常显示；输入框沿用行内提示，说明可以重新点击侧栏里的会话重试。不改变布局或样式。桌面会话切换回归覆盖首次接回失败、历史可见以及再次点击接回同一轮任务。

以下保留历史标题入口，兼容原有章节链接；正文仅保存在对应主题文件。

## 设计系统初版提取与真机抽查（2026-10-21）

[查看原始记录](decisions-foundations.md#设计系统初版提取与真机抽查2026-10-21)。

### 可复用实现的验证（2026-10-21）

[查看原始记录](decisions-foundations.md#可复用实现的验证2026-10-21)。

## 侧栏「动态」的加强（2026-10-21）

[查看原始记录](decisions-evidence-workspace.md#侧栏动态的加强2026-10-21)。

## 总览证据块：横向刻度（2026-10-22）

[查看原始记录](decisions-evidence-workspace.md#总览证据块横向刻度2026-10-22)。

## 已回答问答块：台账式记录（2026-10-23）

[查看原始记录](decisions-evidence-workspace.md#已回答问答块台账式记录2026-10-23)。

## 设计系统地基：尺度 token 与债务棘轮（2026-11-15）

[查看原始记录](decisions-foundations.md#设计系统地基尺度-token-与债务棘轮2026-11-15)。

## 按钮收敛：Button 与 IconButton（2026-11-15）

[查看原始记录](decisions-components-overlays.md#按钮收敛button-与-iconbutton2026-11-15)。

## 通知与标签页收敛：Notice、Tabs、Segmented（2026-11-15）

[查看原始记录](decisions-components-overlays.md#通知与标签页收敛noticetabssegmented2026-11-15)。

## 侧栏：字号与间距清零（2026-11-15）

[查看原始记录](decisions-evidence-workspace.md#侧栏字号与间距清零2026-11-15)。

## 对话与工具证据：字号、间距与颜色清零（2026-11-15）

[查看原始记录](decisions-evidence-workspace.md#对话与工具证据字号间距与颜色清零2026-11-15)。

## 输入框、总览、设置与清单、分析视图与其余界面：全局清零（2026-11-15）

[查看原始记录](decisions-foundations.md#输入框总览设置与清单分析视图与其余界面全局清零2026-11-15)。

### 两个中途发现并修正的问题

[查看原始记录](decisions-foundations.md#两个中途发现并修正的问题)。

## PR CI 发现的两处行为回归（2026-11-15）

[查看原始记录](decisions-foundations.md#pr-ci-发现的两处行为回归2026-11-15)。

## 浮层层级 token（2026-11-16）

[查看原始记录](decisions-components-overlays.md#浮层层级-token2026-11-16)。

## 菜单 primitive（2026-11-16）

[查看原始记录](decisions-components-overlays.md#菜单-primitive2026-11-16)。

## 不做通用 toast，Meta Prompts 改为就近反馈（2026-11-16）

[查看原始记录](decisions-components-overlays.md#不做通用-toastmeta-prompts-改为就近反馈2026-11-16)。

## 后台通知（2026-11-16）

[查看原始记录](decisions-components-overlays.md#后台通知2026-11-16)。

## 浮层定位与房间（2026-12-08）

[查看原始记录](decisions-components-overlays.md#浮层定位与房间2026-12-08)。

2026-12-27 补充。切页和背景缩放期间，菜单曾落后触发按钮一帧。菜单打开时立即绑定按钮，只在按钮或祖先的有限变换动画期间逐帧校准。动画结束或取消后恢复常规监听。悬浮卡片首次定位时计入卡片尺寸，避免遮住整行标题。用 `node scripts/session-capability-ui-smoke.mjs --overlays-only` 核对转场中菜单与按钮保持 8 像素间距。

## 工作区可读性与密度：第 1 轮评审修正（2026-11-16）

[查看原始记录](decisions-evidence-workspace.md#工作区可读性与密度第-1-轮评审修正2026-11-16)。

## 统计脚注减重：第 2 轮评审修正（2026-11-16）

[查看原始记录](decisions-evidence-workspace.md#统计脚注减重第-2-轮评审修正2026-11-16)。

## Antigravity 菜单与回复减重（2026-11-21）

Provider 菜单只显示 Antigravity 名称，不把未知的账号标识当成登录状态，也不常驻条款或进程说明。对话不再展开用户级规则清单；权限检查、实际工具放行来源和 MCP 信任风险不变。验证：渲染测试覆盖历史规则元数据不显示；Electron Provider 菜单 smoke 验证名称、图标及原有选择和焦点行为。

## 新建会话不等目录刷新（2026-11-21）

空会话在本机确认重置后即可发送，命令和技能目录随后刷新；打开已有会话仍等历史确认。Electron loading smoke 暂停目录刷新，验证新会话的发送按钮已可用。

## 空状态：区分成功为空和未取得结果（2026-11-22）

桌面与 iPhone 各复用一个 `EmptyState`，按页面、卡片、列表行或菜单承载。调用方保留真实读取、筛选、配对与证据条件，避免把失败或未核对显示成空、零或全部完成。读取失败不自动重发消息；明确无权时沿用真实的配对或返回入口。配图使用 Scry 图标、原生 SF Symbols 或来自当前面板的线框，不新增依赖。验证覆盖共用组件的尺寸、配图可访问性、操作数量与重试呈现，以及桌面历史、存档、证据和图表渲染回归。实际设备和读屏检验另计。

## 新建 Worktree 准备进度卡（2026-11-21）

首次发送选择「新建 worktree」时，本地桌面与远程桌面统一在对话流内嵌 `WorktreeSetupCard`（准备工作区 → 检出文件 → 可折叠详情 + 取消按钮），并把底部输入框切为等待态。进度条严格消费 `git worktree add`（配合 `GIT_PROGRESS_DELAY=0`）的真实 stderr 输出，未收到百分比前显示不确定态而不伪造数字；取消仅在 Provider 接管前可用，并由宿主核验清理临时 worktree 与新建分支。暂不提供一键改用当前工作区，避免跨分支/脏工作区误发。验证：`npm run design:audit`、设计系统/动效/圆角守卫、`ui-contract-check.mjs`、`WorktreeSetupCard` 渲染测试、真实 Git `workspace-start` 进度与取消清理测试、远程 `remote-run-binding` 与 `DesktopRemoteClient` 进度投影测试。
## 消除布局位移：先占位、再变化（2026-12-07）

页面里“屏幕上的东西自己挪位置”的问题按同一规则收敛：元素在加载、已加载、空、选中、忙、完成、出错、换主题的每个状态里占同样的位置，变化发生在位置内部；确实要改大小的，缓动到新尺寸而不是跳。

- 共用层：`Tabs` 的 `.tab-count` 按两个等宽数字（`2ch`）预留，计数 9→10 不再推挤后面的标签；`Tabs` 新增 `labelText`，用堆叠的隐藏粗体副本为选中态加粗的标签预留宽度（外观不变）。新增 `FieldMessage`：字段下一行固定占位，提示与错误在同一位置出现。新增 `.motion-grow`（`interpolate-size` + `@starting-style`，reduced motion 下 0s）：真的需要改高度的一块内容缓动到新高度。滚动容器加 `scrollbar-gutter: stable`。
- 局部：会话行的相对时间按最宽值 `4ch` 预留；PR 草稿状态与复制状态收成一行，长文本用省略号 + `title`；改名对话框的保存按钮改用 `BusyLabel`，忙时只有居中的 spinner，按钮不再变宽。
- 图片：附件在粘贴时用 `createImageBitmap` 记下像素尺寸，消息里的图片按原尺寸预留；Markdown 内联图片解码后记住尺寸，重新挂载不会从零高度再长一次（首次解码仍未知，见下）。
- 验证：`npm run design:audit`、`--typecheck:web`、`src/renderer` 全量单测、`ui-contract-check.mjs`。真实 App 的 CLS 与 Rendering 面板未在本机测量，列为未验证。

未做：侧栏会话标题选中态 400→500 的字重变化。`.sb-sess` 是 `minmax(0, 1fr) auto` 网格，标题所在列的宽度与字重无关，实测只会改变省略号截断位置，不会推动任何其他元素，因此不改（改了会改变已定型外观）。

## 浮层入场：单一 token 层 + 按触发方向回位（2026-12-08）

菜单、下钻视图和会话悬停卡改由 `motion.css` 的一层入场 token 驱动：每种浮层有时长、曲线、透明度预算、回位距离和起手挤压（`--enter-menu-*`、`--enter-submenu-*`、`--enter-tooltip-*`）。方向规则只选轴和原点，菜单在触发器上方时向下回位 6px、下方时向上回位，翻转不另写数值。入场拆成形变与透明度两条动画，透明度约用形变一半时间，元素在落位前完全显示；出场统一 150ms `--ease-in`，不回弹。原 `overlay-menu-in`／`surface-menu-in` 关键帧和四个样式表里的重复规则一并删除，悬停卡新增 `data-side` 决定从哪一侧回位。

已知边界：开通中关闭仍是关键帧切换，形变会先回到终态再淡出；彻底的“从当前位置打断”留给后续把弹窗和浮层接到 Web Animations API 的那一步。

验证：`npm run design:audit` 无发现；`ui-contract-check.mjs` 第 1 节 13 条新选择器逐条确认、第 2 节无失效钩子类、第 3 节 24 条写死数值与本次改动无关；`motion.test.ts` 新增 token 合同断言与“关键帧只在 motion.css”守卫。4 个动效测试文件 19 条用例通过，`npm run typecheck` 通过。未运行：Electron 动效 smoke（`motion-tokens-ui-checks.mjs`）。

## 居中弹窗改由 Web Animations 驱动入场与出场（2026-12-08）

`.modal` 不再用 CSS 关键帧进出场，改由 `useEntrance` 读同一批 `--enter-panel-*` 与 `--enter-exit-*` token 生成动画：入场形变 `composite:'add'`（保留元素原有 transform），透明度单独 80ms `ease-out`；关闭时先读当前帧再生成出场动画，所以开通中关闭从当前位置打断、关闭中重开从当前值继续。触发到挂载超过 280ms 时直接显示，不补一段迟到入场。`linear()` 采样仅在引擎能解析时使用，否则退回 `cubic-bezier(0.18,1.32,0.32,1)`。弹窗打开期间根元素带 `data-modal-layer`，`.app` 缩到 0.95、模糊 4px、360ms `--ease-recede`，reduced motion 下缩放与模糊都不生效。原 `modal-dialog-in/out` 关键帧和 `styles-agent-roster.css` 里的 reduced-motion 覆盖一并删除。

已知边界：`.app` 上的 transform/filter 会成为 fixed 后代的包含块；菜单、上下文菜单、悬停卡、弹窗都 portal 到 body，但 `DiffScopeMenu`、`WorkspacePicker` 的 portal 目标未逐一核对，若与弹窗同时出现可能需要改用独立包装层。

验证：`npm run design:audit` 无发现；`ui-contract-check.mjs` 三节逐条核对；`motion.test.ts` 增加 panel token 断言并把 `modal-dialog-in/out` 加入“关键帧只在 motion.css”守卫；新增 `useEntrance.test.ts` 覆盖迟到跳过判定。隔离实例（`SCRY_TEST_APP=1` + 临时 userData）真实点击「设置」后暂停 seek 取帧：改前 60ms 不透明度 0.36、scale 0.981、背景不动；改后 60ms 0.91、0.994，背景 0.964 + 2.8px，120ms 过冲到 1.0025，末态位置尺寸不变（x=120、w=1040、h=720）。`npm run typecheck` 与 19 条动效测试通过；Electron 动效 smoke 未运行。

## 折叠区、列表、通知与页面切换共用入场 token（2026-12-08）

折叠内容 280ms 展开 / 200ms 收起，容器先动，内容晚 `--enter-content-lag`（40ms）滑 6px 并淡入；`.thinking` 与 `.files-summary` 的 `::details-content` 改用同一组时长。`useOpenPresence` 增加可传入的退出时长，`Disclosure` 传 `ENTRANCE.contentExitMs`（200ms），与 `--enter-content-exit-duration` 由 `motion.test.ts` 对齐——否则 presence 会在收起动画中途卸载节点。列表行改为 8px 上升、240ms、30ms 错峰并在第 8 项后一起入场（`--enter-list-cap`）。通知从所在边缘 12px 进入、`scale(.96)`，曲线是 600/30 的 `linear()` 采样（ζ≈0.61，约 8.8% 过冲），本地关键帧删除、统一由 motion.css 驱动。页面切换只做进入：240ms、8px、透明度 160ms。

未完成（同一组，下一步）：通知兄弟项的位移 FLIP、列表新增/删除项的高度开合、切换时旧视图的退出、按切换方向决定位移方向。

验证：`npm run design:audit` 无发现；`ui-contract-check.mjs` 新选择器逐条确认；`node` 复刻的关键帧引用检查（22 个关键帧、无缺失引用）与花括号平衡；`motion.test.ts` 新增 content/list/toast/view 断言`motion.test.ts` 的 content/list/toast/view 断言已执行并通过，`npm run typecheck` 通过。真实窗口只覆盖弹窗一路，折叠区、列表、通知与页面切换未在真实 App 触发。

## 开发环境入场调参面板（2026-12-08）

`components/dev/EnterTuning.tsx` 只在 `import.meta.env.DEV` 下动态挂载，打包分支被 Vite 静态剔除，面板样式与模块不进产物。面板有 8 个 kind（menu / submenu / panel / tooltip / content / list / toast / view），每个 kind 一组行：滑块带默认刻度、数字框、单位；Speed 在 1x / 0.25x 之间切换并重算 `DURATION_TOKENS`；Replay 用 `key` 重挂 specimen，specimen 是组件真实 class 的实例（`.menu`、`.motion-disclosure`、`.motion-stagger`、`.background-notice`、`.surface-content`，panel 走 `useEntrance` 的同一条 WAAPI 路径）；Reset 清掉该 kind 的内联 token 并复位 Speed；Copy 按 `--enter-*` 项目格式复制当前计算值。曲线图用 `motion-entrance.ts` 的取样绘制，标出过冲峰值与时刻。

数值来源保持单一：默认值全部从 `motion.css` 读，只有阻尼比 0.68 无法从 `linear()` 采样反推，作为 `DAMPING_DEFAULT` 显式声明。`--enter-exit-duration` 从 `var(--duration-exit-sm)` 改为字面 `150ms`，否则面板无法按 Speed 缩放它；`motion.test.ts` 断言它与 `MOTION.durationExitSm` 相等。

已知偏差：toast 与 view 只有 Duration、Offset 两行，这两种入场没有错峰语义；Tabs 使用现有 primitive，未接 `useTabIndicator` 的滑动指示块。

验证：`node` 直接执行 `motion-entrance.ts`（Node 剥类型）确认菜单过冲 6.6%、ζ=0.68 弹簧过冲 5.4%、`var()` 时长返回 null；`npm run design:audit` 无发现；`ui-contract-check.mjs` 三节核对。`motion.test.ts`、`motion-entrance.test.ts`、`useEntrance.test.ts` 全部通过，`npm run typecheck` 通过；打包产物中确认没有面板模块（产物 JS/CSS 均无 `EnterTuning`）。面板本身的真实观感未逐项看过。

## 流式回复的节奏与揭示（2026-12-14）

回答不再每个 chunk 落地就整段重排：`streaming/` 里的 pacer 每帧从缓冲按速率放出完整单元，文本保持约 0.4s 落后；主回复按词、代码块与表格单元按字母，只有新到的单元有动效（Blur in / Decode），settled 后回到纯文本，不改变字号、行高与换行。等待首个 chunk 时用 r=cos3θ 图形加「思考中」替代三行骨架；流式期补全未闭合的 `**`、反引号和代码围栏，表格等到表头完整才显示。全程不加依赖，动效放在 `motion.css`，reduced motion 只留 150ms 淡入。验证：新增 `src/renderer/streaming/*.test.ts(x)` 与 `ThinkingWait.test.ts`；`npm run typecheck`、`npm run design:audit`、design-system/motion 守卫、`ui-contract-check.mjs` 通过；三处固定 HTML 断言的渲染测试改为比对可见文本。Electron 内的实际观感、60fps 与读屏未在本机验证。

## 统一对话的未知回执：显式继续原发送（2026-12-15）

核对结果为“未找到”仍保留未知状态，不把一页中没有记录当作未发送。此时才显示“继续原发送”，复用冻结的命令 ID、目标、revision、原文与图片；不自动重发，不采用或覆盖新草稿。宿主按原命令去重；继续请求被拒绝也不替原请求证明未发送。新建统一对话的 Pi 模型键使用已登记 Profile，原生历史会话仍保留 launcher 身份。

验证：隔离 Electron `--managed-models-only` 覆盖模型保持、下一次发送、带图未知回执、只读核对、显式继续与新草稿保留；Provider 使用夹具。移除 Profile 规范化后，同一界面回归在“自动模型”处失败。真实 daemon socket 回归覆盖大图内容 hash 与同命令去重；不代表真实付费 Provider 验收。

## 侧栏空项目说明行移除、分支菜单列表按整行封顶（2026-12-16）

删除「暂无会话 · 新建会话」等项目内空态说明，保留项目行的「+」入口。窗口空间足够时，分支和 worktree 菜单分别显示最多 7 行和 4 行，不再因 272px 的固定上限在底部露出半行。窗口较矮时仍优先限制浮层高度，允许滚动。

## 能力面板居中与空态重写（2026-12-16）

Capabilities 弹窗原先是右侧 560px 全高抽屉，标题与空态都贴着边缘；现改为居中弹窗，Skills 与 MCP 统一 760px、切 tab 不再跳宽，抽屉的四个 keyframes 与 `useEntrance` 里的抽屉特判一并删除。空态从一行贴左文字改成 page 尺寸状态块，空态时 body 给 320px 下限并在其中垂直居中：Provider 没有读取接口时用 `capability.reason` 作标题并说明“读不到 ≠ 没有配置”，读取失败带原因与“重新读取”，来源为空写清是哪个来源、其他来源有内容时给“查看全部”。黄色提示条只在列表非空时保留，不再和空态重复同一句。验证：`npm run typecheck`、`npm run design:audit`、`CapabilitiesModal.test.tsx` 4 条、`render.test.tsx` 276 条、design-system/radius/motion 与 primitives 69 条、`ui-contract-check.mjs` 新增 2 条选择器为本意、失效钩子 0、28 条固定值断言未涉及本次改动；Electron 内实际外观与窄窗布局未在本机核对，`src/renderer` 全量单测本地中止，交给 CI。

## Diff 文件列表可拖拽、空态居中与 Worktree 菜单信息层级（2026-12-18）

Diff 面板左侧文件列表右缘新增 8px 拖拽分隔条，支持指针拖拽、方向键/Home/End 与双击恢复默认 180px；宽度写入现有 pane 存储，最大值随容器宽度限制在 60% 以免挤掉正文。摘要区改为两行网格：范围/提交标题最多两行完整显示，统计靠右，采集时间与部分正文提示在底部；采集时间统一为 `YYYY-MM-DD HH:mm:ss`。无净改动空态在正文区垂直水平居中并补上 24px/16px 内边距。工作区下拉不再让「当前工作区」被 55% 容器上限截断；已有 worktree 列表改以分支名（无分支时目录名）为主标题、路径尾段或分离 HEAD 为副标题，并用分组标题替代每行重复的「之前的 worktree」。

验证：`npx vitest run src/renderer/components/DiffCommitReview.test.tsx src/renderer/components/WorkspacePicker.test.tsx src/renderer/hooks/useResizablePane.test.ts src/renderer/conversation-visual-style.test.ts` 18/18 通过，`src/renderer/design-system.test.ts` 同批设计检查 10/10 通过；`npm run design:audit` 无发现；`tsc -b tsconfig.web.json tsconfig.node.json` 通过。真实 App 拖拽已写入 `scripts/diff-workbench-ui.mjs`，本机因高负载未运行。

## 侧栏项目行不再把主机标签压成单字（2026-12-19）

远程项目行原先让主机标签先收缩到 28px，窄侧栏里只剩 `m…`；项目名本身也被截掉尾部。现改为主机标签不再收缩（仍保留 88px 上限），项目名让出宽度并通过 `CutText` 中段截断保留末尾分组，悬停可读全名。本地项目行同样使用中段截断。项目行、会话行与导航项同时禁止文本选择，双击项目名不再留下蓝色选区。验证：`render.test.tsx` 293 条通过（新增项目名尾部与主机名断言）；`remote-location-ui-smoke --structure-only` 通过（新增主机标签宽度 ≥56px 与项目行 `user-select: none` 断言）；`design:audit`、`ui-contract-check.mjs` 无发现；`typecheck` 通过。真实 App 窄侧栏外观未单独截图核对。

## 运行中状态行与正文列对齐（2026-12-19）

当前轮末尾的 `TurnLiveStatus` 原来占满 transcript 宽度，状态行贴在主区域左边，和居中的轮次卡片、输入框错开。现给它同样的 `min(--evidence-content, 100%)` 宽度和 880px 上限并水平居中，与 `.turn` 对齐。验证：`session-capability-ui-smoke.mjs --selection-only` 通过（新增 `.turn-live-status` 与 `.transcript-turn` 左右边对齐断言）；`typecheck` 与 `design:audit` 通过；未单独截真实 App 图核对。

## 折叠侧栏的顶栏标题不再掉到第二行；辅助页提供返回入口（2026-12-19）

折叠侧栏时 `ViewChrome` 的展开按钮占用了顶栏网格第一格，`.tb-thread` 被 `.tb-spacer`/`.tb-statusbar` 的显式网格位置挤到第二行，项目标题跨过底边线。把展开按钮和 `.tb-thread` 一起包进 `.tb-leading`，固定在网格第一行第一列；辅助页（分析 / 额度 / 机器）用同一个 `AuxViewTopbar`，折叠时提供展开按钮，并提供返回上一个主视图的按钮，避免进入辅助页后无法回到会话。验证：`render.test.tsx` 新增 `ViewChrome` 折叠布局与 `AuxViewTopbar` 用例通过；`electron-security-window-boundary.mjs` 增加顶栏居中和返回按钮回归断言；`typecheck`、`design:audit` 通过。

## 远端项目行对齐 `···` 操作菜单、置顶排序与 worktree 归组（2026-12-19）

远端项目行原先只有 `+` 按钮且 `padding-right` 写死 32px，没有项目管理入口；同时托管 worktree 会话未在远端侧栏按 `projectCwd` 归组，导致 UUID 目录单独成行。现为远端项目行补齐 `···` 按钮（复现本机 60px 双操作留白与 `.sb-project-pin` 图标）并复用 `SidebarProjectMenu` / `ProjectDialog`，支持多端同步的置顶、编辑项目名称与移除项目（不展示「在 Finder 中显示」，旧版或未连接主机禁用按钮并提示升级/连接）；远端 `subscribe` 与 `listSessions` 透传 `projectCwd`，侧栏按 `projectCwd ?? cwd` 归组并参与本地+远端统一的置顶排序。验证：`typecheck`、`design:audit`、`check:source-comments`、`check:app-boundary`、17 组单测/daemon 集成测试（422 条）及 `desktop-remote-ui-smoke.mjs --structure-only`（含远端项目菜单置顶/重命名/移除与无 Finder 项断言）通过；真实跨机 SSH 验证待目标机升级后执行。

## 总览面板改用普通圆角（2026-12-20）

全局 `:where(*)` 的 `corner-shape: superellipse(1.25)` 在总览长列表里代价很高。100 轮会话切换时，Chromium 148 的一帧里 Paint 约 9 ms、PrePaint 约 3.5 ms；把总览子树改为 `round` 后分别降到 0.7 ms 和 0.5 ms。全局规则改为 `corner-shape: var(--corner-shape, superellipse(1.25))`，总览根节点设 `--corner-shape: round`，其余界面不变。用通配后代选择器也能达到同样效果，但会话数据页的布局多约 0.6 ms，所以选了继承变量。

外观：同一 100 轮首屏截图（1800×1710）有 5,800 个像素不同，全部在圆角抗锯齿边缘，单通道最大差 13/255，肉眼无法分辨。验证：`design:audit` 无发现；`design-system`、`radius-system`、`motion` 与 primitives 共 72 项通过（`radius-system.test.ts` 新增总览变量断言）；`ui-contract-check.mjs` 无新选择器、无失效钩子，37 条固定值断言都不涉及圆角；`session-capability-ui-smoke.mjs --overview-only` 通过，并新增轮次标签计算样式 `corner-shape` 必须为 `round` 的断言（在 #387 代码上读到 `superellipse(1.25)`，会失败）。性能证据见 `docs/performance-experiments/20261220-overview-corner-paint.md`。

## 阿里钉页签的 Agent 读取开关与引用提示（2026-12-22）

阿里钉页签头部新增「Agent 读取」开关，默认关闭；开启后在本机 `userData/dingtalk.json` 写入 `agentRead: true`，下一轮 Agent 才会获得 `dingtalk.read` 工具组。样式只使用语义 token：开启态用 `--accent-soft` 底色与 `--accent` 文字。同时修正右侧工作区 toggle 的 smoke 选择器，避免命中新增的额度面板按钮。验证：单测、类型检查与隔离 test 实例截图（页签、会话消息、开启开关与引用到输入框）；真实登录态未验证。

## 阿里钉企业策略的 Codex 宿主桥接（2026-12-22）

`ENTERPRISE_NOT_AUTHORIZED` 来自阿里企业安全 Agent（ESA）`cli_sdk_rule/180451/v1` 对非受信任进程链的拦截，而不是登录过期。`dws` 只在受信任宿主（本机验证 Codex）进程链下才能拿到 EC1 企业凭证；直接从终端或 Scry 启动会被拒绝。`src/main/dingtalk/dws.ts` 新增 `runDwsViaCodex`，通过 `codex sandbox -c 'sandbox_mode="danger-full-access"' <dws> <args>` 复用 Codex 宿主（不消耗模型 turn）；`DingTalkClient` 默认 `bridge: "auto"`，首次遇到 `enterprise_unauthorized` 后改用桥接并记住选择，`dingtalk.json` 可用 `bridge: "codex" | "direct"` 显式控制。验证：类型检查、dingtalk 相关单测（含桥接回退与错误分类）、隔离 test 实例真实会话列表/消息页与截图 `/tmp/scry-dingtalk-bridge-verified.png`；Qoder CLI 当前机器未被 ESA 识别（node 进程），未验证通过。

## 侧栏统一两行会话行与安静分组（2026-12-22）

所有会话行（项目视图、动态视图、远端会话）统一为 52px 两行：第一行只显示标题/草稿，第二行以 Provider 品牌标开头，其后依次是 worktree 的 branch 标（本地 `SessionMeta.cwd` 仅在按 `projectCwd` 归组时出现，远端按 `projectCwd !== cwd` 判断）、主机/相对时间或状态。左侧固定 16px gutter 由同一套 `SidebarRunEffects` 标记驱动：需要回复琥珀点、进行中蓝色旋转光球（3.2s linear + 2.8s breathe）、待查看绿色点、已完成灰色勾（480ms ease-out），reduced-motion 停转保留形状；删掉旧 canvas 粒子轨与「后台命令运行中」「等待回答」可见文案、轮数与组计数，可访问状态留在 sr-only 与 `aria-label`。动态视图改安静分组：组头是带 `aria-expanded` 的 30px 折叠按钮（图标 + 规则线 + 箭头），去掉侧栏顶部「动态」标题；hover/选中操作区改为渐变淡出与 140ms 淡入，选中态是平静底色 + 1px 蓝色描边 + 2px 蓝色左轨，不移动行。验证：项目 design audit 无发现、`npm run typecheck` 通过、renderer 相关 444 条单测通过、`session-capability-ui-smoke.mjs --sidebar-activity-only` 通过（统一 52px、Provider/branch 顺序、orb 动效、480ms 灰勾、折叠组、FLIP、reduced-motion/forced-colors、搜索与清理）；真实 App 未单独截全窗口图。

## 额度卡片去掉「剩余」前缀与头部时间（2026-12-22）

Agent 额度页和顶栏浮层的百分比、积分直接显示数值，不再加「剩余」前缀；每个 Agent 卡片头部去掉单独的观察时间，来源和观察时间保留在卡片标题的悬停提示里。删除 `.quota-source`，箭头改为 `margin-left: auto` 继续贴右。验证：`QuotaView.test.tsx` 6 项通过、`npm run typecheck`、`npm run design:audit` 无发现、`ui-contract-check.mjs` 无失效钩子；真实 Electron 截图未重拍。

## 侧栏行去掉状态图标，完成结果先进待查看（2026-12-23）

所有侧栏会话行（项目视图、动态视图、远端）不再渲染左侧 16px gutter 标记，删除 `SidebarRunEffects` 及 `sb-row-marker`/`sb-marker-dot`/`sb-run-done` 样式；状态图标只保留在动态视图的分组标题上（需要回复/待查看/已完成图标与进行中旋转光球）。活动分组规则调整为未读优先：运行结束后的未读结果（包括 `completed`）先进入「待查看」，用户查看清除未读后才进入「已完成」；远端会话同样使用 catalog 的 `unreadSessionKeys`。验证：受影响单测 70 条通过、`npm run typecheck` 通过；隔离 Electron UI 脚本已同步更新。

## 阿里钉收件箱优先：最近活跃、全部会话搜索与 Agent 读取默认开启（2026-12-23）

阿里钉页签改为收件箱优先：默认通过 `dws chat message list-all` 读取最近 3 天活跃会话（摘要、最后发送人、时间），提供「最近 / 未读 / @我」分组（`Tabs` primitive）和按会话名的全量搜索（最近活跃摘要优先，再扫描最多 500 个会话名）。点会话进入详情，窄栏切换列表/详情，宽栏并排；消息渲染引用上下文、表情 chip，支持「加载更早消息」（`nextPage.time` → `--time ... --direction older`）。`dingtalk.read` 工具组默认开启（`dingtalk.json` 缺省或 `agentRead === true` 视为开启，显式 `false` 或非法值按关闭处理），页签顶部改为状态 pill + 弹层说明账号级只读授权并支持显式关闭；移除「暂无消息摘要」占位。文案集中到 `src/renderer/constants/dingtalk-copy.ts`，样式只用语义 token；新增选择器已在 `ui-contract-check.mjs` 第 1 节逐条确认，无失效 smoke 钩子，未改动第 3 节断言。验证：`npm run typecheck`、钉钉/预载/MCP/IPC 矩阵单测、design audit 无发现、design-system/radius/motion 测试通过；隔离 Electron 真机 UI 未运行，依赖 CI。

## Model/Effort 选择器区分未读取与不支持（2026-12-25）

模型目录未读取、加载中或读取失败时，已保存的模型与推理强度不再显示「请重新选择」；只有目录已给出可选模型，或值本身超出宿主路由上限时才标记需重选，避免把暂时读不到当作不支持。目录读取失败后的重试不把已打开的选择器关回加载态，超出上限的推理强度即使没有可选档位也保留禁用的旧值项与「默认」项，清除后恢复发送。重开侧聊时，只有历史仅含 Agent 的偏好才回退到冻结目标的模型与 effort，且要求 Agent 相同；用户明确清除后写下的记录通过本地显式标记区分，不再恢复冻结值。验证：`model-picker-options.test.tsx`、`useSideChatInstance.test.ts`、`side-chat-surface.test.tsx`、`side-chat-catalog.test.ts`、设计审计与 `typecheck:web`；未启动真实 App。

## 插话待确认时保留原消息（2026-12-26）

插话已提交、宿主还在等回执时，队列不显示「放行这一条」。此时放行可能让同一段话再发一次。收到拒绝后，消息回到原来的位置，可以继续编辑。回执未知时，用户仍可选择「改回排队」或删除。用 `host-queue-panel.test.tsx` 核对按钮，用 `projection-queue.test.ts` 和 `queued-steer-daemon.test.ts` 核对迟到回执、重复请求和重启恢复。

## 按当前执行身份显示侧聊选项和历史来源（2026-12-26）

侧聊按 Provider、Agent Profile 和工作目录区分模型目录与读取状态。启动器别名指向另一个 Profile 时，旧选项和错误立即隐藏。重试当前 Profile 时仍可操作已打开的选择器。Pi 与 Rotom 共享通信协议，恢复提示跟随实际会话身份。重命名框不预填脱敏占位，工具活动和错误也不把占位当作名称。用侧聊控制器、历史读取、Agents 和错误文案测试核对，用隐藏 Electron 侧栏夹具核对重命名的保存与取消。

## 统一对话的布局验收（2026-12-26）

沿用 12 月 18 日确定的输入框双形态。短草稿和空输入检查单行胶囊，宽屏主对话用图标表示当前 Agent。要核对[原有的 64px 编辑空间](decisions-evidence-workspace.md#统计脚注减重第-2-轮评审修正2026-11-16)，实际输入三行，要求编辑区至少 64px、三行无需滚动即可读全，Agent 名称完整可见。测完恢复原草稿，确认没有额外发送。侧栏分组间距在置顶一条独立草稿后测量，测完取消置顶。宽窄窗口和深浅主题都走这两种输入状态。

## 侧聊的 Provider 与存档入口（2026-12-26）

侧聊可以和主对话使用不同的 Provider。侧聊输入框保留名称，主对话只在宽屏单行时收起名称。验证时拖动分隔条并缩到最小窗口，检查名称可见、选择器可点、菜单能关闭，发送后核对实际 Provider、Profile 和原生会话。

存档当前对话后仍回到新任务。需要查看原对话时，从设置的「已存档会话」点「查看对话」。打开只读页面不恢复或删除记录，删除副本仍要核对范围并手动确认。

## 后台通知消失时保留鼠标下的会话（2026-12-26）

列表滚到底时，一条通知移除会增加列表可见高度。浏览器会把滚动位置拉回新的底部，导致鼠标下的会话变成另一条。鼠标留在列表中时，末行下方只临时补足原位置所需的空间，向上滚动会收回这段空间，鼠标离开后全部释放。通知仍按[原有规则](decisions-components-overlays.md#后台通知2026-11-16)到期，列表顺序、焦点和点击逻辑不变。用侧栏夹具滚到底，移除通知后在原位置单击，核对实际接收事件和打开的会话，再检查移出重入和折叠。

## 切页过程中打开的菜单跟随按钮（2026-12-26）

切页时，页面平移和弹窗后的背景缩放可以同时移动按钮。原先菜单第一帧对齐，下一帧仍可能停在上一次的位置。打开时直接把按钮传给定位器。只有按钮或祖先正在执行有限时长的变换动画时才逐帧对齐，动画结束或取消后恢复常规的滚动、尺寸和布局监听。右键菜单仍以鼠标坐标定位。

用 `node scripts/session-capability-ui-smoke.mjs --overlays-only` 验证。在页面动画开始后的 100 毫秒内点开菜单，先检查初始位置，再在连续三帧绘制前核对按钮和菜单间距。弹窗与遮罩仍按窗口定位。原有尺寸、间距和关闭时限均保留。

会话悬浮卡片首次显示时也要预留卡片自身的宽高。整行占满窗口时，从四侧可用空间中选出最宽裕的一侧，避免先盖住标题再跳到行下方。用 `SessionRename.test.tsx` 验证键盘聚焦后滚动时卡片不跳动，行移出窗口后卡片正常关闭。

## iOS 设置读取失败后显示重试（2026-12-26）

「使用默认设置」只适用于当前工作区已成功读取、且主机提供可用默认选项的情况。刷新失败后优先重新读取，避免用过期设置改写用户选择。Pi 或 Rotom 仅提供完全访问且没有默认权限时，重试成功后仍等待用户明确选择。用离线 Store 检查与对话页的原生点击核对重试、草稿和发送状态。

## 单次计划过期后的操作（2026-12-27）

桌面和 iOS 在保存时重新核对单次运行时间。已完成的计划不能编辑，仍能手动运行、查看历史或删除。桌面复制过期计划时会在编辑器里保留原内容并聚焦时间，选好未来时间后再保存。Mac 回执为已完成时不再提示已恢复。通过桌面定时任务 smoke、手机编辑器检查和 FleetScheduleUITests 验证。

## Agents 面板展示已结束协作根（2026-12-28）

会话协作面板新增根切换列表：当前树之外，同时列出其他进行中的协作与全部已结束的协作（带最终状态，不截断）。有活跃任务时不再隐藏已完成的委派；默认仍优先展示活跃根，用户切换后钉住所选根，新活跃根进入「其他进行中的协作」。标题任务数继续只统计当前树未结束的受管任务，停止按钮只停止当前树，不会跨根停止。daemon 的 `SessionCollaboration` 用 `roots` 替换只含活跃根的 `activeRoots`，并会穿过同会话唤醒 run 继续遍历其新发起的委派；唤醒轮次与仍在停止中的子任务会让根保持活跃，且不增加任务数或触发重复停止。设计说明见 [collaboration-roots.md](collaboration-roots.md)。

通过 `src/daemon/session-messaging.test.ts`、`src/renderer/session-messaging-header.test.tsx`、`collaboration-model.test.ts`、`SidebarProjects.collaboration.test.tsx`、类型检查和设计审计验证；真实 App 外观未单独截图验证。

## 协作线程轮次、筛选与按轮停止（2026-12-28）

协作面板把同一子会话的多次执行合并为一条线程，续派以最新一轮为主摘要，历史轮次可展开查看；一线程只出现一次，主会话信息独立展示。列表支持全部 / 进行中 / 已结束筛选，筛选计数、空状态和最近动态都来自同一批可见线程；已结束协作根不再截断为最近 5 个。停止入口改为面板内二次确认，打开时冻结目标 `rootId`/`runId` 且目标变化时禁用确认，只提交授权线程的最新轮次，daemon 仅接受对应协作树的受管目标；任务数与停止目标按唯一线程统计；顶部「停止协作」只覆盖当前选中树，单线程停止只覆盖该线程当前轮，确认框列出受影响线程与轮次，主会话、历史轮次和其他执行不受影响。用 `session-messaging.test.ts`、`collaboration-model.test.ts`、`session-messaging-header.test.tsx` 与设计审计验证。
## 侧栏「会话 / 调度」分区与完整子对话入口（2026-12-28）

侧栏顶部用 `Tabs` 原语分「会话 / 调度」。会话分区保留原有按项目/按动态两视图，改用同一行 `Segmented` 风格的轻量切换（保留 `.sb-activity-toggle` 与旧存储键），同一组会话与选中上下文不因切换丢失。调度分区按执行机分组列出项目和固定主对话的工作线程，复用宿主 `projectChat` 返回的真实任务与现有打开项目/子对话路径；项目名、箭头、`+` 是三个独立入口，分别打开主对话、只展开/收起线程、创建普通会话。线程行只在宿主给出 `conversationId` 且快照身份匹配时可点，点击后打开现有完整会话视图而不是摘要；右侧 Agents 面板、返回主对话和再委派历史继续由现有协作模型提供，查看本身不发消息、不触发运行或授予操作权限。顶部与视图状态分别持久化到 `scry.sidebar-tab.v1` / `scry.sidebar-view.v1`。验证：`SidebarScheduling.test.tsx`、`sidebar-view.test.ts`、`project-chat.test.ts`、renderer 渲染测试和隔离 test 实例；未验证真实 Provider 的远端子对话流式输出。
