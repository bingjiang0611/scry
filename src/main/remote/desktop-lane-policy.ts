export type DesktopLaneName = 'control' | 'workbench' | 'terminal' | 'long' | 'status' | 'watch' | 'bulk' | 'events' | 'targetWork' | 'localHistory' | 'localWorkspace'

export const LANE_POLICY: Record<DesktopLaneName, { responseTimeoutMs: number; abortOnCancel: boolean }> = {
  control: { responseTimeoutMs: 30_000, abortOnCancel: false },
  // A write: cancelling the caller must not tear down a write whose bytes may have landed.
  workbench: { responseTimeoutMs: 30_000, abortOnCancel: false },
  // Input is a write: cancelling must not tear down a keystroke that may have landed.
  terminal: { responseTimeoutMs: 30_000, abortOnCancel: false },
  // The OAuth loopback waits 2 minutes for the browser; a test may install a server first;
  // a billing sync reads pages of 20 s each.
  long: { responseTimeoutMs: 5 * 60_000, abortOnCancel: false },
  watch: { responseTimeoutMs: 40_000, abortOnCancel: true },
  status: { responseTimeoutMs: 40_000, abortOnCancel: true },
  events: { responseTimeoutMs: 40_000, abortOnCancel: true },
  targetWork: { responseTimeoutMs: 40_000, abortOnCancel: true },
  bulk: { responseTimeoutMs: 30_000, abortOnCancel: true },
  localHistory: { responseTimeoutMs: 30_000, abortOnCancel: false },
  // A local workspace read can take as long as a bulk read, but it is a read: same
  // bound and cancellation as bulk, on a key of its own so it cannot hold the lane
  // switching (bulk) or quota (status) reads use.
  localWorkspace: { responseTimeoutMs: 30_000, abortOnCancel: true }
}
