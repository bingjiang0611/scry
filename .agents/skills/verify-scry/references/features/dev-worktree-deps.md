# Scry 开发工作树的依赖复用

## Sub-features

- 同一 Git 仓库的多个开发工作树共用一份已验证的安装模板。每个工作树拥有独立的 `node_modules`。
- 模板从干净安装生成，不从其他工作树复制改过的包、源码或 `.env`。
- 仅开发 CLI 使用。桌面端的工作区选择、首发、取消和清理见 [workspace-branches-worktrees](workspace-branches-worktrees.md)。

## How to get to it (user POV)

- 在可信的 Scry 检出中执行 `./bin/scry-dev deps warm`。它会执行 npm 安装脚本和 Electron 安装器。
- 在同仓库的新工作树执行 `./bin/scry-dev deps restore`。无需先安装 npm 依赖。
- 两个命令都支持 `--json` 和 `npm run --silent devctl --` 入口。

## 怎么验证

- `npm run test:unit -- scripts/dev-cli/deps.test.ts` 和 `npm run typecheck:dev-cli`。小型测试包替代了原生探针，另需实际验证。
- 在两棵空工作树同时恢复，核对模板键相同、目标目录不同、各自的 Vitest 指向本地。缺少可执行链接时不能发布。
- 复制期间刷新模板。检查这次复制使用同一代依赖，安装、校验及其他工作树内的测试都不占用模板切换锁。
- 在一棵工作树改测试副本中的包文件，确认另一棵和模板的内容不变。
- 一边运行 `npm run test:unit -- src/main/source-control/workspace-prepare.test.ts`，另一边用 `./bin/scry-dev app start --provider smoke --home empty` 启动独立实例。完成一轮模拟对话，重启后读回，再按实例 ID 停止。
- 改锁文件、截断模板文件或预先放入目标目录。恢复必须拒绝，已有文件不变。让安装失败，确认原模板仍能使用。
- 禁用 npm 安装脚本时准备应被拒绝。中途退出后重新执行，检查只清理本次工具登记的暂存目录，不能按名前缀批量删除。
- npm 策略文件的相对路径从调用目录解析。模板切换成功后若清理失败，返回成功和 `deps_cleanup_pending` 警告，不能误报模板未更新。
- 丢失目录操作回执时，用目标目录的设备号和 inode 核对实际结果。确认已切换才返回成功及 `deps_publish_reconciled` 警告。无法确认时保留可能含旧模板的暂存目录。恢复操作不替换旧目录，若只剩记录，允许用户删除依赖后重新恢复。

## Gotchas

- 依赖命令需要 Node 22.15+、23.5+ 或 24+ 和 Python 3。macOS 使用同卷 APFS 克隆。Linux 需要支持 `renameat2`，普通复制不保证节省空间。
- 仅支持当前单包 Scry 安装布局。仓库身份、依赖清单、锁文件、项目 npm 配置、PTY 准备脚本、平台、架构、Node 或 npm 变化会使模板失效。
- Git 工作区就绪不代表依赖就绪。恢复不会执行 npm 安装，不会覆盖现有目录或链接。
- 原生模块按运行时分别验证。恢复成功不能替代 Electron 实例和真实工作流验收。
- 先让 Electron 使用指向另一棵树的依赖链接。停实例，移除链接，恢复后验证 Electron 缓存里的包来自当前工作树。同版本的旧安装也不能沿用。
- 仍有实例使用目标依赖或原生模块切换日志未清理时，禁止恢复，保留原记录。中断后先移走已核实的暂存目录，防止残留进程按旧路径发布。
