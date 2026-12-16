# 2026-12-16 启动与半年历史滚动

## 假设

1. 首屏 hydration 不应被最近文件夹和 catalog health 拖住。
2. daemon 本地 socket 不应等待 provider CLI/模型环境探测。
3. 连续上翻的批次合并上限偏小，导致半年历史需要过多轮 IPC + React commit。
4. 旧历史 prepend 时每轮 `aria-label` 使用窗口相对编号，会让全部旧轮的 memo 失效。

## 改动

- `useWorkspaceState`: `listProjects` 成功后立即 `hydrated`，`recentFolders`/`readCatalogHealth` 独立落定。
- `host-process`: `refreshRemoteProviderSnapshot()` 不阻塞宿主装配。
- `history-older-batch`: 连续上翻预算提高到 12 页 / 1000 items / 1.2M chars / 120ms。
- `transcript` + `parsedSessionTurns`: 每轮携带稳定 `ordinal`，`aria-label` 使用稳定总轮数 ref。

## 验证

本机 macOS，12 核，L2 计时锁。修改前后分别构建，轮换 `out/` 交替测量；长历史脚本每次新建半年 fixture，0 failure。

### 启动（`b4s-startup-timing.mjs --samples 4`，daemon-cold）

| 轮次 | 基线 P50 | 基线 P95 | 改后 P50 | 改后 P95 |
|---|---:|---:|---:|---:|
| 1 | 847.0 ms | 893.1 ms | 787.4 ms | 791.1 ms |
| 2 | 773.6 ms | 779.9 ms | 767.5 ms | 771.4 ms |

daemon-running 两轮 P50 在 385–434 ms 之间波动，未稳定改善。目标 800/500 ms 尚未证明达到。

### 半年历史滚动（`session-switch-draft-bench.mjs --scenario longterm --days 180`）

| 轮次 | 基线总耗时 | 基线最差单页 | 基线批数 | 改后总耗时 | 改后最差单页 | 改后批数 |
|---|---:|---:|---:|---:|---:|---:|
| 1 | 738 ms | 123 ms | 9 | 451 ms | 149 ms | 5 |
| 2 | 798 ms | 132 ms | 9 | 451 ms | 148 ms | 5 |

总耗时改善约 40%，但最差单页从 123–132 ms 增至 148–149 ms（约 +17 ms）。目标 ≤400 ms 尚未达到；最差单页回退需要继续处理。

## 单元与类型检查

- `history-older-batch.test.ts`、`useAgentSession.test.ts`、`useAgentSession-trace.test.ts`、`ChatTranscriptTurns.test.tsx`: 61 passed。
- `npm run typecheck`: node + web 通过。

## 未验证

- 停止响应 150/80 ms、切换 40/25 ms、打开长对话 60/40 ms、输入 16/8 ms。
- 八小时连续运行与长时间 soak。
