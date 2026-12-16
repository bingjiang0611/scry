# 043: Session-owned Pi process with independent native continuation runs

**Status:** Accepted

A Pi RPC process is owned by a session, not by one run. The process and its event listener keep running after the foreground run settles. A user request still maps to a foreground run, but a later native lifecycle frame with no foreground run maps to a separate native continuation run. The continuation reuses the normal trace, tool, usage, archive, error and UI pipeline, but never sends a prompt and never creates a user message.

The previous design held the launching run open for up to 30 minutes and queued user input while it waited for the child. That made a background child block ordinary chat. It also bound continuation to a run-scoped handler that was removed when the foreground run settled. Both mechanisms are removed. A foreground run settles when its own model turn settles; the session listener remains attached until the process exits or the provider closes it.

Routing is based on the trusted RPC lifecycle, not on a time window. `agent_start` with no foreground run creates a native binding. Later `message_*`, `tool_execution_*`, `agent_end`, extension UI and Bridge frames are decoded once and routed to that binding. The binding ends on `agent_settled`, a process failure or listener shutdown. Duplicate or out-of-order frames update the same run identity. A foreground and a native turn cannot share a run id.

Native history is archived in one fixed order: archive the trace, read the archived assistant refs, begin the conversation turn with those refs, then settle it with the same refs. This keeps `nativeItems` inside `turn.items` and never rewrites the frozen input. The native turn has no user text, so the projection emits no user message.

The host pushes the result instead of relying on a manual refresh: a conversation-changed data update, the terminal background work for each run that showed a task card, and a turn-done event. Task state, delivery and native continuation remain separate facts. A full `snapshot({})` that misses a tracked task is not completion; an `accepted` delivery is not success; a missing v1 `nativeTurnId` never triggers a host replay. Only a host-owned, negotiated delivery may wake the host.

Real App evidence (isolated Electron, real Pi, Rotom candidate): session `01a27e6d-187f-7052-9ff1-0acb6093a82e` accepted user message `Reply ONE only.` at `10:36:54.563Z` and answered `ONE` at `10:36:55.733Z`; the background `sleep 8` completion arrived at `10:37:07.288Z`, after the chat turn. The agent continued once at `10:37:11.380Z`; the conversation archived two dispatch turns and one native turn, all `accepted`/`completed`, and the task cards reached terminal without a second user message.

Rejected: holding a run open to own the continuation, queueing input until a child finishes, synthesizing a prompt, treating an accepted delivery as terminal, and inferring completion from task disappearance.

Consequences: process lifetime is governed by `PiIdlePolicy`, active work, pending delivery and live native turns, not by a fixed 30-minute wait. A foreground settle does not kill the process. Session identity is `(providerId, sessionId, cwd, agentProfileId)`, so a native event cannot cross projects, profiles or process instances.

See [pi-rpc.ts](../../src/main/providers/pi-rpc.ts), [pi-run.ts](../../src/main/providers/pi-run.ts), [pi-native-turn.ts](../../src/main/providers/pi-native-turn.ts), [native-continuation.ts](../../src/main/bootstrap/native-continuation.ts), [pi-session-observer.ts](../../src/main/providers/pi-session-observer.ts) and [pi-task-state.ts](../../src/main/providers/pi-task-state.ts).
