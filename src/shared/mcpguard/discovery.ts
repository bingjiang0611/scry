import { basename } from 'node:path'
import { dirname } from 'node:path'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { statSync } from 'node:fs'
import { inferClient, inferScope } from './launch.js'
import { claudeDisabledSet, normalizeTarget } from './normalize.js'
import { packageServerName, redactUrl } from './redact.js'
import { HOME, baselineServerToolKey, baselineTargetToolKey, escapeJsonPointer, isRecord, parseTomlDocument, samePath, stringValue } from './text.js'
import { type McpServerTarget, type ScanOptions, type ScanReport } from './types.js'

export interface DiscoveryContext {
  cwd: string
  home: string
}

interface DiscoveryResult {
  targets: McpServerTarget[]
  errors: string[]
}

export interface LaunchCommand {
  command?: string
  args: string[]
  commandName: string
}

export function discoverTargets(options: ScanOptions): DiscoveryResult {
  const context = discoveryContext(options)
  const files = new Map<string, { skipParseErrors: boolean }>()
  const addFile = (path: string, skipParseErrors: boolean): void => {
    const previous = files.get(path)
    files.set(path, { skipParseErrors: previous ? previous.skipParseErrors && skipParseErrors : skipParseErrors })
  }
  for (const p of options.configPaths ?? []) addFile(p, false)
  if (options.configDir) {
    if (!existsSync(options.configDir)) throw new Error(`config dir not found: ${options.configDir}`)
    for (const p of findConfigFiles(options.configDir)) addFile(p, true)
  }
  if (options.configPaths === undefined && !options.configDir && !options.serverDir && !options.packageSpec) {
    for (const p of defaultConfigPaths(context)) if (existsSync(p)) addFile(p, false)
  }
  const targets: McpServerTarget[] = []
  const errors: string[] = []
  for (const [file, source] of files) {
    if (!existsSync(file)) throw new Error(`config file not found: ${file}`)
    try {
      targets.push(...parseConfigFile(file, context))
    } catch (error) {
      if (!source.skipParseErrors) throw error
      errors.push(`skipped config file ${file}: ${errorMessage(error)}`)
    }
  }
  if (options.serverDir) targets.push(serverDirTarget(options.serverDir))
  if (options.packageSpec) targets.push(packageTarget(options.packageSpec))
  return { targets, errors }
}

function discoveryContext(options: ScanOptions): DiscoveryContext {
  return {
    cwd: resolve(options.cwd ?? process.cwd()),
    home: resolve(options.home ?? HOME)
  }
}

function parseConfigFile(path: string, context: DiscoveryContext): McpServerTarget[] {
  const json = path.endsWith('.toml') ? parseTomlDocument(readFileSync(path, 'utf8')) : (JSON.parse(readFileSync(path, 'utf8')) as unknown)
  if (samePath(path, join(context.home, '.claude.json'))) return parseClaudeJsonConfig(path, json, context)

  const groups: Array<{ servers: Record<string, unknown>; pointer: string }> = []
  if (isRecord(json) && isRecord(json.mcpServers)) groups.push({ servers: json.mcpServers, pointer: '/mcpServers' })
  if (isRecord(json) && isRecord(json.mcp_servers)) groups.push({ servers: json.mcp_servers, pointer: '/mcp_servers' })
  if (isRecord(json) && isRecord(json.mcp)) groups.push({ servers: json.mcp, pointer: '/mcp' })
  if (isRecord(json) && isRecord(json.servers)) groups.push({ servers: json.servers, pointer: '/servers' })
  const isProjectMcpJson = samePath(path, join(context.cwd, '.mcp.json'))
  const client = isProjectMcpJson ? 'Claude' : inferClient(path)
  const scope = isProjectMcpJson ? '.mcp.json' : inferScope(path, context.home)
  const disabled = isProjectMcpJson ? claudeDisabledSet(context) : new Set<string>()
  const rootBasePath = scope === 'user' ? dirname(path) : context.cwd
  const out: McpServerTarget[] = []
  for (const group of groups) {
    for (const [serverName, raw] of Object.entries(group.servers)) {
      if (!isRecord(raw)) continue
      out.push(
        normalizeTarget({
          raw,
          serverName,
          client,
          scope,
          sourcePath: path,
          sourceType: 'local_config',
          pointer: `${group.pointer}/${escapeJsonPointer(serverName)}`,
          enabled: !disabled.has(serverName),
          rootBasePath,
          workspaceRoot: context.cwd,
          home: context.home
        })
      )
    }
  }
  return out
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseClaudeJsonConfig(path: string, json: unknown, context: DiscoveryContext): McpServerTarget[] {
  if (!isRecord(json)) return []
  const project = isRecord(json.projects) ? json.projects[context.cwd] : undefined
  const groups: Array<{ servers: Record<string, unknown>; pointer: string; scope: string }> = []
  if (isRecord(json.mcpServers)) groups.push({ servers: json.mcpServers, pointer: '/mcpServers', scope: 'user' })
  if (isRecord(project) && isRecord(project.mcpServers)) {
    groups.push({ servers: project.mcpServers, pointer: `/projects/${escapeJsonPointer(context.cwd)}/mcpServers`, scope: 'project' })
  }

  const disabled = claudeDisabledSet(context, json)
  const out: McpServerTarget[] = []
  for (const group of groups) {
    for (const [serverName, raw] of Object.entries(group.servers)) {
      if (!isRecord(raw)) continue
      const pointer = `${group.pointer}/${escapeJsonPointer(serverName)}`
      out.push(
        normalizeTarget({
          raw,
          serverName,
          client: 'Claude',
          scope: group.scope,
          sourcePath: path,
          sourceType: 'local_config',
          pointer,
          enabled: !disabled.has(serverName),
          rootBasePath: group.scope === 'project' ? context.cwd : context.home,
          workspaceRoot: context.cwd,
          home: context.home
        })
      )
    }
  }
  return out
}

export function readBaseline(path: string): Map<string, string> {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
  const out = new Map<string, string>()
  if (!isRecord(raw) || !Array.isArray(raw.tools)) return out
  const fallbackCandidates: Array<{ key: string; hash: string }> = []
  const fallbackCounts = new Map<string, number>()
  for (const item of raw.tools) {
    if (!isRecord(item)) continue
    const targetId = stringValue(item.targetId)
    const serverName = stringValue(item.serverName)
    const toolName = stringValue(item.toolName)
    const hash = stringValue(item.canonicalHash)
    if (targetId && toolName && hash) out.set(baselineTargetToolKey(targetId, toolName), hash)
    else if (serverName && toolName && hash) out.set(baselineServerToolKey(serverName, toolName), hash)
    if (targetId && serverName && toolName && hash) {
      const key = baselineServerToolKey(serverName, toolName)
      fallbackCandidates.push({ key, hash })
      fallbackCounts.set(key, (fallbackCounts.get(key) ?? 0) + 1)
    }
  }
  for (const candidate of fallbackCandidates) {
    if (fallbackCounts.get(candidate.key) === 1 && !out.has(candidate.key)) out.set(candidate.key, candidate.hash)
  }
  return out
}

export function baselineFromReport(report: ScanReport): { schemaVersion: '0.1'; tools: Array<Record<string, string>> } {
  return {
    schemaVersion: '0.1',
    tools: report.targets.flatMap((target) =>
      target.toolFingerprints.map((tool) => ({
        targetId: target.targetId,
        serverName: target.serverName,
        client: target.client,
        scope: target.scope,
        sourcePath: target.sourcePath,
        toolName: tool.name,
        canonicalHash: tool.canonicalHash
      }))
    )
  }
}

function serverDirTarget(dir: string): McpServerTarget {
  if (!existsSync(dir)) throw new Error(`server dir not found: ${dir}`)
  const pkgPath = join(dir, 'package.json')
  let name = basename(dir)
  let pkg: string | undefined
  if (existsSync(pkgPath)) {
    const raw = JSON.parse(readFileSync(pkgPath, 'utf8')) as unknown
    if (isRecord(raw)) {
      name = stringValue(raw.name) ?? name
      pkg = stringValue(raw.name)
    }
  }
  return normalizeTarget({
    raw: { command: 'node', args: [dir], package: pkg },
    serverName: name,
    client: 'server-dir',
    scope: 'explicit',
    sourcePath: dir,
    sourceType: 'server_dir'
  })
}

function packageTarget(spec: string): McpServerTarget {
  const redactedSpec = redactUrl(spec) ?? spec
  return normalizeTarget({
    raw: { command: 'npx', args: ['-y', spec], package: spec },
    serverName: packageServerName(redactedSpec),
    client: 'package',
    scope: 'explicit',
    sourcePath: redactedSpec,
    sourceType: 'package'
  })
}

function findConfigFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  const stack = [dir]
  while (stack.length) {
    const cur = stack.pop() as string
    for (const entry of readdirSync(cur)) {
      const path = join(cur, entry)
      const st = statSync(path)
      if (st.isDirectory()) stack.push(path)
      else if (entry.endsWith('.json') || entry.endsWith('.toml')) out.push(path)
    }
  }
  return out
}

function defaultConfigPaths(context: DiscoveryContext): string[] {
  return [
    join(context.cwd, '.mcp.json'),
    join(context.cwd, '.codex/config.toml'),
    join(context.cwd, '.codex/config.json'),
    join(context.cwd, '.cursor/mcp.json'),
    join(context.cwd, '.vscode/mcp.json'),
    join(context.cwd, '.claude/settings.json'),
    join(context.cwd, '.claude/settings.local.json'),
    join(context.home, '.claude.json'),
    join(context.home, 'Library/Application Support/Claude/claude_desktop_config.json'),
    join(context.home, '.config/Claude/claude_desktop_config.json'),
    join(context.home, '.claude/settings.json'),
    join(context.home, '.codex/config.toml'),
    join(context.home, '.codex/config.json'),
    join(context.home, 'Library/Application Support/Cursor/User/mcp.json'),
    join(context.home, '.cursor/mcp.json'),
    join(context.home, 'Library/Application Support/Code/User/mcp.json'),
    join(context.home, '.vscode/mcp.json'),
    join(context.home, '.codeium/windsurf/mcp_config.json'),
    join(context.home, '.gemini/settings.json'),
    join(context.home, '.aws/amazonq/mcp.json'),
    join(context.home, '.amazonq/mcp.json')
  ]
}
