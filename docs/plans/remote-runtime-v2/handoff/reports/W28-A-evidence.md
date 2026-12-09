# W28-A · 首轮最终 SHA 全量验收

从 [W28-A.md](W28-A.md) 原样移出，内容未改，只为让报告保持在单文件 20,000 字节以内。返修后的验收仍在报告正文。

最终代码 SHA：`1b0e3e52ef31d26cdbb9a9c8d30c8edf44ed0708`。最终证据目录：`final-1b0e3e52/`。

| 项目 | 结果 | 证据 |
|---|---|---|
| `npm run test:unit` | 通过：974 files passed、6 skipped；7076 tests passed、6 skipped | `final-1b0e3e52/vitest-node.log` |
| `npm run typecheck` | 通过 | `final-1b0e3e52/typecheck.log` |
| `main-import-boundary --strict` | 通过；reachable=192，未增加 | `final-1b0e3e52/import-boundary.log` |
| `daemon-ipc-matrix.mjs --write` | 通过；生成后除本报告外无工作树差异 | `final-1b0e3e52/ipc-matrix.log` |
| `npm run test:shell` | 通过 | `final-1b0e3e52/shell.log` |
| `npm run design:audit` | 通过，无 finding | `final-1b0e3e52/design.log` |
| 开发 App smoke | `--dev`、`--dev-files-only`、`--dev-steer-only` 全部通过 | `final-1b0e3e52/dev*.log` |
| build/package/check | 通过；App 302,510,593 bytes，小于 330 MiB 门限 | `final-1b0e3e52/build.log`、`package.log`、`packaged-check.log` |
| `npm run smoke:electron` | 通过；含 packaged steer、files、remote host、真实 Git/PTTY 工作台 | `final-1b0e3e52/packaged-smoke.log` |
| Swift | 117/117 通过 | `final-1b0e3e52/swift-test.log` |
| iOS simulator build | `BUILD SUCCEEDED` | `final-1b0e3e52/xcodebuild.log` |
| 单文件大小 | 所有改动文件 `<20,000` bytes；最大 19,978 | 最终 diff blob 检查 |

全量单测曾暴露两项独立竞态，均以确定性修复解决、未放宽测试：`side-chat-window-control.test.ts` 的 `fs.watch` 事件可能指向临时文件（`c111be14`，对照 `side-chat-control-fix/negative-control.txt`）；取消 `git worktree add -b` 后残留精确 branch ref lock（`f4706ec0`、`6963c7de`，对照 `source-control-fix/negative-control.txt`）。细节见「返修 1」。

