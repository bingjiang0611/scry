---
name: review-kit-quick
description: 自动完成提交前或开 PR 前的代码审查（CR）：先跑项目本地快测，再自动按改动风险选择 quick 快审或 standard 两阶段审查（Hunter+Verifier），自动加载基线 REVIEW.md 与触发清单，并把报告存进本机工作台。用户说“帮我 CR”“审一下当前改动”“推之前审一下”“用 review-kit 审一下”“审一下分支 X”时使用；不替代平台 CI 或合并授权。
---

# review-kit 自动审查技能（不用记任何命令）

用户只需说“帮我 CR 一下”或“推前审一下”，由 Agent 全程代劳。

## 执行步骤

1. **先跑项目本地快测**（坏代码不浪费 token 审）：
   - 按当前仓库规范执行最快的一套本地检查（例如 TypeScript 项目跑 typecheck + 受影响单测，Python 项目跑静态检查 + 相关测试）。
   - 如果本地检查失败，先修失败项，不直接跑 AI 审查。

2. **一句话自动审查（`review-kit auto`）**：
   - 执行：
     ```bash
     review-kit auto --repo . --source skill
     ```
   - `review-kit auto` 会自动完成全部判断：
     - 有未提交改动 → 自动审工作区；已全部提交 → 自动审 `origin/main..HEAD`；
     - 动到高危路径（如 hooks / runtime / security / 发布脚本 / `REVIEW.md`）→ 自动升级为 **`standard` 两阶段（Hunter + 独立 Verifier）**；普通改动 → 自动走 **`quick` 快速单步审查**；
     - 自动选用本机可用 CLI（`codex` / `agy` / `claude` / `rotom`）；
     - 自动读取基线 `REVIEW.md` 和本机工作台的 Diff 触发清单；
     - 自动把 JSON 报告写入本机工作台目录（不污染源仓库）。
   - 如果用户指定了某个分支（例如“审一下 `origin/feat/xxx`”），追加 `--head origin/feat/xxx`（自动挂只读临时 worktree，不切当前分支）。
   - 如果用户要求严格深审或快审，可显式追加 `--mode deep` 或 `--mode quick`。

3. **简明汇报**：
   - 先给出一行结论：风险档位（`Low/Medium/High`）、审查模式（`quick/standard`）、发现统计（`Important / Nit / Pre-existing`）。
   - 只重点列出 `important` 发现（附 `文件:行`、触发条件与修复建议），提示用户可到 `http://127.0.0.1:8765`（「审查与噪音」页）查看完整过滤漏斗并标注误报。
   - 不因本技能越权执行 `git push`、`approve` 或 `merge`。
