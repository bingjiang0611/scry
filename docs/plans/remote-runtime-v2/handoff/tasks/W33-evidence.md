# W33 · 真实界面验收的证据规范

适用于 W33-A、W33-B 以及之后所有用 computer use 在 test 实例上做的验收。核验方只按本文件留下的证据判定，口头描述和「看起来正常」都不算。

## 1. test 实例

- 从被验收的确切提交构建：`npm run build`，再启动隔离实例：`SCRY_TEST_APP=1 SCRY_REMOTE_HOST=0 HOME="$SCRY_TEST_HOME" npx electron . --user-data-dir="$TMP_USERDATA"`（实际用的命令原样记进 `env.json`）。
  - `TMP_USERDATA` 每轮新建，路径写进 `result.json`。
  - 需要 Electron ABI 时，先用 `@electron/rebuild` 重编 `better-sqlite3`；全部跑完后恢复 Node ABI。
- 开跑前核对四件事并记入 `env.json`：
  - `git rev-parse HEAD`，且 `out/` 由该提交构建（记构建时间）；
  - daemon socket 在 `$TMP_USERDATA/daemon/` 下，没有连到 `com.scry.daemon`；
  - 各 Provider CLI 的版本；
  - macOS 版本、芯片架构、`locale`。
- 至少一轮在 `zh_CN.UTF-8` locale 下运行，并使用带中文和空格的工作区路径。缺这个环境就标「未验证」，不用普通 locale 顶替。
- 工作区用临时目录，经目录选择器授权；只授权这个临时目录。

## 2. computer use 的边界

- 只操作 test 实例的窗口。开一个专用桌面空间，屏幕上只放这个窗口和必要的终端。
- 不碰日常 App、真实 `~/.scry`、系统设置，也不碰其他应用里的账号。
- 操作必须是真实点击和键盘输入。可以用 DevTools 或 CDP **读** DOM 来做断言，但不能用脚本改状态、伪造事件，或代替点击。
- 不读、不复制 `SCRY_TEST_HOME` 里的凭据文件。Provider 登录页一律不截图。
- 结束进程只按 PID 和归属核实后逐个停止，不用 `pkill` / `killall`。

## 3. 每个场景的证据

目录 `<场景ID>/`，内容如下：

| 文件 | 要求 |
|---|---|
| `step-NN-<动作>.png` | 每个关键动作前后各一张，只截 test 实例窗口（`screencapture -l <windowid>` 或裁剪到窗口范围），PNG |
| `screen.mp4` | 交互、时序、中断、恢复类场景必须有。H.264 编码，宽 ≤1280，≤60 秒，≤15 MB；开始录制后再操作，结果稳定后再停 |
| `frames/` | 从 `screen.mp4` 每 2 秒抽一帧，关键动作时刻再补一帧，PNG，文件名带秒数 |
| `result.json` | 见下 |
| `log-excerpt.txt` | 只保留与本场景相关的 daemon 日志行（会话、run ID、归属行、限额行）；只放标识符 |
| `ps.txt` | 需要检查凭据时附上：`ps -axww -o pid,ppid,command` 中与 Provider 相关的行，以及在其中搜索凭据的命令和结果 |

`result.json` 的字段：

```json
{
  "id": "H4", "title": "…", "provider": "codex", "providerVersion": "…",
  "commit": "<完整 SHA>", "os": "…", "locale": "…", "userDataDir": "…",
  "startedAt": "…", "endedAt": "…",
  "steps": ["…"], "expected": "…", "observed": "…",
  "verdict": "pass | fail | unverified | blocked",
  "reason": "非 pass 时必填，附错误原文",
  "evidence": [{ "file": "step-03-switch.png", "sha256": "…", "shows": "这张图证明什么" }]
}
```

## 4. 判定规则

- 只有观察结果和预期一致、且证据能证明时，才判 `pass`。「已初始化」「已入队」「退出码 0」「没报错」都不算。
- 判 `fail` 时，先区分产品缺陷还是环境问题：
  - 产品缺陷：先写一条修复前会失败的测试，再修，修完重跑这个场景，旧证据保留为 `attempt-1/`。
  - 环境问题（登录、地区、宿主版本、额度）：判 `unverified`，附错误原文。
- 偶发问题只重跑一次，两次结果都保留。不靠反复重跑凑出 `pass`。
- 截图里不得出现 token、cookie、凭据值或账号邮箱。出现了就打码重截，并在 `result.json` 里注明。

## 5. 交付

- 先写 `INDEX.md`，每个场景一行，列出：ID、结论、Provider、证据文件、备注；文件末尾列出所有非 `pass` 的场景和原因。
- 证据**不进仓库、不推分支**（仓库是公开的）。上传到 GitHub **草稿** release：
  `gh release create evidence-<任务>-<SHA前8位> --draft --title "<任务> 验收证据" --notes-file INDEX.md`
  - 每个场景一个 `<场景ID>.zip`，另附 `INDEX.md` 和汇总的 `results.json`。
  - 单个附件 ≤100 MB，总量 ≤500 MB。
  - **不要发布（publish）这个 release**，也不要打 tag。
- 交付时告诉核验方 release 名称。核验方读完后，再提议是否删除。
- 报告（`handoff/reports/<任务>.md`）里放验收表，链到 release 里的场景，不贴大图。
