---
name: review-kit-retro
description: 定期复盘 review-kit 过去的审查效果，不需要人工标注：按“审查之后代码有没有改”自动判定每条发现是被修了、还留在代码里、还是本来就不成立，并找出审过却漏掉的缺陷，最后给出规则改动建议。用户说“复盘一下 review 效果”“看看最近的审查准不准”“review 有没有漏报/误报”“优化一下评审规则”时使用；必须在保存工作台数据的那台机器上执行。
---

# review-kit 审查复盘技能

复盘的人不是写代码的人，也不是当时审查的人。只根据代码历史下结论。

## 前提

- 报告和账本存在运行工作台 / PR 监听的那台机器的 `~/.config/review-kit/` 下。**只能在那台机器上跑**；在别的机器上跑会看到 0 份报告，这时直接告诉用户，不要编结论。
- 提交前的工作区快审（`quick`，未提交内容）没有保存当时的代码快照，无法复盘，命令会把它们计入 `uncommitted_review` 并跳过。能复盘的是针对提交范围的审查（PR 监听、`--base/--head` 审查）。

## 执行步骤

1. **更新主分支的远端引用**（只读，不改工作区）：
   ```bash
   git fetch origin
   ```

2. **跑复盘**（在目标仓库目录里）：
   ```bash
   review-kit retro --repo . --base origin/main --runner claude
   ```
   - `--runner` 换成本机可用的 CLI（`codex` / `agy` / `claude` / `rotom`）。它是独立的复核者：读后续 diff 和当前代码，对每条发现给出 `fixed` / `still_present` / `wrong` / `unclear`。
   - 不带 `--runner` 则零 Token，只看“被指出的那几行后来有没有改”，这时不会也不能判定任何一条发现是错的。
   - 已复盘过的发现不会重复判定；复盘账本是 `retro_outcomes.jsonl`，与标注账本 `outcomes.jsonl`（改代码的 Agent 自报 + 人工）分开。**复盘者不要往标注账本里写**，否则就成了自己核对自己。
   - 还没合并、且不满 7 天的审查算“未定论”，留到下次。

3. **向用户汇报**，按这个顺序：
   - **真实且仍在代码里的问题**（`still_present`）：逐条列 `文件:行` 和证据。这是最值得人看的部分。
   - **被采纳的比例**：多少条发现之后代码改了。
   - **被证伪的发现**（`wrong`）：归纳成几类，这是噪音来源。
   - **审过却漏掉的缺陷**（`missed`）：哪个提交、后来被哪个 fix 修的。
   - **改代码的 Agent 自报的标注靠不靠谱**：多少条能和代码对上账，哪些互相矛盾（说修了但没改、说不成立但问题还在）。矛盾比例高时，日常的采纳率和噪音率就不能信。
   - **漏斗**：各模式下核验者拦掉的比例；长期为 0 说明核验没起作用。
   - 样本少于 20 条时明确说“只能看方向”。

4. **提出规则改动**（每次只改一处）：
   - 某一类发现反复被证伪 → 在 `REVIEW.md` 里写明这类不要报。
   - 出现 `missed` → 在 `.review/checklist.json` 加一条触发项，并把输出里的 `proposed_case` 交给用户确认后追加到 `.review/eval/cases.jsonl`。
   - 改动前后各跑一次评测并比较，结论是 `reject` 或 `tradeoff` 就不要提交这次改动：
     ```bash
     review-kit eval --repo . --runner claude --out /tmp/retro-eval-after.json
     review-kit eval-diff <改动前的评测结果> /tmp/retro-eval-after.json --format markdown
     ```

5. **交付方式**：规则改动一律开 PR 让人审批。评审标准从主分支读取，所以不合并就不会生效。

## 边界

- 不合并任何 PR，不把风险策略从 `observe` 改成 `enforce`。
- 不顺手修 `still_present` 的问题，除非用户明确要求。
- `wrong` 必须有代码证据；“没人理会”不等于“说错了”。
