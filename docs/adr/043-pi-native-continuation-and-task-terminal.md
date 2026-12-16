# 043: Keep a Pi run bound to its native continuation

**Status:** Accepted

A Rotom/Pi subagent result is delivered by continuing the parent Agent in the same native session. The parent reply is not a host prompt and has no second user message. In the isolated App run, session `01a27d99-8459-7678-9b8b-93bc0be7e755` archived at `06:45:48.498Z`, Pi received the notification at `06:46:08.057Z`, and generated reply `99083993` at `06:46:09.969Z`; Scry did not archive it because the launching run had already called `off()` and no handler consumed the native turn.

A Bridge that advertises `resultDelivery` now holds the successful run open after the first settle until the native follow-up settles. The same run-scoped handlers, trace sink, usage aggregation and UI stream therefore project the continuation once, without sending a prompt. A Bridge without native delivery keeps the earlier settle-and-wake behavior, so legacy child processes still report as before. The host wake remains an explicit host-owned, capability-negotiated action; a native acceptance never wakes the host.

Provider task state is projected separately from delivery and continuation. `BackgroundTask` carries the provider-confirmed lifecycle, and a terminal state is rendered as terminal even when the last background phase is `inactive`. An absent row in a full snapshot is not completion, and an accepted delivery is not completion. The Bridge snapshot remains authoritative for rows it does contain; delivery events and the parent continuation are independent evidence.

Rejected: synthesizing a host prompt, because it would duplicate the native turn and add a user message; starting a second run after `off()` in this change, because the held run already owns the existing pipeline and a new run would need a second archive/usage identity; treating `readTasks({})` absence or an accepted receipt as terminal, because neither proves the task ended.

Consequences: while a native continuation is expected, the run reports waiting for the child and new input is queued rather than starting a second turn; the wait is bounded at 30 minutes and ends early on transport failure or stop. A native continuation is archived once; duplicate lifecycle frames update the same task record. Whether a future session-level receiver after `off()` is needed for long-running children remains a separate design question.

See [pi-run.ts](../../src/main/providers/pi-run.ts), [pi-run-success.ts](../../src/main/providers/pi-run-success.ts), [pi-session-observer.ts](../../src/main/providers/pi-session-observer.ts), [pi-task-state.ts](../../src/main/providers/pi-task-state.ts) and [background-work.ts](../../src/shared/background-work.ts).
