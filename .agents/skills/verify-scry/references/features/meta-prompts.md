# Meta Prompts

## Sub-features

- 本机提示词库：列表、搜索标题/正文、空库和无匹配空态。
- 新建/编辑：标题最长 120 字、正文必填；未保存修改关闭前确认放弃。
- 删除：删除前确认，删除只影响本机提示词库，不撤销已复制的文本。
- 复制到剪贴板：复制反馈成功/失败，不修改原文或顺序。
- 持久化：写入 `scry.meta-prompts.v1` 本地存储；损坏数据拒绝读取且不覆盖原值。

## How to get to it (user POV)

左侧栏点「Meta Prompts」进入提示词库。顶部搜索；点条目查看详情，点新建/编辑/删除，点复制把正文放到剪贴板。在输入框的 Meta Prompts 菜单也可把提示词插入草稿。

## 怎么验证

- 单测：`npx vitest run src/renderer/meta-prompts.test.ts src/renderer/components/MetaPromptsView.test.tsx`
- 真实 App：启动前清掉继承的 `ELECTRON_RUN_AS_NODE` 与 `SCRY_DAEMON_*`，构建后跑 `node scripts/electron-security-smoke.mjs --dev-meta-prompts-only`；它走真实主进程和本地存储，核对导航、新建、复制、插入草稿、不启动 Provider，以及冷重启后读回提示词。
- 核对副作用：保存后实际写入本地存储并读回；编辑保持其他条目顺序；删除后存储和列表都移除；复制后检查剪贴板或复制反馈失败路径。
- 走空库、搜索无结果、损坏存储读取失败、写存储失败和未保存放弃确认；失败时保留已保存数据。
- 插入草稿时保留原有文本和换行，不发送消息、不修改 Provider。

## Gotchas

- 列表里出现新条目可能是内存状态；重开/读取存储才算持久化。
- 损坏的提示词库不能默默重置为空再保存，否则丢掉用户原数据。
- 复制反馈成功要核对剪贴板真实内容；剪贴板可能含敏感文本，测完恢复。
- 未保存修改不能关闭即丢；确认放弃后才丢弃。
- 搜索只筛选当前库，不应改写顺序或正文。
- 草稿插入后不要把提示词当成已发送任务；仍由用户决定是否发送。
- 隐藏 fixture 不覆盖真实 App 冷重启和剪贴板；用 `--dev-meta-prompts-only` 补真实主进程路径。
