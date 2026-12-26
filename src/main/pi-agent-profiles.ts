import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { realpath } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { isPiAgentProfileId, isRotomAgentProfileId, providerIdForAgentId } from '../shared/runtime'
import type { DetectedAgent } from './claude-locate'

export type PiAgentProductId = 'pi' | 'rotom'

export interface PiAgentProfile {
  id: string
  label: string
  executable: string
  /** Product identity when a profile id alone cannot distinguish legacy and Rotom entries. */
  providerId?: PiAgentProductId
}

/** A displayed profile may be backed by a registration under its legacy Pi identity. */
export type CatalogPiProfile = PiAgentProfile & { registrationId?: string }

export function profileProviderId(profile: Pick<PiAgentProfile, 'id' | 'providerId'>): PiAgentProductId {
  return profile.providerId ?? (profile.id.startsWith('rotom:') ? 'rotom' : 'pi')
}

const validProfile = (value: unknown): value is PiAgentProfile => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const profile = value as Partial<PiAgentProfile>
  return (isPiAgentProfileId(profile.id) || isRotomAgentProfileId(profile.id)) &&
    (profile.providerId === undefined || profile.providerId === 'pi' || profile.providerId === 'rotom') &&
    typeof profile.label === 'string' && profile.label.length > 0 && profile.label.length <= 120 &&
    typeof profile.executable === 'string' && profile.executable.startsWith('/') && profile.executable.length <= 4_096
}

const execFileAsync = promisify(execFile)

export async function resolvePiLauncherExecutable(executable: string): Promise<string> {
  const canonical = await realpath(executable)
  if (basename(canonical) !== 'mise') return canonical
  const command = basename(executable)
  if (command !== 'pi' && command !== 'rotom') throw new Error('mise 不是 Pi Agent 启动器')
  // mise shims dispatch by argv[0]; realpath alone turns `rotom --mode rpc` into
  // `mise --mode rpc`. Resolve the installed launcher, outside repository config.
  const { stdout } = await execFileAsync(canonical, ['which', command], {
    cwd: homedir(), timeout: 5_000, maxBuffer: 64 * 1024
  })
  return realpath(stdout.trim())
}

// Picker equivalence uses canonical launchers, not labels or versions. Keep IDs intact:
// historical sessions still resolve their saved profile independently of discovery.
export async function canonicalizePiAgentPaths(agents: DetectedAgent[]): Promise<DetectedAgent[]> {
  return Promise.all(agents.map(async (agent) => {
    const providerId = providerIdForAgentId(agent.id)
    if (providerId !== 'pi' && providerId !== 'rotom') return agent
    try {
      return { ...agent, path: await resolvePiLauncherExecutable(agent.path) }
    } catch {
      // Discovery can race with an uninstall. Preserve the entry and its health evidence.
      return agent
    }
  }))
}

// Session history persists profile IDs, so profiles sharing a launcher remain distinct.
export function undetectedPiProfiles<T extends PiAgentProfile>(profiles: T[], detected: Array<{ id: string }>): T[] {
  const detectedIds = new Set(detected.map((agent) => agent.id))
  return profiles.filter((profile) => !detectedIds.has(profile.id))
}

/**
 * Registered Agent Profile identity of one detected Pi launcher.
 *
 * Discovery keeps the historical id (`pi:rotom`) so saved native sessions still resolve,
 * but a conversation send must name a registered profile. Only a single profile whose
 * canonical executable is exactly this launcher qualifies: two profiles on one launcher
 * is ambiguous, and no profile is reported rather than an arbitrary one.
 */
export function registeredPiProfileId(
  agent: { id: string; path: string },
  profiles: readonly PiAgentProfile[]
): string | undefined {
  if (isPiAgentProfileId(agent.id)) return agent.id
  // Callers canonicalize stored executables before comparing (see bootstrap/pi-profiles.ts),
  // so an nvm-style symlink path and the detected real target already name one launcher.
  const matches = profiles.filter((profile) => profile.executable === agent.path)
  return matches.length === 1 ? matches[0].id : undefined
}

export function piProfileForExecutable(executable: string, providerId: PiAgentProductId = 'pi'): PiAgentProfile {
  const canonical = realpathSync(executable)
  if (basename(canonical) === 'mise') throw new Error('请先解析 mise 的 Pi Agent 启动器')
  const stat = lstatSync(canonical)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Pi Agent launcher 必须是普通文件')
  accessSync(canonical, constants.X_OK)
  const name = basename(canonical)
  const prefix = providerId === 'rotom' ? 'rotom' : 'pi'
  return {
    id: `${prefix}:${createHash('sha256').update(canonical).digest('hex').slice(0, 16)}`,
    label: providerId === 'rotom'
      ? (name === 'rotom' || name === 'rotom-launcher' ? 'Rotom' : `Rotom · ${name}`)
      : (name === 'pi' ? 'Pi' : `Pi · ${name}`),
    executable: canonical,
    ...(providerId === 'rotom' ? { providerId: 'rotom' as const } : {})
  }
}

export function createPiAgentProfileStore(userDataDir: string) {
  const file = join(userDataDir, 'pi-agent-profiles.json')
  const load = (): PiAgentProfile[] => {
    if (!existsSync(file)) return []
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(value) || !value.every(validProfile)) throw new Error('Pi Agent Profile 索引损坏')
    return value
  }
  const save = (profiles: PiAgentProfile[]): void => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
    let fd: number | undefined
    try {
      fd = openSync(temp, 'wx', 0o600)
      writeFileSync(fd, `${JSON.stringify(profiles)}\n`)
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      renameSync(temp, file)
    } catch (error) {
      if (fd !== undefined) closeSync(fd)
      try { unlinkSync(temp) } catch { /* temp may not exist */ }
      throw error
    }
  }
  const add = (profile: PiAgentProfile): PiAgentProfile => {
    if (!validProfile(profile)) throw new Error('无效的 Pi Agent Profile')
    save([profile, ...load().filter((item) => item.id !== profile.id)])
    return profile
  }
  const remove = (id: string): PiAgentProfile => {
    const profiles = load()
    const matches = profiles.filter((profile) => profile.id === id)
    if (matches.length !== 1) throw new Error('未找到唯一的已登记 Profile，请重新扫描后再移除')
    save(profiles.filter((profile) => profile.id !== id))
    return matches[0]
  }
  const resolve = (id: string): PiAgentProfile | undefined => load().find((profile) => profile.id === id)
  return { load, add, remove, resolve }
}
