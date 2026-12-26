# 后台任务与后台通知

## Sub-features

- 后台任务面板：轮次里显示运行中的后台任务、命令、任务 ID、观察时间、状态，可展开详情、查看输出、停止；轮次完成后只保留仍运行的任务，已结束的命令不再回显。
- 后台通知：不在当前查看的会话新变为待查看/完成/失败/需要回答时，侧栏底部出现短通知；可打开或关闭。
- 后台服务提示条：后台服务异常/版本不匹配时提示并跳到设置「后台服务」。
- 重启说明：中断或重启后显示可核对说明，不把旧轮次显示成完成。
- 同一次运行收到两次同步回复时，只有较新的请求可以重置列表和确认接收。用 `node scripts/background-work-ui-smoke.mjs` 检查反序返回和断线恢复。
- 通知不是证据：它只是侧栏动态的转述，不替代 trace、归档和运行状态。

## How to get to it (user POV)

运行一个带后台命令的任务，在轮次卡片里展开任务看输出或点停止。让另一个会话在后台结束/等待时，看侧栏底部后台通知；点通知跳到该会话，点 `×` 关闭。服务异常时点顶部提示条进设置。

## 怎么验证

- 核对紧凑卡片的浅色和深色模式。分别在默认与系统减少动态效果时检查，等卡片继承的颜色过渡结束，再读背景、前景、键盘焦点与窄窗溢出。

- 单测：`npx vitest run src/renderer/components/background-work.test.tsx src/renderer/background-notices.test.ts src/renderer/components/BackgroundNotices.test.tsx src/renderer/hooks/useBackgroundServiceNotice.test.ts src/main/background-task-control.test.ts src/daemon/agent-wake-background.test.ts src/main/providers/pi-background-wake.integration.test.ts`
- 渲染夹具：`npm run test:background-ui`（`scripts/background-work-ui-smoke.mjs`）。生产组件在沙箱 fixture 里跑，没有真实 daemon/Provider。
- 真实 App：用真实/受控 Provider 起后台任务，核对 Provider 记录和 run 终态；后台通知用两个会话切换触发。
- 核对副作用：停止请求到达任务且状态/退出信息更新；重开仍显示正确状态；已完成的轮次不显示失败/完成的后台命令，仍有运行中任务时才显示面板；通知只针对未查看会话的新变化。
- 点通知应切到目标会话并清除该通知；关闭后重开不再显示同一条。

## Gotchas

- 隐藏 fixture 通过只说明卡片渲染和交互，不证明任务真的在跑、停止真的生效或 Provider 已退出。
- 后台通知不是系统通知，也不是成功证明；已完成/失败的判定仍看 trace 和持久记录。
- 不要只看通知出现就以为会话状态更新；切回会话后要检查未读、等待和终态。
- 停止后台任务在远端/旧版本可能不可用，要显示不可用而不是假按钮成功。
- 重启说明和旧轮次不能覆盖成新结果；核对原始任务 ID 和重启后的记录。
- 通知只覆盖未查看会话的新变化；已查看或已关闭的通知不能重新出现。
