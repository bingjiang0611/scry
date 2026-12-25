import { closeSync, openSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { QoderAuthAccessSnapshot } from '../../shared/qoder-auth-access'

export interface QoderAuthAccessProbeOptions {
  homeDir?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  cwd?: string
}

function absoluteRoot(value: string | undefined, fallback: string, cwd: string | undefined): string {
  const configured = value?.trim()
  if (!configured) return fallback
  return isAbsolute(configured) ? configured : resolve(cwd ?? fallback, configured)
}

export function qoderConfigDir(homeDir = homedir(), env: NodeJS.ProcessEnv = process.env, cwd?: string): string {
  const configured = env.QODER_CONFIG_DIR?.trim()
  if (configured) return absoluteRoot(configured, join(homeDir, '.qoder'), cwd)
  return join(absoluteRoot(env.QODER_CLI_HOME, homeDir, cwd), '.qoder')
}

/**
 * Qoder CLI keeps its saved login in ~/.qoder/.auth/user. macOS App Data protection can deny
 * another app (Scry) access with EPERM; opening and closing the file only probes that access
 * without reading the credential into memory. A configured personal access token is a
 * legitimate non-file credential source, so the file probe is then irrelevant.
 */
export function probeQoderAuthAccess(options: QoderAuthAccessProbeOptions = {}): QoderAuthAccessSnapshot {
  const homeDir = options.homeDir ?? homedir()
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const credential = join(qoderConfigDir(homeDir, env, options.cwd), '.auth', 'user')
  if (env.QODER_PERSONAL_ACCESS_TOKEN?.trim()) return { status: 'ok', canOpenSystemSettings: false, credentialPath: credential }
  let fd: number
  try {
    fd = openSync(credential, 'r')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EPERM' || code === 'EACCES') {
      return { status: 'denied', canOpenSystemSettings: platform === 'darwin', credentialPath: credential }
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') return { status: 'missing', canOpenSystemSettings: false, credentialPath: credential }
    return { status: 'error', canOpenSystemSettings: false, credentialPath: credential }
  }
  closeSync(fd)
  return { status: 'ok', canOpenSystemSettings: false, credentialPath: credential }
}

export function qoderAuthAccessHint(snapshot: QoderAuthAccessSnapshot): string {
  if (snapshot.canOpenSystemSettings) {
    return 'macOS 阻止了 Scry 读取 Qoder 的登录数据：到「系统设置 → 隐私与安全性 → 文件与文件夹」允许 Scry 访问 Qoder 数据，返回后重试'
  }
  return `Scry 无权读取 Qoder 的登录数据：检查 ${snapshot.credentialPath} 的所属用户与读权限后重试`
}

export function qoderAuthAccessError(snapshot: QoderAuthAccessSnapshot): string {
  if (snapshot.canOpenSystemSettings) {
    return 'Qoder 登录数据被 macOS 阻止访问（EPERM）。' + qoderAuthAccessHint(snapshot)
  }
  return 'Qoder 登录数据无法读取（EPERM）。' + qoderAuthAccessHint(snapshot)
}
