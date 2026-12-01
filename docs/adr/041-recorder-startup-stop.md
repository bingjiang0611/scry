# 041: Honour a stop that arrives before the recorder daemon listens

**Status:** Accepted

A stopping caller has two ways to act on a recorder daemon: `/v1/stop` and the owner marker. During startup it has neither. The child has not published a marker and is not listening, and that window covers all of a directly started `serve` and the Node boot of a `start`. A stop in that window returned `not_running` while the daemon went on to serve for its whole idle window.

The stopper now writes `<socket>.stop-request.json` and waits for one of three pieces of evidence that a start is in flight: the request file disappearing, the listen lock or the start lock being held, or a live owner marker. With evidence it waits up to a second for the acknowledgement and for the process to be gone; the daemon removes the request file at its first checkpoint and that removal is the acknowledgement. Without evidence it withdraws the request and reports `not_running` — the alternative, always waiting, cost a full second on every stop of a workspace that was not running.

The daemon consumes a request before it takes the listen lock and again after `listen` succeeds but before it serves an event. The launcher consumes one too, before it spawns its child, so a stop that raced a `start` is not lost to a child that starts later. An acknowledgement that does not end in a dead process inside the exit budget reports `unknown`, and that request stays for its ten-second lifetime so the slow start still stops itself.

A request only applies to a process that was already there when it was written: the daemon and the launcher compare `requestedAt` with their own start time, with fifty milliseconds of clock margin. Stale requests are removed instead of honoured. Without that, a request left behind by a killed stopper would stop the next daemon that started on the same socket. The pid in the request narrows it further when the marker is already known, and `null` lets any process that was already running claim it.

Rejected: publishing a provisional marker from the launcher only, because a directly started `serve` has no launcher and the boot window stays unwatched; letting the stopper retry the socket only, because that has no bound when startup is slow and reports nothing when the daemon never listens; and waiting the full stop budget on every stop, because it delays the common "nothing is running" answer by a second.

Consequences: a stop with nothing running costs the evidence window (about a quarter second) instead of returning at once, and a start slower than that window is reported as `not_running` while the withdrawn request no longer applies; a stop that overlaps a legitimate start on the same socket stops it; `start` reports `started: false` when its child left during startup or when a stop request claimed the launch.

See [daemon-stop-request.ts](../../src/core/turn-recorder/daemon-stop-request.ts), [daemon-listen.ts](../../src/core/turn-recorder/daemon-listen.ts), [daemon.ts](../../src/core/turn-recorder/daemon.ts) and the [stop during start regression](../../src/cli/recorder-stop-during-start.test.ts).