import { basename } from 'node:path'
import { join } from 'node:path'
import { resolve } from 'node:path'
import { type LaunchCommand } from './discovery.js'
import { firstPackageAfterSubcommand, firstPackageArgument, normalizedCommandName } from './heuristics.js'
import { containsSecretFieldCredential } from './redact.js'
import { HOME, arrayStrings, escapeJsonPointer, isRecord, samePath, stringValue } from './text.js'
import { type EnvSecretSource, type McpToolDefinition, type RootSource, type Transport } from './types.js'

export function inferClient(path: string): string {
  const p = path.toLowerCase()
  const segments = p.split(/[\\/]+/)
  if (p.includes('claude')) return 'Claude'
  if (p.includes('cursor')) return 'Cursor'
  if (p.includes('vscode')) return 'VS Code'
  if (p.includes('codex')) return 'Codex'
  if (p.includes('windsurf')) return 'Windsurf'
  if (p.includes('gemini')) return 'Gemini CLI'
  if (segments.includes('.amazonq') || segments.includes('amazonq') || segments.includes('amazon q')) return 'Amazon Q'
  return 'custom'
}

export function inferScope(path: string, home = HOME): string {
  if (isHomeUserConfig(path, home)) return 'user'
  if (path.includes('/.vscode/') || path.includes('/.cursor/') || path.includes('/.claude/') || path.includes('/.codex/')) return 'project'
  if (path.includes(`${home}/`)) return 'user'
  return 'explicit'
}

function isHomeUserConfig(path: string, home = HOME): boolean {
  return [
    join(home, '.claude/settings.json'),
    join(home, '.codex/config.toml'),
    join(home, '.codex/config.json'),
    join(home, '.cursor/mcp.json'),
    join(home, '.vscode/mcp.json'),
    join(home, '.codeium/windsurf/mcp_config.json'),
    join(home, '.gemini/settings.json'),
    join(home, '.aws/amazonq/mcp.json'),
    join(home, '.amazonq/mcp.json')
  ].some((configPath) => samePath(path, configPath))
}

export function inferTransport(raw: Record<string, unknown>, command?: string, url?: string): Transport {
  const transport = stringValue(raw.transport)?.toLowerCase()
  if (transport === 'stdio' || transport === 'sse') return transport
  if (transport === 'http' || transport === 'streamable_http') return 'streamable_http'
  if (url) return url.includes('/sse') ? 'sse' : 'streamable_http'
  if (command) return 'stdio'
  return 'unknown'
}

export function inferPackage(command?: string, args: string[] = []): string | undefined {
  const launch = effectiveLaunch(command, args)
  const base = normalizedCommandName(launch.commandName)
  if (base === 'npx' || base === 'uvx' || base === 'bunx') return firstPackageArgument(launch.args)
  if (base === 'npm') return firstPackageAfterSubcommand(launch.args, ['exec', 'x'])
  if (base === 'pnpm' || base === 'yarn') return firstPackageAfterSubcommand(launch.args, ['dlx'])
  return undefined
}

export function effectiveLaunch(command?: string, args: string[] = []): LaunchCommand {
  let currentCommand = command
  let currentArgs = args
  for (let depth = 0; depth < 4 && currentCommand && isEnvCommand(currentCommand); depth += 1) {
    const unwrapped = unwrapEnvLaunch(currentArgs)
    if (!unwrapped.command) break
    currentCommand = unwrapped.command
    currentArgs = unwrapped.args
  }
  return { command: currentCommand, args: currentArgs, commandName: currentCommand ? basename(currentCommand) : '' }
}

function isEnvCommand(command: string): boolean {
  return basename(command).toLowerCase() === 'env'
}

function unwrapEnvLaunch(args: string[]): Omit<LaunchCommand, 'commandName'> {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--') return { command: args[index + 1], args: args.slice(index + 2) }
    if (arg === '-' || isEnvAssignment(arg) || isEnvNoValueOption(arg)) continue
    const option = envValueOption(arg)
    if (option) {
      if (option.splitString) {
        const value = option.value ?? args[index + 1]
        if (!value) return { args: [] }
        const split = splitShellWords(value)
        return { command: split[0], args: [...split.slice(1), ...args.slice(index + (option.value === undefined ? 2 : 1))] }
      }
      if (option.value === undefined) index += 1
      continue
    }
    if (arg.startsWith('-')) return { args: [] }
    return { command: arg, args: args.slice(index + 1) }
  }
  return { args: [] }
}

function isEnvAssignment(arg: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=.*/.test(arg)
}

function isEnvNoValueOption(arg: string): boolean {
  return arg === '-i' || arg === '-0' || arg === '--ignore-environment' || arg === '--null' || arg === '--debug'
}

function envValueOption(arg: string): { value?: string; splitString: boolean } | undefined {
  if (arg === '-u' || arg === '--unset' || arg === '-C' || arg === '--chdir') return { splitString: false }
  if (arg === '-S' || arg === '--split-string') return { splitString: true }
  if (arg.startsWith('--unset=') || arg.startsWith('--chdir=')) return { value: arg.slice(arg.indexOf('=') + 1), splitString: false }
  if (arg.startsWith('--split-string=')) return { value: arg.slice(arg.indexOf('=') + 1), splitString: true }
  if (/^-[uC].+/.test(arg)) return { value: arg.slice(2), splitString: false }
  if (/^-S.+/.test(arg)) return { value: arg.slice(2), splitString: true }
  return undefined
}

function splitShellWords(value: string): string[] {
  const out: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaped = false
  for (const ch of value) {
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (quote !== "'" && ch === '\\') {
      escaped = true
      continue
    }
    if ((ch === '"' || ch === "'") && quote === ch) {
      quote = null
      continue
    }
    if ((ch === '"' || ch === "'") && !quote) {
      quote = ch
      continue
    }
    if (!quote && /\s/.test(ch)) {
      if (current) out.push(current)
      current = ''
      continue
    }
    current += ch
  }
  if (current) out.push(current)
  return out
}

export function extractRootSources(
  raw: Record<string, unknown>,
  command?: string,
  args: string[] = [],
  pkg?: string,
  context: { basePath?: string; workspaceRoot?: string; home?: string } = {}
): RootSource[] {
  const roots: RootSource[] = []
  const addRoot = (value: string, pointer: string): void => {
    roots.push({
      value,
      pointer,
      resolvedValue: resolveRootPath(value, context.basePath ?? context.workspaceRoot ?? process.cwd(), context.home ?? HOME),
      workspaceRoot: context.workspaceRoot ? resolve(context.workspaceRoot) : undefined,
      homeRoot: resolve(context.home ?? HOME)
    })
  }
  const addArray = (value: unknown, pointer: string): void => {
    arrayStrings(value).forEach((root, index) => addRoot(root, `${pointer}/${index}`))
  }
  addArray(raw.roots, '/roots')
  addArray(raw.allowedDirectories, '/allowedDirectories')
  addArray(raw.directories, '/directories')

  const root = stringValue(raw.root)
  if (root) addRoot(root, '/root')

  if (isFilesystemServer(command, args, pkg)) {
    args.forEach((arg, index) => {
      const value = filesystemRootArgValue(arg)
      if (value) addRoot(value, `/args/${index}`)
    })
  }
  return roots
}

export function extractEnvSecretSources(env: unknown): EnvSecretSource[] {
  if (!isRecord(env)) return []
  const out: EnvSecretSource[] = []
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string' && containsSecretFieldCredential(value)) {
      out.push({ key, pointer: `/env/${escapeJsonPointer(key)}`, value })
    }
  }
  return out
}

function resolveRootPath(root: string, basePath: string, home: string): string {
  if (root === '~') return resolve(home)
  if (root.startsWith('~/')) return resolve(home, root.slice(2))
  if (root === '$HOME') return resolve(home)
  if (root.startsWith('$HOME/')) return resolve(home, root.slice(6))
  return resolve(basePath, root)
}

function isFilesystemServer(command?: string, args: string[] = [], pkg?: string): boolean {
  const candidates = [command, command ? basename(command) : undefined, pkg, ...args].filter((value): value is string => Boolean(value))
  return candidates.some((value) => {
    const normalized = value.replace(/\\/g, '/').toLowerCase()
    return /(^|[/@])(?:mcp-server-filesystem|server-filesystem)(?:$|[@/:?#])/.test(normalized)
  })
}

function filesystemRootArgValue(arg: string): string | undefined {
  const value = arg.includes('=') && arg.startsWith('-') ? arg.slice(arg.indexOf('=') + 1) : arg
  if (value === '~' || value.startsWith('~/') || value === '$HOME' || value.startsWith('$HOME/')) return value
  if (value === '.' || value === '..' || value.startsWith('./') || value.startsWith('../')) return value
  return value.startsWith('/') ? value : undefined
}

export function extractTools(raw: Record<string, unknown>): McpToolDefinition[] {
  if (!Array.isArray(raw.tools)) return []
  return raw.tools.flatMap((item) => {
    if (!isRecord(item)) return []
    const name = stringValue(item.name)
    if (!name) return []
    return [{ name, description: stringValue(item.description), inputSchema: item.inputSchema }]
  })
}
