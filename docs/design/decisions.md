# Scry 设计决策记录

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
