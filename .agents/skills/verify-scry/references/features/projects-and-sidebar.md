# 项目与侧栏

## Sub-features

- 侧栏顶部有「会话 / 调度」两个分区；「会话」下用「按项目 / 按动态」轻量切换同一组会话与选中上下文。「调度」按执行机分组列出项目和主对话的工作线程，不按状态做一级导航；项目名打开固定主对话，箭头只展开/收起工作线程，`+` 只创建普通会话。空主对话与普通草稿互不覆盖，置顶、折叠、重命名和重启不改变主会话身份。
- 调度的工作线程直接复用宿主 `projectChat` 任务列表；运行中、等待、失败和已完成都显示真实状态与任务标题。点击可寻址的线程打开 Scry 现有完整子对话（消息、工具记录、输入框、Review、返回主对话与右侧 Agents 面板），不会以摘要页代替、不发消息、不触发执行或授予批准/停止权限。返回主对话后保留再委派历史；不可寻址的任务保持只读并说明暂不可打开。
- 快速点 A、B、A，逆序返回三个请求时仍停在 A。远程动态中打开主对话后点工作线程，主行应取消当前项标记。两项都在 `scripts/desktop-remote-ui-smoke/project-chat.mjs` 中复验。
- 首次打开只建空会话，不调用模型。工作列表只展示归属明确的直接任务，优先列出待处理项。主机不可用、缺权限和暂不支持分派都有明确反馈。
- 待子任务完成，让主对话读取并确认结果。核对实时输出、重新打开后的历史与手机历史都保留回答和分页位置。已核实来源的系统通知不显示为用户输入，用户手动发送相同文本仍原样显示。见 `src/daemon/project-chat-history.test.ts` 和 `src/renderer/conversation-turn-projection.test.ts`。
- 运行 `node scripts/desktop-remote-ui-smoke.mjs --scenario=project`。另一设备在两次查询间完成一轮，桌面要读到新结果并保留草稿。子任务插入提示词后回到原线程，点项目名恢复主对话草稿，全程不自动发送。
- 主对话执行期间再排入一条委派通知，侧栏不能额外出现同一对话的原生行。打开等待中的子任务，连续回答问题并返回主对话，看到原任务完成。停止一个任务不影响已完成的同伴。用 `src/main/bootstrap/session-catalog-single-row.test.ts` 和 `src/renderer/conversation-turn-projection.test.ts` 核对临时别名、运行归属和过期问题。

- 项目列表：本地项目按最近活动/置顶排序，可折叠；没有项目时显示「选择文件夹」空态。每个会话行统一 52px 两行：第一行标题/草稿，第二行以 Provider 标开头（worktree 后接 branch 标、再是项目名/时间或状态），行内不显示 gutter 状态图标。
- 协作分组：属于同一协作树的会话按真实父子关系折叠到父行下（保留根行位置），显示 Provider 与协作状态和活动任务数；活动子会话按 cwd/Provider/profile 或会话身份自动展开所在组，显式展开收起可切换且不误开同 cwd 其他 Provider 或非活动组；没有匹配关系的行原位显示。
- 项目行操作：hover 出现「新建会话」`+` 和 `···` 菜单；菜单可置顶、重命名、在 Finder 中显示、移除项目。
- 项目搜索：按项目名、路径或会话预览过滤；清空搜索回到全量。
- 失败与降级：`projects.json` 读取失败显示重试，不伪装成空列表；会话索引降级有单独提示。
- 远端项目：与本地项目混排并支持置顶排序，不单独塞在页面尾部；hover 提供 `+` 与 `···`（支持新建会话、置顶、重命名、移除，写回远端主机并多端同步，不显示「在 Finder 中显示」）；托管 worktree 会话按 `projectCwd` 归回源项目，不暴露为独立 UUID 项目。

## How to get to it (user POV)

用 `⌘B` 或 `Ctrl+B` 展开侧栏。顶部「会话 / 调度」切换分区；会话页的「按项目 / 按动态」切换查找同一会话，选中上下文保持。调度页按执行机列出项目：点项目名进入主对话，点箭头展开/收起工作线程，点线程进入完整子对话，子对话里用现有返回入口回到主对话，右侧 Agents 面板同步选中项。项目行右侧 `+` 仍打开独立普通会话草稿。顶栏仍可搜索和新建会话，底部抽屉保留工作台和设置（定时任务仍在工作台）。

## 怎么验证

- 运行 `src/daemon/project-chat-tasks.test.ts`，确认括号、冒号、引号等标点后的本机绝对路径不会进入任务标题或下一轮协调提示。正常的 CI/CD 等标签仍保留。
- 运行 `node scripts/daemon-ipc-matrix.mjs --check`。主机处理 `conversation:projectChat`，配对桌面经主进程的 `desktopRemote:projectChat` 和 `desktopRemote:projectHistory` 访问。
- 本机主对话完成后，从普通线程切到动态页，点击完成项应回到同一主对话。再切回项目页，只保留项目名入口和普通线程，没有原生副本。
- 手机发起的轮次若在等人回答，桌面动态和后台提示都按同一条实时提问判断，控制仍绑定主机记录。主对话只随项目置顶。

- `npx vitest run src/main/conversation-project-main.test.ts src/daemon/host-process-project-chat.test.ts src/renderer/project-chat.test.ts src/renderer/components/ProjectChatSummary.test.tsx src/renderer/session-restore.test.ts`。核对相同主机同时进入只产生一个主对话，主机或项目改变后不能沿用旧绑定。
- 构建后执行 `node scripts/electron-security-smoke.mjs --dev-unified-conversation-only --project-chat`。拖到最窄侧栏，用 Tab、回车和空格分别操作项目名与箭头。核对普通和主对话草稿、首发、重载和直接选择。打开项目不产生调用，实际发送两次恰好有两次受控 Provider 输入。

- 新增调度回归：`npx vitest run src/renderer/components/SidebarScheduling.test.tsx src/renderer/sidebar-view.test.ts src/renderer/project-chat.test.ts`。渲染测试核对顶部两分区、按项目/动态存储、执行机分组、同名本地/远端项目隔离、项目名/箭头/`+` 三个独立入口、选中态与普通会话区分、搜索空态。
- 单测：`npx vitest run src/renderer/components/SidebarProjects.collaboration.test.tsx src/renderer/components/RemoteLocation.test.tsx src/renderer/components/WorkspacePicker.test.tsx src/main/bootstrap/project-channels.test.ts src/daemon/host-process-project.test.ts src/daemon/host-process-known-projects.test.ts src/daemon/host-process-remote-session-actions.test.ts`
- 真实 App：用临时 `userData/projects.json` 预置 `[{"cwd":"<临时工作区>","lastOpenedAt":1}]` 启动 test 实例，确认项目出现。
- 点 `+` 后应生成绑定该 cwd 的新会话草稿/首条发送上下文，而不只是切换视图。
- 重命名/移除后关闭再打开或重读 `userData/projects.json`，确认持久化结果确实变化；移除项目后目录和会话历史仍在。
- 读取失败时用损坏或不可读的 `projects.json` 复现，确认出现重试而不是空项目列表。
- 搜索无结果和清空搜索各走一次，确认过滤和恢复行为。

## Gotchas

- 界面立刻消失、磁盘上还在是假通过；重命名和移除要读回持久文件并重启确认。
- 移除项目只移除 Scry 入口，不删目录、Git 仓库或历史，别把目录消失当通过。
- 不要为测试手动点原生文件夹选择器；预置 `projects.json` 并注明未覆盖该入口。
- 排序和折叠同时受置顶、pin 和会话索引影响，只测一个项目容易漏混排或重复行。
- 项目读取失败和「确实没有项目」是两种状态，后者不能拿前者掩盖。
- 侧栏协作分组不能改变无关系行的顺序或隐藏子会话；折叠后的子行仍要可访问，等待/失联状态不能显示成已完成，中断不能显示成已停止。
- 调度页不能把定时任务或状态分组混进一级导航；不能只显示任务摘要或另造一套子对话页。点击线程必须经现有 `openProjectChat` / 远端项目选择校验后进入真实会话；查看动作不得触发委派、发送或批准。远端同名项目和不同执行机必须按连接 ID 分开，不能合并根路径。
- 活动子会话必须自动展开且只展开所属组；同 cwd、同 sessionId 的不同 Provider 不能互相误开，显式收起后切换到子会话仍应重新可见，非活动组保持折叠。
