# 存档与删除

## Sub-features

- 存档：从会话行存档对话/会话，取消排队消息，运行中的会停止；从设置「已存档会话」查看、搜索、筛选、恢复。
- 永久删除：从已存档列表永久删除本地会话或托管对话；先展示删除范围和共享引用，再确认。
- 级联范围：删除托管对话会清理独占归档、侧聊、附件、用量和会话内作品；保留工作区文件、Provider 原生历史和未发送草稿。
- 共享引用：仍被其他对话引用的原生副本整组保留，等引用消失后可重新核对回收，不自动清理。
- 远端存档：远端已存档会话单独列出；主机不可达或版本不支持时显示不可用原因。

## How to get to it (user POV)

在项目列表把会话存档，当前视图会退出。打开「设置」→「已存档会话」，统一对话点「查看对话」回到只读页面，再选择恢复，或点删除副本并核对范围。旧版会话在列表行内恢复或删除。

## 怎么验证

- 单测：`npx vitest run src/renderer/session-archive-effects.test.ts src/renderer/components/ArchivedChatsPanel.performance.test.tsx src/renderer/components/ArchivedRemoteChatsPanel.test.tsx src/main/app-store.test.ts src/main/session-archive.test.ts src/main/session-data-delete.test.ts src/main/session-deletion.test.ts src/main/conversation-deletion.test.ts src/main/conversation-store-discard.test.ts src/main/bootstrap/conversation-delete.test.ts src/main/bootstrap/session-deletion-side-chats.test.ts`
- 真实 App/IPC：`npm run build && node scripts/electron-security-smoke.mjs --dev-unified-conversation-only`，加 `npm run test:conversation:ipc:prebuilt`。
- 存档后核对侧栏、归档索引和相关队列都变化；重启后仍在已存档列表，恢复后回到原项目且能继续发送。
- 删除前预览列出真实范围和共享引用；删除后核对应删记录、侧聊、附件、作品和归档都消失，保留项仍在。
- 存档设置的批量删除入口和确认框必须明确只处理本机旧版存档。只有统一对话或远程记录时，批量删除不可用。`node scripts/desktop-remote-ui-smoke.mjs --session-lifecycle-only` 核对范围和确认动作。
- 删除完成后重启再读，确认没有残影或复活；部分失败要显示剩余范围和失败存储，不能显示完整成功。
- 至少走一次共享副本被保留、引用消失后回收的路径，以及远端不可用/不支持删除的状态。

## Gotchas

- 以前显示「已完成」就点删除会被 `active_session` 拒绝；先等 `activeRuns` 真正清空再测删除。
- 界面行消失不等于磁盘删除完成，删除失败也不能假定未发生；要按预览指纹、结果范围和重启读回核验。
- 删除不删工作区文件和 Provider 原生历史；测试不要把文件被保留误判为失败，也别宣称原生历史已删。
- 存档不等于删除：存档可恢复，删除不可撤销；取消排队和终止运行是存档副作用的一部分。
- 远端删除受主机可达性、版本和共享引用限制；主机离线时不要用本地缓存结果冒充已删除。
- 刚发布的委派子对话即使 0 轮、0 绑定也不是空草稿，普通 `discardEmpty` 要保留；只有失败委派回放或父/子会话删除按归属和预留身份清理未改动的草稿，用户已编辑、外部会话或已建档的实子会话不能删；待执行的 create effect 被删除后，重启或删除接线会继续收敛遗留清理记录。
