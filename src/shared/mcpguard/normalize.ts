import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { type DiscoveryContext } from './discovery.js'
import { extractEnvSecretSources, extractRootSources, extractTools, inferPackage, inferTransport } from './launch.js'
import { canonicalTool, redactArgs, redactSourceSpan, redactUrl, redactedServerName, redactedSourcePath, redactedTarget } from './redact.js'
import { arrayStrings, baselineServerToolKey, baselineTargetToolKey, hashJson, isRecord, portableTargetIdentity, stableId, stringValue } from './text.js'
import { type InventoryTarget, type McpServerTarget } from './types.js'

export function claudeDisabledSet(context: DiscoveryContext, claudeJson?: unknown): Set<string> {
  const disabled = new Set<string>()
  const enabled = new Set<string>()
  const add = (set: Set<string>, value: unknown): void => {
    if (Array.isArray(value)) for (const item of value) set.add(String(item))
  }
  const collect = (json: unknown): void => {
    if (!isRecord(json) || !isRecord(json.projects)) return
    const project = json.projects[context.cwd]
    if (!isRecord(project)) return
    add(disabled, project.disabledMcpjsonServers)
    add(disabled, project.disabledMcpServers)
    add(enabled, project.enabledMcpjsonServers)
  }

  if (claudeJson === undefined) {
    try {
      collect(JSON.parse(readFileSync(join(context.home, '.claude.json'), 'utf8')) as unknown)
    } catch {
    }
  } else {
    collect(claudeJson)
  }
  try {
    const localSettings = JSON.parse(readFileSync(join(context.cwd, '.claude/settings.local.json'), 'utf8')) as unknown
    if (isRecord(localSettings)) {
      add(disabled, localSettings.disabledMcpjsonServers)
      add(enabled, localSettings.enabledMcpjsonServers)
    }
  } catch {
  }
  for (const name of enabled) disabled.delete(name)
  return disabled
}

export function normalizeTarget(input: {
  raw: Record<string, unknown>
  serverName: string
  client: string
  scope: string
  sourcePath: string
  sourceType: McpServerTarget['sourceType']
  pointer?: string
  enabled?: boolean
  rootBasePath?: string
  workspaceRoot?: string
  home?: string
}): McpServerTarget {
  const commandParts = arrayStrings(input.raw.command)
  const command = stringValue(input.raw.command) ?? commandParts[0]
  const args = arrayStrings(input.raw.args).length > 0 ? arrayStrings(input.raw.args) : commandParts.slice(1)
  const url = stringValue(input.raw.url) ?? stringValue(input.raw.endpoint)
  const pkg = stringValue(input.raw.package) ?? inferPackage(command, args)
  const env = input.raw.env ?? input.raw.environment
  const normalizedRaw = env === input.raw.env ? input.raw : { ...input.raw, env }
  const envSecretSources = extractEnvSecretSources(env)
  const rootSources = extractRootSources(normalizedRaw, command, args, pkg, {
    basePath: input.rootBasePath,
    workspaceRoot: input.workspaceRoot,
    home: input.home
  })
  const targetIdentity = portableTargetIdentity(input.sourcePath, input.sourceType, input.pointer, input.workspaceRoot, input.home)
  return {
    targetId: stableId(input.serverName, targetIdentity),
    serverName: input.serverName,
    client: input.client,
    scope: input.scope,
    transport: inferTransport(input.raw, command, url),
    sourceType: input.sourceType,
    sourcePath: input.sourcePath,
    sourceSpan: input.pointer ? { jsonPointer: input.pointer } : undefined,
    command,
    args,
    url,
    package: pkg,
    version: stringValue(input.raw.version),
    repository: stringValue(input.raw.repository),
    envKeys: isRecord(env) ? Object.keys(env) : [],
    envSecretSources,
    roots: rootSources.map((root) => root.value),
    rootSources,
    tools: extractTools(input.raw),
    enabled: input.raw.enabled !== false && input.raw.disabled !== true && input.enabled !== false
  }
}

export function toInventoryTarget(target: McpServerTarget, baseline: Map<string, string>, ambiguousLegacyKeys: Set<string>): InventoryTarget {
  const serverDigest = `sha256:${hashJson(redactedTarget(target))}`
  const serverHasBaseline = hasBaselineForTarget(baseline, target, ambiguousLegacyKeys) || hasAmbiguousLegacyBaselineForTarget(baseline, target, ambiguousLegacyKeys)
  const baselineHasEntries = baseline.size > 0
  const toolFingerprints = target.tools.map((tool) => {
    const canonicalHash = `sha256:${hashJson(canonicalTool(tool))}`
    const targetKey = baselineTargetToolKey(target.targetId, tool.name)
    const legacyKey = baselineServerToolKey(target.serverName, tool.name)
    const previousHash = baseline.get(targetKey) ?? (ambiguousLegacyKeys.has(legacyKey) ? undefined : baseline.get(legacyKey))
    return { name: tool.name, kind: 'tool' as const, canonicalHash, previousHash, changed: previousHash ? previousHash !== canonicalHash : serverHasBaseline || baselineHasEntries }
  })
  const base: Omit<McpServerTarget, 'tools' | 'rootSources' | 'envSecretSources'> = {
    targetId: target.targetId,
    serverName: redactedServerName(target),
    client: target.client,
    scope: target.scope,
    transport: target.transport,
    sourceType: target.sourceType,
    sourcePath: redactedSourcePath(target),
    sourceSpan: redactSourceSpan(target.sourceSpan),
    command: redactUrl(target.command),
    args: redactArgs(target.args),
    url: redactUrl(target.url),
    package: redactUrl(target.package),
    version: target.version,
    repository: redactUrl(target.repository),
    envKeys: target.envKeys,
    roots: target.roots,
    enabled: target.enabled
  }
  return {
    ...base,
    serverDigest,
    toolFingerprints,
    introspection:
      !target.enabled
        ? { status: 'not_run', reason: 'target_disabled' }
        : toolFingerprints.length > 0
          ? { status: 'not_run', reason: 'static_manifest_available' }
          : { status: 'not_observed', reason: 'no_static_manifest_or_baseline' }
  }
}

function hasBaselineForTarget(baseline: Map<string, string>, target: McpServerTarget, ambiguousLegacyKeys: Set<string>): boolean {
  const targetPrefix = `${target.targetId}:`
  const legacyPrefix = `${target.serverName}:`
  for (const key of baseline.keys()) {
    if (key.startsWith(targetPrefix)) return true
    if (key.startsWith(legacyPrefix) && !ambiguousLegacyKeys.has(key)) return true
  }
  return false
}

function hasAmbiguousLegacyBaselineForTarget(baseline: Map<string, string>, target: McpServerTarget, ambiguousLegacyKeys: Set<string>): boolean {
  return target.tools.some((tool) => {
    const legacyKey = baselineServerToolKey(target.serverName, tool.name)
    return ambiguousLegacyKeys.has(legacyKey) && baseline.has(legacyKey)
  })
}
