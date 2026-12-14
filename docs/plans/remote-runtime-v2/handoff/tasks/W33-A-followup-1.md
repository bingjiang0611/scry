# W33-A 收尾回复（核验方 2026-12-14，待维护者转发）

如果维护者还没转发，就原样转发给 W33-A 执行方；已转发的话，执行方回报时按这里的要求逐项核对。

核验方通知（W33-A，PR #313）

W33-B（#312）已经合并进 main，合并提交是 `323e480dc`。#313 和新 main 有两处冲突：
- `src/daemon/mcp/injection-service.ts`
- `src/daemon/mcp/session-injection-host.ts`

`session-ports.ts`、`session.ts` 和 `supervisor.ts` 能自动合并，但语义上也要核对。

请按下面的步骤处理：

1. 把 origin/main 合并进 exec/W33-A。用 merge，不要 rebase，也不要强推。

2. 解决冲突。B 这次进 main 的几处改动都要保留，A 的授权流程也要完整保留：
   - session-injection-host：`releaseProviderSession` / `releaseSession` 先同步拆出匹配的条目、撤销旧凭据，再 `await dispose()`。B 修过一个竞态：异步释放还没结束时并发的 `ensure()` 会让新凭据被误撤销。不能把这个修复改回去。
   - injection-service：
     - 保留 main 的 artifacts 工具组（`userDataDir`、`ARTIFACT_GROUP`、`appSessionKey`）；
     - 保留 B 的 liveHistory 实时分页、`histories.release`，以及不带密钥、不带路径的 `daemon.mcp-revoke` 日志；
     - 保留 A 的授权相关接线。
   - session-source / session-ports / session.ts：B 给 `scry_session_list`、`read`、`wait` 加了「只能访问调用方所在工作区」的检查（`workspaceFrame()` 和 `readState`）。A 新增的状态查询，以及 `awaiting_approval` 状态通过 list/read 暴露的那部分，也要走同样的工作区检查。如果缺了，先写一个会失败的测试再补上。

3. 合并后检查：
   - 每个文件小于 20,000 字节；
   - 边界可达模块不超过 192（B 合并后已经正好是 192，A 要是新增了可达模块，就要先想办法压回去）；
   - typecheck、build、check:* 都通过；
   - 全量 test:unit 通过；
   - 推送后 CI 的必过项（node、unit(1-4)、unit-coverage、daemon-orchestration）全绿；packaged-electron 的失败要逐项和 main 对比，确认一致。

4. 在合并后的最终 SHA 上重跑以下真机场景，旧证据保留到 `attempt-N/`：
   - A1、A2、A3：「本会话」「仅这次」「拒绝」三种选择；
   - A4：过期，可以用仅在 `SCRY_TEST_APP=1` 下生效的时长参数缩短等待，要写明用的变量名和值；
   - A7：关掉头部开关和单独撤销；
   - D1：会话 adopt 后删除，日志里立即出现撤销记录，这一项和 B 的释放修复直接相关；
   - 再加一条：等待授权期间，从另一个工作区的会话调用 list/read 去读这个会话，必须读不到。
   跑完后把 release 名称、INDEX 和报告里的 SHA 统一改成最终 SHA。

完成后在 PR 里写清楚：最终 SHA、CI run 编号、各重跑场景对应的 SHA、冲突是怎么取舍的（逐个文件说明），然后交给我核验。不要合并，不要 approve。

---
补充：回答你的两个问题，另有两项要求

1. 证据：旧的 release 不用补。合并 main 后本来就要重跑，届时新建 `evidence-W33-A-<最终SHA8>`，`fix-grants-handler/` 的三个日志也放进去。旧 release 原样保留，不要删。

2. CI 49263864648：这次失败的是 unit (3) 和 unit-coverage，都卡在 `host-process-orchestration-edge.test.ts` 的「defers >2,000…」这一例，5014ms 超时，不是 daemon-orchestration。
   - 我在本地交替跑了三轮对比：W33-A（4eba4aaa6）分别是 2488、2714、2290 ms，main（323e480dc）分别是 2429、2717、2395 ms。两边一样，这一例变慢不是你的分支造成的。
   - 处理规则：只允许重跑一次，两次的结果都写进 PR。不许调大超时，也不许跳过。如果重跑后还红，就停下来报告，我另外派任务把这个测试改快。

3. A8：不许再请用户拖窗口，用户不参与任何操作。
   - 做法：启动测试实例时加 `--remote-debugging-port`，用 CDP 的 `Browser.getWindowForTarget` 和 `Browser.setWindowBounds` 把窗口设成 900×880，参考 W33-B 做 U2 的方法。
   - 深色、浅色、900 宽三种情况下，确认框、头部和列表上的「待确认」都要截图，再判定。
   - 仍然不许用 osascript，不许动系统设置。

4. 性能：W33-B 已经结束，MEASURING 现在空着。
   - 拿到锁后，在合并 main 后的最终 SHA 和 main 上交替跑 `performance:bench` 加 `budgets.mjs`。
   - 记录当时的负载。负载高就等降下来再跑，不许把高负载下的数字当结论。

做完这四项，连同上面的合并要求一起，交给我核验。
