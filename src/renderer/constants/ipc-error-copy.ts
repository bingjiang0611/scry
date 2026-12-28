import { daemonCredentialUnavailableMessage, isDaemonCredentialUnavailable } from '../../shared/background-service'
import { detectRendererPlatform, type RendererPlatform } from '../platform'
import { hideFilesystemPaths, isRedactionPlaceholder } from '../task-title'

/**
 * The wrapper Electron adds to a rejected IPC handler (`error.toString()`): the channel
 * name and the error's class are not user copy. `AgentRuntimeError` is how an in-process
 * start refusal arrives; the daemon's refusal is a plain `Error` with the same message,
 * so both modes read the same once the class is gone. A stringified rejection can carry
 * one more leading `Error: `; the host's own reason (e.g. which side chat holds a delete)
 * is what remains.
 */
const IPC_WRAPPER = /^(?:Error:\s*)?Error invoking remote method '[^']+':\s*(?:(?:AgentRuntime)?Error:\s*)?/
/** The daemon-mode gate's named absence (main/daemon-channel-gate.ts). */
const DAEMON_UNAVAILABLE = /^daemon_capability_unavailable:(.+)$/
/** The background service could not be started or reached (daemon-supervisor, transport). */
const DAEMON_DOWN = /^daemon_unavailable:(\w+)$/
const DAEMON_DOWN_COPY: Readonly<Record<string, string>> = {
  daemon_userdata_owned: '后台服务无法启动：这个数据目录正被另一个 Scry 进程使用'
}

/**
 * One readable line for a failed IPC call. Daemon mode refuses a channel it has not
 * migrated with a named absence; it is shown as "not provided yet", never folded into
 * an empty list or blamed on a local file. `platform` only decides whether the Linux
 * keyring advice is added to a missing-credential refusal.
 */
export function ipcErrorMessage(error: unknown, platform: RendererPlatform = detectRendererPlatform()): string {
  const raw = error instanceof Error ? error.message : String(error)
  const message = raw.replace(IPC_WRAPPER, '').trim()
  if (isDaemonCredentialUnavailable(message)) return daemonCredentialUnavailableMessage(message, platform === 'linux')
  const absent = DAEMON_UNAVAILABLE.exec(message)
  if (absent) return `后台服务尚未提供这项功能（${absent[1]}）`
  const down = DAEMON_DOWN.exec(message)
  if (down) return `${DAEMON_DOWN_COPY[down[1]!] ?? '后台服务无法启动'}（${down[1]}）`
  if (message === 'daemon_not_running') return '后台服务未在运行，请稍后重试（daemon_not_running）'
  // Error attribution stays readable without echoing a bare host path: keep the
  // first line, replace absolute paths with their file name, and bound the copy.
  const first = message.split(/[\r\n]/, 1)[0]!.replace(/\s+/g, ' ').trim()
  if (!first || isRedactionPlaceholder(first)) return '未知错误'
  const line = hideFilesystemPaths(first)
  return line.length > 240 ? `${line.slice(0, 239)}…` : line
}
