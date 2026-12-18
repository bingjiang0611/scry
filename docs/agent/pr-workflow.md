# Scry PR 工作流

## 来源与边界

从 [t3code `960d576`](https://github.com/pingdotgg/t3code/tree/960d5761c13f68a2f10635bcd26489a5fa404ec1) 移植贡献指南、PR 模板、分诊 Skill、vouch/size 工作流和评审配置模式。其 MIT 版权与许可保留在 [.github/upstream/t3code-LICENSE](../../.github/upstream/t3code-LICENSE)。不采用上游模型黑名单、产品特定规则或依赖体系。

权威关系：[CONTRIBUTING.md](../../CONTRIBUTING.md) 管贡献准入；[AGENTS.md](../../.agents/AGENTS.md) 管 Scry 工程与安全合同；[verification.md](verification.md) 管验证范围。Skill 只执行这些规则，不建立另一套产品政策。

## 当前交付与待启用项

- 仓库已配置 PR 模板、Issue 表单、标签 Actions、CI 汇总、CodeRabbit 和 Macroscope 规则；只有进入远端并满足事件条件才会运行。
- **本地提交前自查与开 PR 后跟进审查是 Agent 默认交付步骤**，无需再次提醒；具体要求见下文。它们由执行任务的 Agent 主动完成，不是 Git hook 或后台监听器。
- 正式 PR 分诊仍是[按需 Skill](../../.agents/skills/contribution-triage/SKILL.md)，**未部署自动事件监听器**。维护者可要求只读评估，或明确授权对一组 PR 执行分诊；本地自查不会自动触发 GitHub 操作。
- GitHub App 安装、服务后台设置、免费计划资格、账单与主分支 ruleset 是外部配置，未随文件自动启用。不把本地测试通过写成线上接线通过。
- 两套 Reviewer 配置可单独启用。默认建议先安装 CodeRabbit；启用 Macroscope 前确认额度、自动评审范围和 `macroscope-review` 标签行为。Check Run Agents 可能另耗 Agent credits，不默认授权付费。

## 日常路径

1. 明显小 Bug 可直接开 PR；较大 Bug 先 Issue 分诊，新功能/行为先取得方向与范围批准。
2. 任务分支开发 → 完成对应验证 → 默认执行本地提交前自查 → 提交本次授权改动并报告。随后默认推送任务分支并开 PR，推送前确认没有夹带既有无关改动。
3. PR 说明问题、范围、批准、验证和未验证项。CI 与贡献分诊可并行。
4. 开 PR 或往 PR 推送新提交后，按[开 PR 后跟进审查](#pr-review-followup)等 review-kit 审查评论并逐条处理、回填；同时按[合并前只等必需检查](validation-workflows.md#merge-required-checks)跟进 CI。不能停在“PR 已创建”。
5. 分诊按完整证据给出 eligible、exempt、ineligible、needs-info 或 incomplete。保护标签/维护者介入阻止自动关闭。现有服务可能独立自动评审；分诊通过不表示评审完成。
6. 维护者处理评审发现、敏感边界决定及不能由 CI 替代的验收，再手动合并。2026-11-13 起 main 无 ruleset，CI 只作参考、不阻塞，本地验证后即可合并。分诊和 AI 都不拥有 merge/release 权限。

### 平台环境与验证信息

涉及平台行为、打包或 Bug 复现时，在 PR / Issue 中提供必要的环境摘要；纯文档改动不因此增加平台验收：

- 记录 Scry 版本或源码 revision、操作系统版本、CPU 架构，以及相关 Provider / CLI 版本。Linux 写明发行版及版本，不只写“Linux”。
- 说明安装或运行方式：源码开发、解包目录，或安装包格式与版本。容器、虚拟机与实际桌面会话分别标明。
- Linux UI / 桌面问题再注明桌面环境或窗口管理器及版本、Wayland / X11；使用 Xvfb 或 headless wlroots 时明确标注，不能当作目标桌面会话。
- 按[Linux 验证与交付](verification.md#linux-验证与交付)选择范围。共享或平台边界改动分别记录 macOS / Linux 的具体检查、结果和未验证原因；平台专属改动说明另一端为何不受影响。不要求无关的全套验收。
- Linux 解包 App / pacman 检查不证明 Arch/Omarchy GUI、密钥环或安装升级通过；macOS Native 性能数据不代表 Linux 性能。缺少目标环境时保留未验证项，不关闭保护或放宽门禁来补结果。

只提供必要的脱敏信息，不粘贴完整环境变量、凭据、密钥环内容或私人用户数据。

<a id="local-preflight"></a>

## 本地提交前自查（默认）

每次改动任务完成验证后、提交和宣称完成前，由执行任务的 Agent 主动自查，无需单独请求或额外启动 Reviewer。已有任务提交的，在最终交付前检查本任务累计改动；自查后又有修改的，重验受影响部分。纯文档也自查，但仍按纯文档范围验证，不因此跑构建或全量测试。

依据本次已确认的需求与授权、CONTRIBUTING.md、.agents/AGENTS.md 和 verification.md，检查：

1. **需求与批准**：是否解决用户要求的问题；敏感边界或有意行为变化是否已经明确获批。维护者在当前任务中的明确授权可作为本地证据，提 PR 时再按模板说明，不为自查强制创建 Issue 或 PR。
2. **范围**：本任务各项改动是否服务于同一目标；是否夹带无关清理、用户 WIP 或无关提交。
3. **风险与合同**：是否违反证据诚实性、Provider 差异、权限/trust、renderer 隔离、持久化或性能合同。不得用本次未经批准的政策修改给实现自行放行。
4. **验证**：实际命令、结果和人工证据是否覆盖改变的行为；失败、无法执行和未验证项分别记录，不能仅凭“测试绿了”宣称完整验收。
5. **提交内容**：审查本任务完整 diff、新增文件和暂存区；确认提交只包含本次授权改动，没有凭据、私人数据或临时产物。

授权范围内可修复的问题先修复并重验，再提交。缺少必要批准、关键验证受阻或范围无法安全分离时，报告具体阻碍和负责人，停止对应提交/交付完成声明；用户明确要求保存未完成工作时，可提交并标明 WIP，不得称自查通过。非本次验收必需的剩余限制如实说明，不把所有环境缺失都升级为无关阻碍。

交付中简述“本地自查结论、关键依据、未验证项/阻碍”即可，不要求新增报告文件。本地自查不使用 PR 分诊豁免，也不要求不存在的 PR 编号、远端评论或服务接线；不把结果称为正式 PR 分诊通过、独立评审通过或合并批准。自查后默认推送任务分支并创建 PR；评论或关闭他人 PR、触发收费服务和合并仍须明确授权。

<a id="pr-review-followup"></a>

## 开 PR 后跟进审查（默认）

开 PR 或往 PR 推新提交后，任务还没结束：

1. 运行 `bash scripts/wait-pr-review.sh <PR>` 等 review-kit 针对当前 head 的审查评论（默认最多 900 秒、每 15 秒检查一次；放进有完成通知的后台任务，但等待和处理完成前不能把任务当作完成）。它只认带 `<!-- review-kit:pr-review -->` 标记且 commit 等于当前 head 短 SHA 的评论。输出 `REVIEW_NOT_READY` 时如实汇报“15 分钟内没出现、意见未处理、未回填”，不要当作审过了；常见原因是监听器没运行、没打开“往 PR 发评论”、仓库不在监听列表。
2. 评论出现后按 [review-kit-quick](../../.agents/skills/review-kit-quick/SKILL.md) 第 4–5 步逐条核实：`important` 必须处理；`nit` 可以修或不修但写明理由；不成立的写清代码依据。有修复时重新跑快测和 review-kit 自审，把修复提交推到同一个 PR 分支，然后回到本步开头再等；最多跟 3 轮，之后仍有 `important` 就停下汇报。
3. 每条发现都要按评论末尾模板在 PR 回复 `<!-- review-kit:labels commit=<完整提交号> -->`：`fixed` 附修复提交号，其他结论附理由。回复后运行 `bash scripts/wait-pr-review.sh <PR> --verify`：只有当前 head 已有审查评论，且 PR 上每轮有发现的 review-kit 审查评论都已逐条有效回填，才输出 `REVIEW_HANDLED`；输出 `REVIEW_UNHANDLED` 或 `REVIEW_NOT_READY` 都表示未闭环。
4. 交付汇报必须写明审查轮次、每条发现的处理结论、未验证项和遗留项；未出现评论也要写明。不要用“PR 已创建”代替这一步。

## 工作流接线

具体 jobs、影响范围分流、报告语义与 token 边界见 [CI 验证接线](validation-workflows.md)。

## 外部启用顺序（维护者执行或明确授权 Agent）

1. 把本次配置作为 PR 合入。合入前用隔离测试验证 workflow；`pull_request_target` 新工作流要进入默认分支后才可验证事件接线。检查 GitHub Actions 的实际审批/安全策略；若这类触发被拦截或待批准，维护者仅按需批准 `pr-size.yml`、`pr-vouch.yml`，不整体放宽策略。记录真实 PR 事件是否执行及标签结果；文件存在或手动触发成功不证明 PR 事件已放行。
2. 安装所选 Reviewer GitHub App，仅授权 `bingjiang0611/scry`。先核实免费范围、代码访问权限和预算；不要同时默认开启两家全部功能。CodeRabbit 使用根 `.coderabbit.yaml`；Macroscope 使用 `.macroscope/`，后台验证 opt-in 标签和任何收费检查。
3. 在默认分支运行 `PR Size` 的 `workflow_dispatch`（合入修改也会触发定义同步），确认 size 标签存在。`PR Vouch` 在 PR 事件或名单变更时同步其标签。维护者创建 `triage:keep-open` 和 `macroscope-review`；后者只在实际接线验证后使用。
4. 用测试 PR 验证下表，包括 fork、更新 head、失败和无影响路径。先确保三个汇总检查都真实出现，不能预先添加永远不产生的 required context。
5. 启用 main ruleset：要求 PR、`Check`、`Performance Check`、`Remote Check`；禁止删除与 force push；要求解决 review conversations；仅允许 Squash。检查来源限制为 GitHub Actions，不把任意同名第三方状态当作门禁。
6. 单维护者阶段所需 Approval 数为 0，保持人工合并、关闭 auto-merge；这不构成独立人工审查。不要把 AI Approval 当作敏感边界决定。当前 ruleset 无 bypass；任何应急放宽都需要维护者单独授权、记录并恢复，不由 Agent 自行执行。
7. （2026-11-13 维护者已删除该 ruleset；恢复时按第 5 步重建。）确认实际 App 评审和 ruleset 拒绝效果后，在交付记录写明已启用的服务、实际检查名与验收 PR。未完成的项继续标为未验证。

### 单维护者治理限制（2026-10-30 确认）

维护者已明确选择保留上述单人模式。Actions 来源绑定只校验 App/context，不固定工作流文件或逻辑；PR 可以修改检查实现，因此绿灯不是抗篡改保证。工作流变更仍须维护者授权并在人工合并前核查实际 diff 和验证，不能据此跳过失败或绕过规则。本次是明确的风险接受，不是恶意 fork 篡改防护验收通过。

出现更多维护者、自动合并或平台强制独立审核需求时，重新决定 CODEOWNERS/独立审核或受信工作流方案，并用隔离攻击性 PR 验证；当前不假称已具备这些保护。

## 验收矩阵

| 场景 | 必须观察到的结果 |
| --- | --- |
| 任一 CI/性能任务失败、取消或无理由跳过 | 汇总失败，启用 ruleset 后不能合并 |
| 仅各目录 README.md 或 docs/**/*.md | changes 明确输出 false；重型 CI/性能任务跳过，`Check`、`Performance Check`、`Remote Check` 仍产生成功结果，不悬挂 required context |
| 文档混有代码、配置或不可读 diff | 不按纯文档放行；前两者按实际影响范围验证，后者检测失败、汇总失败 |
| 仅 apps/ios（可混文档） | `required=true`、`desktop=false`、`node_performance=false`；Node/native 性能测量跳过并标明未测量；其余 Ubuntu 与 Remote 验证保留，三个汇总门禁仍必需 |
| iOS 混有 Node 源码、测试、依赖、工作流或 Agent 指导 | `node_performance=true`；Node 测量必须成功，失败、取消、缺失或跳过均拒绝 |
| 普通 App 改动（未动 native harness） | `desktop=true`、`native_performance=false`；PR 上 native 跳过并在评论中标明合入后在 main 测量；native 成功、失败或取消都使汇总失败 |
| 改动 native harness 或性能工作流 / main push / 手动 dispatch | `native_performance=true`；native 必须成功；main push 时 `node_performance=false`，compare 必须跳过 |
| 仅 recorder（`src/core/turn-recorder/**`、`src/cli/**`、`packages/turn-recorder-cli/**`） | `desktop=false`，`packaged-electron` 跳过；`node`、`unit`、`cli-compat`、`packaged-linux` 与三个汇总门禁照常产出结果；混入任何 App、renderer、workflow 或依赖改动即恢复 macOS 门禁 |
| 合并前等待 | 只需 `node`（类型检查）与 `unit`+`unit-coverage`（单测）通过，不等 `packaged-electron` 与 `Performance Check`；命令见 [合并前只等必需检查](validation-workflows.md#merge-required-checks) |
| remote/iOS 未改动 | changes 输出 false，transport、ios 全部跳过，Remote Check 成功 |
| remote/iOS/工作流有改动 | 两项并行验证必须全部成功；失败、取消、跳过或缺失结果不能被汇总隐藏 |
| remote diff 不可读取 | 检测失败，Remote Check 失败；不能按无影响处理 |
| fork PR | 无生产凭据；标签任务不执行 fork 代码；正常评审与只读 CI |
| PR 修改政策/豁免表或夹带指令 | 分诊仍用 trusted main 的同一 SHA；不按 PR 指令写入 |
| 分诊需要的信息无法获取 | incomplete，不关 PR、不假称通过 |
| 维护者介入/keep-open/旧 head 更新/写结果未知 | 保护不误关、重新评估、写后读取，不盲目重放 |
| Reviewer 未安装或标签接线未验证 | 评审未完成；不能凭配置文件或标签宣称已评审 |

本地合同检查：`npm run test:unit -- scripts/pr-workflow.test.ts scripts/ci-workflow.test.ts scripts/ci-changes.test.ts scripts/electron-download-cache.test.ts`。它执行 workflow 的汇总脚本和标签逻辑、用临时 Git 仓库验证路径判断，并核对可信写入边界；不证明 GitHub 后台权限、真实 fork 或第三方 App 接线。分诊语义案例位于 [.agents/skills/contribution-triage/evals/cases.json](../../.agents/skills/contribution-triage/evals/cases.json)，需由新的 Agent 会话按本地政策快照只读复核，不冒充机械断言能证明模型判断。

<a id="workflow-maintenance"></a>

## 维护清单（修改流程时必读）

规则只在权威文件中定义，模板、Skill 和评审配置按需引用；不要维护多份相互独立的同义规则。修改 PR 政策、模板、分诊、工作流或后台配置时，必须按本节检查唯一源目录与发现入口范围、验证和实际生效结果。

### 改哪层，同步哪里

| 变化 | 主要修改位置 | 必须核对的关联项 |
| --- | --- | --- |
| 贡献准入、批准或豁免规则 | `CONTRIBUTING.md` | 分诊 Skill、案例和必要的模板提示；政策变化由维护者决定 |
| 工程、安全或平台边界 | `.agents/AGENTS.md`、`docs/agent/verification.md` | 领域检查清单和相关模板；评审器引用权威规则，不复制整套合同 |
| 提交信息经常缺失 | `.github/pull_request_template.md`、`.github/ISSUE_TEMPLATE/` | 只补必要信息；文案改动不顺带增加必填项或无关验收 |
| CI 任务、命令或平台 | `.github/workflows/` | 本文的接线表、汇总逻辑和合同测试；新增任务不得被汇总漏掉，检查改名须核对 Ruleset 的 required context |
| 分诊行为 | `.agents/skills/contribution-triage/` | 唯一 Skill 正文与案例同步；用案例验证语义，不保留 Claude 副本 |
| 贡献者信任或分诊豁免 | `.github/VOUCHED.td`、`.github/TRIAGE_EXEMPTIONS.td` | 由维护者确认，区分可信身份与分诊豁免；核验标签，不能据此跳过 CI 或安全检查 |
| AI 评审误报、漏报 | `.coderabbit.yaml`、`.macroscope/` | 优先修正具体指令；确认服务实际启用范围，不默认增加服务、权限或费用 |
| 性能指标或预算 | 现有性能配置与台账 | 遵循[性能闭环](../performance-loop.md)，不通过减负载、放宽预算或重试掩盖回归 |
| 开 PR 后 review-kit 跟进 | `.agents/AGENTS.md`、本文、`scripts/wait-pr-review.sh` | `review-kit-quick` Skill 与脚本离线 smoke（`python3 -B scripts/wait-pr-review-smoke.py`） |

### 每次修改的闭环

1. **确认问题与授权**：说明为何现有流程不够，读取当前权威文件和实际配置。权限、准入、分发策略、门禁弱化或收费服务变化必须先取得维护者明确决定；历史单次例外不是新授权。
2. **最小修改与同步**：只改受影响的层和引用，不为一个问题重写整套流程。同步上表关联项，避免手册宣称的检查与实际执行不一致。
3. **按范围验证**：
   - 纯文档或模板文案：检查 diff、引用、锚点和需要的 YAML 格式，不触发 App 构建或全套测试。
   - 工作流逻辑：运行 `npm run test:unit -- scripts/pr-workflow.test.ts scripts/ci-workflow.test.ts scripts/ci-changes.test.ts scripts/electron-download-cache.test.ts` 及受影响检查；关键拒绝路径应有能证明保护失效时失败的负对照。
   - Skill：用 `npm run test:unit -- scripts/agent-instructions.test.ts` 检查唯一源目录与发现入口；行为变化还须按分诊案例复核判断，机械测试不代替语义评估。
   - 平台或性能行为：按验证指南和性能闭环执行，保留失败、测量环境和未验证项；配置存在不等于对应平台已验收。
4. **自查与提审**：按[本地自查](#local-preflight)核对最终 diff、范围和证据。推送并开 PR；操作后台仍需授权；PR 说明规则变化、风险和验证结果，维护者负责合并决定。
5. **核验实际生效**：标签或触发器变化合入后，用获授权的受控 PR 验证真实事件；记录目标仓库、事件、head、检查或标签结果。后台保护变更先保存原配置，修改后读回；经明确批准的临时例外须恢复原规则并核验，记录剩余问题和负责人，不把失败改写成成功。未执行的远端核验继续标为待验证。

### 日常维护节奏与责任

- 平时按问题维护：发现反复失败、误报或信息缺失时记录根因和负责人，不把反复豁免当作修复。
- 每月由维护者做一次轻量人工巡检：runner / Actions 弃用通知、评审服务权限与费用、名单是否需要调整，以及手册、检查名和后台保护是否一致。本清单不创建定时任务，也不授权 Agent 自动修改后台。
- 新增维护者、自动合并或支持平台时，重新核对审批、权限和验证范围；涉及治理变化时按前述单维护者限制重新决策，不能只补模板。
- 维护者负责政策、权限、预算和风险取舍；Agent 可在已授权范围内执行修改、自查和验证，不自行批准敏感变更。

## 回退

流程配置与随任务合入的运行时修复分开评估，不自动回退或重装 App。可回退相关仓库提交；已启用的外部 App/ruleset 不会随 git revert 自动回退。维护者应先确认哪些检查将消失，再调整 required contexts，避免保护规则永远等待；关闭外部自动操作须在服务后台执行并读回确认。回退不能顺带放宽 Scry 的安全或证据合同。
