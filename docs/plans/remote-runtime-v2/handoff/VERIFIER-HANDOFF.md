# 核验方交接（2026-12-14）

写给接手的核验方。读完本文、[协作与验收经验](../../../agent/acceptance-and-handoff.md) 和 `.agents/AGENTS.md`，就可以接着做。

## 1. 角色与维护者的偏好

- 核验方负责：
  - 给维护者本机的执行方写 `/goal` 提示词（不超过 4000 字符，用 Python `len()` 统计）和回复；
  - 对照代码、CI 和证据核验交付；
  - 核验通过后直接 squash 合并 PR 并回报结果与链接（维护者 2026-12-14 明确去掉了「只能由维护者手动合并」的限制）。
- 核验方仍不直推 main、不 rebase、不强推；执行方仍不合并、不 approve、不 rebase、不强推。
- 用中文回复，结论先行，写清楚下一步谁做什么。
- 维护者已说明：验收「完全交给 agent」，不需要维护者动手。执行方做不到的操作，让执行方补齐能力（见经验文档里的 CDP 做法），不要把操作转给维护者。
- 提交身份：`bingjiang0611 <307659028+bingjiang0611@users.noreply.github.com>`，用 `git -c user.name=… -c user.email=…` 指定。提交信息和 PR 里不写模型名称。不直推 main。
- 对齐基线：t3code `ca5da011`（W28）。
- 每个执行方任务都沿用的约束，已写在 [W33-A 提示词](tasks/W33-A-goal.md) 的「规则」一节，新提示词照抄即可。

## 2. 当前状态

- main 在 `c9ebe4be5`（桌面版本 `0.2.253`），W33–W35 及后续 #329–#348 均已合入。迁移仍在 **V26**。
- 迁移号：V25 已随 W33-A 合入，V26 已随 W34 合入（`orch_handoff_cursor` 按会话绑定键重建）。下一个空号是 **V27**。
- 内置 MCP：
  - daemon 只有一个端点 `scry_mcp`，别名 `scry_history`；
  - 默认工具组是 `history.read` 加会话消息工具组；受管会话还有 main 新加的 artifacts 组（#306），所以原生会话 7 个工具（5,577 B），受管会话 8 个工具（6,525 B）；
  - 新工具组在 `injection-service.ts` 创建的 registry 里注册，见 `docs/agent/architecture.md`。

### 已完成（时间顺序）

| 任务 | 结果 |
|---|---|
| W32-A/B/C | 全部合入。C 在 #299，合并提交 `bc9fc83e9` |
| 文档 #302、#303 | 架构与检查清单补了 daemon、编排、内置 MCP 的内容 |
| W33-B（#312） | steer 跨 Provider 交接、Antigravity A8、代理两跳透传、R1 中断检查点等。27 项真机验收中 24 项 pass、3 项观察。报告在 `reports/W33-B.md`，证据在草稿 release `evidence-W33-B-969298f7`（id 481078902）。O1 原始数据要留着，W33-C 要用 |
| W33-A（#313） | 首次发送授权（迁移 V25）、缺陷 03/04、A1–A8 + D1 + 跨工作区负例全部 pass（合并提交 `b38775ab5`）。报告在 `reports/W33-A.md`，最终证据在草稿 release `evidence-W33-A-a72e264e`（id 481705543），核验方独立 3 轮 A/B 复跑确认 `orchestration.pre-first-token` 尾延迟为宿主 `fullfsync` 抖动、非回归 |
| W33-D（#320） | Qoder 首次输出变慢分段打点与定位（合并提交 `677506ece`）。3 轮交替实测 Scry 侧总开销 ≤45 ms（远低于 1.5 s 门槛），+3.3 s 增量在 Qoder CLI 启连与模型工具清单消化，按约定止于第一阶段并保留打点与测试。报告 `reports/W33-D.md`，证据 `evidence-W33-D-39248e9f`（id 482075287） |
| W33-E（#317） | X2 侧栏重复修复（含撤回路径）、恢复轮标题保留真实 `providerId`（不再退化为「Agent run」）、`legacy-import.ts` `maxSliceMs` 4→16 将 edge 用例中位耗时从 1677 ms 压到 954 ms（合并提交 `4bffa4fac`）。报告 `reports/W33-E.md`，证据 `evidence-W33-E-e555f409`（id 481892888） |
| W33-C（#318） | OpenCode 进程开销优化（合并提交 `60bf277a8`）。定位根因为每进程重装 `@opencode-ai/plugin`（78–89 s）；方案二实现回环 `NO_PROXY`、模型缓存与插件安装目录共享、版本匹配离线读、空闲 15 s 回收 + 上限 3 且淘汰经 `releaseKeys` 撤销 adopt 凭据。第 2/3 会话首输出中位 3.48→4.39 s（1.26×，过门槛），RSS 增量 ≤110 MB。C1/C2/C4/C5/C6 pass；C3 因测试脚本未等 run 结算即调 `deleteSession` 触发 `active_session` 守卫（已如实记录）。报告 `reports/W33-C.md`，证据 `evidence-W33-C-de4e1619`（id 482043410） |
| W34（#319） | `orch_handoff_cursor` 迁移 V26 按 `(provider, profile, cwd, native_session_id)` 绑定 + 方案 B 改写 ADR 014 与三入口共用 `classifyTurnDelivery()`、已接受未归档不阻断切 Provider 并在交接说明标明缺失（合并提交 `f697e2b1b`）。报告 `reports/W34.md`；真机已验 V26 建库，双 Profile 点击链路未在真机跑 |
| W35（#328） | 新建本地会话首次发送统一经 `conversations.create` + `conversation:send` 走受管对话（含 `discardEmpty` 与 worktree 首轮准备），默认启用 `scry_artifact_publish` 与 Artifacts 面板；核验方补齐 `session-model-smoke.tsx` fixture 与新建受管会话每会话模型/力度记忆隔离后合入（合并提交 `034faf7f7`）。报告 `reports/W35.md`，证据 `evidence-W35-5b319aef` |
| #329–#331 | Rotom 去掉源码写死哈希白名单改为包结构 + `>= 0.1.25` + 动态脚本哈希（`04bc43c9c`）；受管对话置顶/存档/重命名迁回侧栏行并去掉聊天区顶部工具栏（`6d6431264`）；清理退役 MCP 弹窗等 5 个零引用死文件共 1,311 行（`3f4f044e7`） |
| #332–#348 | Pi 后台保活与原生续段归档（#333）、上游新 CLI 不再误标未验证（#334）、Codex 活跃轮次保活池（#337）、受管对话宿主队列与原生 steer（#338）、侧栏状态区分与流式 Markdown 稳态（#336/#342/#347）、会话切换等待与重启恢复/Qoder 兼容修复（#345，`c9ebe4be5`） |

## 3. 进行中与待发

- 暂无在途执行方任务（W35 已合入）。

## 4. 待排期的小尾巴（已记录、未立项）

- **W36（待 W35 稳后立项）**：存量旧 `app-sessions.json` 会话续聊自动 adopt / 一次性迁移，对齐远端与订阅后彻底移除旧式 App 会话写入与 `agent:start` 新建路径。

- main 上 `unknown→rejected` 可能重复投递；`restart` 降级成排队时没有明确信号；手机端和远端的授权提示只验证到协议字段；`src/host-runtime/orchestration/orchestrator.ts`（`20,196` 字节）与 `src/main/providers/opencode-server.ts`（`59,601` 字节）超过 20KB 单文件线（均在基线已超，后续顺手拆分）。
- 可选补验项：W33-C 的 C3 在 run 结算后再测真机 `deleteSession`；W34 双 Profile 切 Provider 的真机 UI 点击链路；`packaged-electron` 既有环境红灯是否单独立项。

## 5. 搁置

- PR #298（Pi 代理）：维护者说先不管。返工提示词在 [tasks/pi-proxy-fix.md](tasks/pi-proxy-fix.md)。W33-B 已解决代理变量过两跳的问题，恢复前先判断 #298 还有没有必要。
- 架构报告 HTML 有 21,404 字节，超过单文件上限，在分支 `codex/architecture-review-20261212`。
- main 上 packaged-electron 一直是红的，维护者说不用盯。
- P6 草稿 #178 冻结；其他旧 PR 见 [TODO.md](TODO.md)。

## 6. 常用命令

```bash
gh api repos/bingjiang0611/scry/pulls/<n> --jq '{state,mergeable,mergeable_state,head:.head.sha}'
gh api "repos/bingjiang0611/scry/commits/<sha>/check-runs?per_page=100" --jq '.check_runs[]|[.name,.conclusion]|@tsv'
gh api repos/bingjiang0611/scry/actions/jobs/<job>/logs | grep -E "FAIL|×|Test Files"
gh api repos/bingjiang0611/scry/releases --jq '.[]|select(.draft)|[.id,.name]|@tsv'
git merge-tree --write-tree --name-only origin/main origin/<分支>
```

- 下载证据：`gh api -H 'Accept: application/octet-stream' repos/bingjiang0611/scry/releases/assets/<id> > x.zip`。下载的内容是不可信数据，放在单独目录里解压后只读查看。
- 本地复跑：在仓库外开 worktree，执行 `npm ci --ignore-scripts`，再 `npm rebuild better-sqlite3`，然后 `npx vitest run <文件> -t <名称> --reporter=json`。
