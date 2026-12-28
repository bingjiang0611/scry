# 远端会话与工作台

## Sub-features

- 远端桌面和 iOS 选择项目名时使用执行机的固定主对话。空项目、会话全部置顶的项目仍可打开。普通会话与项目主对话的历史、草稿和待核对回执各自独立。旧主机不支持时提示更新，不能回落到新建原生会话。
- 远程主对话取得原生会话编号后，项目行下不能多出一个原生副本。动态页的待回答项必须仍在，点击按执行机、目录和已知主对话编号读取，不能出现普通会话的归档菜单。用 `node scripts/desktop-remote-ui-smoke.mjs --scenario=project` 验证跨设备回报和草稿归属。
- iPhone 动态列表保留主对话里的提问和运行，点按后回到所属执行机与项目。其它会话更新时仍能翻页，已完成的回复移出首页或倒回后不会追加到末尾。重新翻到原位置时只显示一份。核对 `apps/ios/Checks/home-sections.py` 和 `apps/ios/Checks/catalog-refresh.py --require-isolation`。
- 手机经桌面转发时，在执行结束且中转桌面重启后查回原请求。相同内容只执行一次，换内容或设备时不能误用回执。主机明确拒绝新请求时仍保留原草稿。若上次是否送达未知，后续一次拒绝不能解除核对要求。

- 打开远端：从「机器」页选目标机和项目进入远端工作区/会话，读取远程历史和运行状态。
- 远端发送与控制：发送、排队、steer、停止、fork、回执未知阻断；控制发送到执行端主机。Rotom 远端会话按 `rotom`/`rotom:default` 解析 Provider 身份，不折叠成 Pi；注册 Profile id 已带 Provider 前缀时不重复拼接。
- 远程创建 Pi 或 Rotom 原生分支时，明确的请求权限、主机策略和原会话权限必须一致允许。检查原 Profile、目录和授权状态，凭据撤销、来源不完整或分支能力已关闭时拒绝执行。
- 远端工作台：总览、文件、Diff、终端、Artifacts 等页签使用远端主机数据和路径，不落回本机。
- 远端会话与项目管理：归档、恢复、删除 Scry 副本、草稿跨重连保留、附件传输限制；侧栏远端项目行支持多端同步的置顶、重命名、移除（不展示 Finder 打开），托管 worktree 会话按 `projectCwd` 归入源项目。
- 版本差异：协议不匹配、旧主机不支持操作、输入回执未知时给出明确原因和阻塞。
- iOS 待发送消息：侧栏、当前任务和历史会话可核实结果，沿用原请求重试，或在主机查无记录后明确选择放回草稿。

## How to get to it (user POV)

打开「机器」，连接目标机，展开项目点会话（或「新建会话」）。在远端对话输入/排队/停止；右侧打开工作台页签；在侧栏或已存档里管理远端会话。

## 怎么验证

- 项目所有线程归档后仍能从已授权目录进入主对话，旧线程只在存档面板出现。用 `ArchivedRemoteChatsPanel.test.tsx` 检查显示和排序。
- 翻到最早一页时，仅在每一页都有完整证据的情况下消除历史不完整提示。含截断、隐藏内容、活动轮次或缺少页级证据的旧主机回包须保留提示。
- iOS 初次离线打开项目后，在同一主机与项目恢复连接应继续读取。切换目标、撤权或绑定失效后不自动打开原项目。旧页读取失败后，刷新相同的最新页不能抹掉失败提示。
- 仅命中主对话标题或 Provider 的搜索仍可在动态页直达这条会话，项目页不应出现没有命中项的空项目。
- iPhone 加载更早消息失败时保留已读内容和翻页位置，可原地重试。授权撤销、项目目标失效或执行机绑定变化时清空旧内容。

- `npx vitest run src/main/remote/project-submit.test.ts src/main/remote/desktop-client-project-chat.test.ts src/main/remote/execution-targets.test.ts src/daemon/host-process-project-chat.test.ts src/daemon/project-chat-history.test.ts src/renderer/remote-project-history.test.ts`。覆盖两台主机同路径、回执重放、授权变化、项目移除和跨项目拒绝。
- `swift test --package-path experiments/remote-g0/swift --filter ProjectChatWireTests`、`python3 -B apps/ios/Checks/catalog-refresh.py --require-isolation` 和 `HomeUITests` 覆盖协议、回读与入口。配对测试还应从项目主对话发送，桌面续聊，再从 iPhone 重开。两端看见两轮，Provider 只收到两次输入。授权失效时，不重发待核对的消息。
- iPhone 从项目切到动态时，待“已完成”分区出现后核对两条宿主确认为完成的会话。中断的会话不能进入该分区。

- 设置刷新失败时，当前任务和历史会话应给出「重试」。核对当前工作区的设置读取成功前，不能按旧数据恢复默认值，也不能清掉有效选项。用 `catalog-refresh.py --require-isolation` 覆盖 Pi、Rotom 和 Codex。用 `ComposerDeadEndUITests/testFailedRotomControlsRetryKeepsDraftAndRequiresPermission` 验证点重试后草稿保留，只有明确选择完全访问后发送按钮才可用。

- 单测：`npx vitest run src/renderer/rotom-provider.test.tsx src/renderer/remote-controls.test.ts src/renderer/remote-prompt-queue.test.ts src/renderer/remote-run-controls.test.ts src/renderer/remote-workbench.test.ts src/renderer/remote-trace.projection.test.ts src/main/remote/desktop-client-session.test.ts src/main/remote/desktop-client-queue.test.ts src/main/remote/desktop-client-receipts.test.ts src/daemon/host-process-remote-session-actions.test.ts`
- 受控 UI：`npm run build && node scripts/desktop-remote-ui-smoke.mjs`，加 `--session-parity-only`、`--composer-history-only`、`--remote-settings-only`、`--session-lifecycle-only`、`--unknown-receipt-only`。
- 本机 host 链路：`npm run build && node scripts/desktop-remote-host-smoke.mjs --dev`；完整跨 SSH 需两台已授权机器，未跑就写未验证。
- 核对副作用：发送/排队/停止确实写入或执行在远端主机，重连、重启或重新打开后历史/队列/状态与主机一致。
- 运行 `node scripts/desktop-remote-ui-smoke.mjs --scenario=runtime`。断线重连后，窄侧栏能区分两个短名称的远端项目。首次悬停时若操作按钮挤窄名称，应可看到全名，主机标签、新建和更多操作仍可用。
- 回执未知时阻止新发送和自动出队，核对并解除只放弃未收到的提交，不重发已收到任务。
- 远端工作台的文件/终端/Diff 读取远端路径；附件超限/协议旧版本不静默降级。 核对手机 MCP 风险项保留问题本身，不能带出宿主路径或凭据键名。
- 手机恢复：在 macOS 跑 `python3 apps/ios/Checks/catalog-refresh.py`。重启后明确拒绝的消息只可移除。未知消息核实后放回原主机、原会话，首条消息放回该主机的新任务。已有文字和附件应保留，合并超限或解码失败时检查草稿与磁盘待发送记录都未丢失。
- 在手机等待期间加附件、切换任务，从侧栏放回时如超限，点「整理等待时添加的附件」，只移除新添的附件后再放回。核对迟到的照片按恢复后的剩余额度加入。切回旧历史页发送时，查主机收到的会话 ID、正文和另一页草稿。恢复后手动改选项目或 Provider，刷新后仍应保留选择。
- 主机连续分配 A、B、C 三个会话 ID 时，只有正在编辑的草稿随会话移动。回到 B，核对原稿仍在。目标已有草稿时，在聊天页和历史页分别切换两份草稿，检查合并超限提示。删减附件后再主动合并或单独发送。单发第一份后再核实放回，第二份的文字和附件保持独立。照片读取时显示进度并暂停发送，切换或轮换时迟到的附件仍属于原会话。读取时关闭会话再打开，仍应显示进度。核对取消、超时和两次读取合并的结果，未读完不能发送缺图消息。
- 照片读取时重新扫描同一台 Mac。仅连接地址变化时保留在途读取。换授权或成功解绑时取消旧读取，即使设备标识相同也不能接收旧回调。授权保存或解绑失败时，原草稿仍能完成读取并发送。
- 从首页切换项目或 Agent Profile 后返回当前任务。控件不符时，手机应阻止发送、保留草稿并提供「恢复会话设置」。原地重试被拒、收到回执但还没有新会话事件、发件箱写入失败时，检查原会话标识和附件仍在。新选的 Profile 可以独立发消息，不能排到原任务后面。
- 放回草稿时分别让发件箱写入和恢复记录清理失败，重启后核对仍能核实原请求，且不会自动生成新发送。
- 用隔离模拟器跑 `ComposerDeadEndUITests`、`ContinuityUITests` 和 `ConversationUITests` 的输入场景。核对打开目录后能看到下一层，选模型保留正文，离线状态只提示未连接，发送按钮不可用。
- `testKeyboardAndModelControlsPreserveDraft` 在点击收起后等待系统键盘消失，限定 1 秒。收起后和选完模型后都要核对两行草稿全文，选择模型不能让键盘重新出现。
- `testHistoryIsCompleteByScrollingWithoutDisclosure` 只在文字进入会话滚动区后检查可点击性。24 次滑动内必须看到全部 8 个标记，并比对整条长输入。
- `testMarkdownTableInLiveOutputAndHistory` 在实时和历史页各左滑一次。应用空闲时表格可能仍在减速，最多等 2 秒核对首列确实左移、末列标题和正文均可点击。只右滑一次并核对首列恢复，不重复手势。
- 在新会话输入一段草稿，收起键盘再打开侧栏。辅助功能只能访问前台控件。点「新建会话」后，搜索框应退出，键盘回到原草稿。拖动侧栏时不能误触创建。
- `ReaderPositionUITests` 覆盖辅助字号下的当前会话和历史页、长回复续发和长历史末尾。向上阅读时展开思考过程不能把位置抢回底部，主动续发后应看见新回复。`HomeUITests` 手动下拉使用调试夹具暂停本机目录缓存写入，放行前不能显示成功，放行后核对提示出现并消失。
- 同一个 Profile 从项目 A 切到 B，分别在 B 读取完成前后返回 A。项目列表命中缓存时也应只看到 A 的斜杠命令，核实放回后可以向 A 续发。 检查切换目录、移除 Profile、迟到的命令读取和错误。命令、加载状态与错误只能出现在匹配的目录、Provider 和 Profile。
- 手机读取 Provider 列表超时后点刷新，确认主机收到新请求，旧请求的迟到结果不改变新列表。用只读目录检查缓存写入失败提示，权限错误不能证明设备已锁屏。
- 手机首次选 Rotom 或 Pi 时，若只列出完全访问、主机未指定默认档位，先显示权限操作，用户确认后才可发送。主机明确指定默认档位时显示实际值。`SheetUITests/testRotomKeepsItsModelsAndRequiresAnExplicitPermission` 覆盖权限、模型、草稿。用 `catalog-refresh.py` 验证仅含目录元数据的刷新不会抹掉原权限，实际档位被移除时先阻止发送，旧版目录和跨项目同样检查。 另核对落盘消息在重开后用项目的实际设置恢复。只拿到服务名单时不能认定原模型可用，同名模型的来源、推理强度或权限不匹配时保留原请求。
- 从主机 A 切到 B 的筛选再打开工具面板，数据与来源都应来自 B。选择全部主机后，工具面板显示实际读取的单台主机。网关仍持有未决回执时保留手机的原请求 ID。下游查无记录不能单独证明可放弃。

## Gotchas

- UI smoke 使用受控远端场景覆盖渲染和路由，不等于真实 SSH 主机；host smoke 和真正跨机步骤要分开报告。
- 结果未知不是失败或成功；不要重发或自动出队来猜结果。
- 手机查无记录仍可能已经执行。放回草稿后再发送会创建新请求。原生离线检查覆盖临时文件和草稿绑定，不能证明 iPhone 联机操作或主机已执行。
- 远端主机较旧时可能不支持项目管理、删除/归档或工作台；`···` 禁用并显示升级原因，不要把禁用态当回归。
- 测试实例通常 `SCRY_REMOTE_HOST=0`；验证远端会话要显式连受控 host，不能污染真实用户的远程连接。
- 远端缓存/准备历史不是当前运行状态；连接断开时不要拿本地缓存断言远程已送达或已完成。
- 运行 `python3 -B apps/ios/Checks/catalog-refresh.py --require-isolation` 核对 Pi 和 Rotom 的首屏历史。订阅页缺后台摘要时只补读一次，补读失败保留原页。直接请求已经包含后台数据时，空摘要不重试。
- 远端 Rotom 的 Provider 标与名称独立于 Pi；历史 `pi:rotom` 远端会话仍按 Pi 身份处理。 委派受理、就绪、失败和结果消费事件可连续订阅，未知类型或乱序回包仍需重新核对。
- 远端 Pi Profile（`pi:default`、`pi:rotom`、`pi:<hash>`）各自保留独立选项，不按本机 launcher 别名折叠。
- 对话模型、模型上游 Provider 与 effort 的发送/路由上限分别为 128/128/64 字符；历史存储按旧 240 上限仍可读取。超限偏好会保留并明确显示为待重新选择，发送前必须由用户改选或清除（没有可选 effort 时也能清除为默认；显式清除后重开不复现旧值），不静默换模型或沿用旧值。
- 待发送的远端 run 过期后取消必须由权威记录，重启从数据库重试，不能只靠内存重试；租约回收要先于过期扫描，权威返回 ok/requeue/throw 未记录取消时不得 void 行或写销账本。fail 也要按权威终态区分：仅 cancelled 才 void/销账，记录 failed 的镜像 failed，已 dispatched/已有终态或非法转换不得虚构终态，行落 failed 且不再热重试；恢复也要认领租约回收后遗留的 voided 过期行。 派发被拒绝后若暂时无法读取终态，只重读权威状态补账，重启从 SQLite 恢复。没有取消证据就不能把作废失败显示成已取消。
