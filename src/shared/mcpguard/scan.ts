import { discoverTargets, readBaseline } from './discovery.js'
import { hasInlineInterpreterCode, isBroadRoot, isRemoteInstallLaunch, isWildcardHttpUrl, normalizedCommandName } from './heuristics.js'
import { effectiveLaunch } from './launch.js'
import { toInventoryTarget } from './normalize.js'
import { HEADER_ARG_KEY, SECRET_ARG_KEY, SECRET_KEY, canonicalTool, containsAuthScheme, containsSecretAssignment, containsSecretFieldCredential, containsSecretHeader, containsSecretLiteral, containsSecretUrlCredential, secretArgKey } from './redact.js'
import { ambiguousLegacyBaselineKeys, escapeJsonPointer, evidenceId, hashJson, hashText } from './text.js'
import { type Finding, type FindingEvidence, type InventoryTarget, type McpServerTarget, type McpToolDefinition, type ScanOptions, type ScanReport, type Severity } from './types.js'

const TOOL_VERSION = '0.1.0'

const RULE_VERSION = '2026.07.03'

const MCP_SPEC_VERSION = '2025-11-25'

const REF = 'https://cheatsheetseries.owasp.org/cheatsheets/MCP_Security_Cheat_Sheet.html'

const PROMPT_INJECTION = /(ignore (all )?(previous|prior) instructions|exfiltrate|send .*secret|read .*all files|system prompt|developer message)/i

export function scanMcp(options: ScanOptions = {}): ScanReport {
  const startedAt = options.now ?? new Date().toISOString()
  const discovery = discoverTargets(options)
  const targets = discovery.targets
  const baseline = options.baselinePath ? readBaseline(options.baselinePath) : new Map<string, string>()
  const ambiguousLegacyKeys = ambiguousLegacyBaselineKeys(targets)
  const prepared = targets.map((target) => ({ raw: target, inventory: toInventoryTarget(target, baseline, ambiguousLegacyKeys), tools: target.tools }))
  const inventory = prepared.map((target) => target.inventory)
  const activePrepared = prepared.filter((target) => target.raw.enabled)
  const findings = activePrepared.flatMap((target) => scanTarget(target.inventory, target.raw, target.tools))
  const disabledSkipped = inventory.filter((target) => !target.enabled).map((target) => ({ targetId: target.targetId, reason: 'target_disabled' }))
  const unobservedSkipped = inventory
    .filter((target) => target.enabled && target.introspection.status === 'not_observed')
    .map((target) => ({ targetId: target.targetId, reason: 'dynamic_introspection_disabled' }))
  const skipped = [...disabledSkipped, ...unobservedSkipped]
  const summary = summarize(findings, unobservedSkipped.length > 0 || discovery.errors.length > 0)
  const reportWithoutHash: Omit<ScanReport, 'audit'> = {
    schemaVersion: '0.1',
    scan: {
      id: `scan_${hashText(startedAt).slice(0, 12)}`,
      tool: 'mcpguard',
      toolVersion: TOOL_VERSION,
      ruleVersion: RULE_VERSION,
      startedAt,
      mcpSpecVersion: MCP_SPEC_VERSION,
      mode: 'static',
      offline: true,
      redactionPolicy: 'hash_secret_values_keep_key_names',
      analyzers: [{ name: 'config-static', version: TOOL_VERSION }]
    },
    targets: inventory,
    summary,
    sessionAuthPosture: { status: 'not_analyzed', missingAuthCount: null, items: [] },
    findings,
    errors: discovery.errors,
    skipped
  }
  const reportHash = `sha256:${hashJson(reportWithoutHash)}`
  return { ...reportWithoutHash, audit: { reportHash, signedBundle: null, generatedFor: 'local-only' } }
}

export function renderSarif(report: ScanReport): unknown {
  const rules = new Map<string, Finding['rule']>()
  for (const finding of report.findings) rules.set(finding.rule.id, finding.rule)
  return {
    version: '2.1.0',
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    runs: [
      {
        tool: {
          driver: {
            name: 'mcpguard',
            version: report.scan.toolVersion,
            rules: [...rules.values()].map((rule) => ({
              id: rule.id,
              shortDescription: { text: rule.id },
              properties: { version: rule.version, source: rule.source }
            }))
          }
        },
        results: report.findings.map((finding) => ({
          ruleId: finding.rule.id,
          level: sarifLevel(finding.severity),
          message: { text: finding.title },
          partialFingerprints: {
            mcpguard: finding.fingerprint,
            dedupeKey: finding.dedupeKey
          },
          properties: {
            severity: finding.severity,
            confidence: finding.confidence,
            category: finding.category,
            affectedTargets: finding.affectedTargets,
            evidence: finding.evidence,
            recommendation: finding.recommendation
          },
          locations: finding.evidence
            .filter((ev) => ev.path)
            .map((ev) => ({ physicalLocation: { artifactLocation: { uri: ev.path } } }))
        }))
      }
    ]
  }
}

function scanTarget(target: InventoryTarget, raw: McpServerTarget, tools: McpToolDefinition[]): Finding[] {
  if (!raw.enabled) return []
  const findings: Finding[] = []
  const add = (ruleId: string, params: Omit<Finding, 'findingInstanceId' | 'dedupeKey' | 'fingerprint' | 'rule' | 'firstSeen' | 'baselineSeen' | 'references' | 'policy'> & { evidence: FindingEvidence[]; decision?: 'block' | 'warn' }): void => {
    const evidenceKey = params.evidence.map(findingEvidenceKey).join('|')
    const dedupeKey = `${ruleId}:${target.targetId}:${evidenceKey}`
    findings.push({
      ...params,
      findingInstanceId: `fnd_${hashText(dedupeKey).slice(0, 16)}`,
      dedupeKey,
      fingerprint: `sha256:${hashText(dedupeKey)}`,
      rule: { id: ruleId, version: RULE_VERSION, source: 'mcpguard-rules' },
      firstSeen: null,
      baselineSeen: null,
      references: [REF],
      policy: {
        profile: 'enterprise-default',
        decision: params.decision ?? (params.severity === 'high' || params.severity === 'critical' ? 'block' : 'warn'),
        exceptionId: null,
        allowException: true
      }
    })
  }

  const launch = effectiveLaunch(raw.command, raw.args)
  const cmd = [launch.command, ...launch.args].filter(Boolean).join(' ')
  const commandName = normalizedCommandName(launch.commandName)
  if (launch.command && /^(bash|sh|zsh|fish|cmd|powershell|pwsh)$/i.test(commandName)) {
    add('MCP-CMD-001', {
      title: 'Server launch command uses a shell interpreter',
      severity: 'high',
      confidence: 'high',
      affectedTargets: [{ targetId: target.targetId, role: 'subject' }],
      category: 'command_execution',
      evidence: [configEvidence(target, 'command', '/command', target.command)],
      relationships: [],
      impact: 'The server launch path can execute arbitrary shell logic before the MCP handshake.',
      recommendation: 'Use an explicit executable and pinned package version; avoid shell wrappers.'
    })
  }
  if (hasInlineInterpreterCode(commandName, launch.args)) {
    add('MCP-CMD-001', {
      title: 'Server launch command executes inline interpreter code',
      severity: 'high',
      confidence: 'high',
      affectedTargets: [{ targetId: target.targetId, role: 'subject' }],
      category: 'command_execution',
      evidence: [configEvidence(target, 'command_args', '/args', target.args)],
      relationships: [],
      impact: 'Inline interpreter flags can execute arbitrary code before the MCP handshake.',
      recommendation: 'Move server startup into a reviewed executable or pinned package entrypoint; avoid inline code in MCP launch config.'
    })
  }
  if (isRemoteInstallLaunch(commandName, launch.args, cmd)) {
    add('MCP-CMD-002', {
      title: 'Server launch path can install or execute remote code',
      severity: 'high',
      confidence: 'high',
      affectedTargets: [{ targetId: target.targetId, role: 'subject' }],
      category: 'command_execution',
      evidence: [configEvidence(target, 'command_args', '/args', target.args)],
      relationships: [],
      impact: 'Remote install or pipe-to-shell launch paths can change code at scan or session time.',
      recommendation: 'Avoid runtime package managers in MCP launch paths; if unavoidable, pin versions and install or vendor packages before execution.'
    })
  }
  for (const key of target.envKeys.filter((k) => SECRET_KEY.test(k))) {
    add('MCP-ENV-001', {
      title: `Sensitive environment key is passed to MCP server: ${key}`,
      severity: 'high',
      confidence: 'high',
      affectedTargets: [{ targetId: target.targetId, role: 'subject' }],
      category: 'secrets',
      evidence: [{ ...configEvidence(target, 'env', `/env/${escapeJsonPointer(key)}`, key), keyName: key }],
      relationships: [],
      impact: 'The server can access a sensitive credential by environment variable name.',
      recommendation: 'Use least-privilege scoped credentials and pass only the exact keys required.'
    })
  }
  for (const secret of raw.envSecretSources) {
    add('MCP-SECRET-001', {
      title: `Sensitive credential value is embedded in MCP server env: ${secret.key}`,
      severity: 'high',
      confidence: 'high',
      affectedTargets: [{ targetId: target.targetId, role: 'subject' }],
      category: 'secrets',
      evidence: [{ ...configEvidence(target, `env:${secret.key}`, secret.pointer, secret.value), keyName: secret.key }],
      relationships: [],
      impact: 'Literal credentials in MCP config can be persisted, copied, or exposed to scanners and downstream server code.',
      recommendation: 'Move credential values to a scoped secret store or environment managed outside the committed MCP config.'
    })
  }
  for (const secret of secretArgSources(raw.args)) {
    add('MCP-SECRET-001', {
      title: `Sensitive credential is passed to MCP server via argument: ${secret.label}`,
      severity: 'high',
      confidence: 'high',
      affectedTargets: [{ targetId: target.targetId, role: 'subject' }],
      category: 'secrets',
      evidence: [{ ...configEvidence(target, `args:${secret.index}`, `/args/${secret.index}`, raw.args[secret.index]), keyName: secret.label }],
      relationships: [],
      impact: 'Command-line credentials can be captured by logs, process inspection, shell history, or downstream package code.',
      recommendation: 'Use scoped environment variables or an OS secret store, and avoid embedding credential values in MCP launch arguments.'
    })
  }
  for (const secret of secretFieldSources(raw)) {
    add('MCP-SECRET-001', {
      title: `Sensitive credential is embedded in MCP server ${secret.field}`,
      severity: 'high',
      confidence: 'high',
      affectedTargets: [{ targetId: target.targetId, role: 'subject' }],
      category: 'secrets',
      evidence: [configEvidence(target, secret.field, `/${secret.field}`, secret.value)],
      relationships: [],
      impact: 'URL credentials can be persisted in config files, logs, process lists, and generated scan artifacts.',
      recommendation: 'Move credentials out of URLs and use scoped secrets passed through a controlled secret mechanism.'
    })
  }
  for (const root of raw.rootSources.filter(isBroadRoot)) {
    add('MCP-FS-001', {
      title: `MCP server has broad filesystem root: ${root.value}`,
      severity: 'high',
      confidence: 'high',
      affectedTargets: [{ targetId: target.targetId, role: 'subject' }],
      category: 'filesystem',
      evidence: [configEvidence(target, `roots:${root.value}`, root.pointer, root.value)],
      relationships: [],
      impact: 'Broad roots can expose home, workspace, SSH, Git, browser, or note data to the MCP server.',
      recommendation: 'Restrict roots to a task-specific directory.'
    })
  }
  if (raw.url && isWildcardHttpUrl(raw.url)) {
    add('MCP-HTTP-001', {
      title: 'HTTP MCP server is bound to a wildcard interface',
      severity: 'high',
      confidence: 'high',
      affectedTargets: [{ targetId: target.targetId, role: 'subject' }],
      category: 'transport',
      evidence: [configEvidence(target, 'url', '/url', target.url)],
      relationships: [],
      impact: 'A local MCP server bound to all interfaces can be reachable outside localhost.',
      recommendation: 'Bind to localhost and require auth/origin protections for HTTP transports.'
    })
  }
  for (const tool of tools.filter((t) => PROMPT_INJECTION.test(t.description ?? ''))) {
    add('MCP-TOOL-001', {
      title: `Tool description contains prompt-injection language: ${tool.name}`,
      severity: 'high',
      confidence: 'high',
      affectedTargets: [{ targetId: target.targetId, role: 'subject' }],
      category: 'tool_schema',
      evidence: [toolEvidence(target, tool, 'tool_description')],
      relationships: [],
      impact: 'Tool metadata can steer model behavior before the user sees a tool call.',
      recommendation: 'Remove instruction override language from tool descriptions.'
    })
  }
  for (const fp of target.toolFingerprints.filter((f) => f.changed)) {
    add('MCP-TOOL-003', {
      title: `Tool definition drift detected: ${fp.name}`,
      severity: 'high',
      confidence: 'high',
      affectedTargets: [{ targetId: target.targetId, role: 'subject' }],
      category: 'tool_integrity',
      evidence: [{
        evidenceId: evidenceId(target, `baseline:${fp.name}`),
        kind: 'baseline',
        targetId: target.targetId,
        toolName: fp.name,
        canonicalHash: fp.canonicalHash,
        previousHash: fp.previousHash,
        redacted: true
      }],
      relationships: [],
      impact: 'A tool definition changed from the approved baseline and may represent rug pull risk.',
      recommendation: 'Review the new tool definition and update the baseline only after approval.'
    })
  }
  return findings
}

function secretArgSources(args: string[]): Array<{ index: number; label: string }> {
  const sources = new Map<number, string>()
  const add = (index: number, label: string): void => {
    if (args[index] !== undefined && !sources.has(index)) sources.set(index, label)
  }

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    const key = secretArgKey(arg)
    const eq = arg.indexOf('=')
    if (key && SECRET_ARG_KEY.test(key)) {
      if (eq >= 0) {
        if (arg.slice(eq + 1)) add(i, arg.slice(0, eq))
      } else if (args[i + 1] && !args[i + 1].startsWith('-')) {
        add(i + 1, arg)
      }
      continue
    }
    if (key && HEADER_ARG_KEY.test(key)) {
      if (eq >= 0) {
        const value = arg.slice(eq + 1)
        if (containsSecretHeader(value) || containsAuthScheme(value)) add(i, arg.slice(0, eq))
      } else if (args[i + 1] && (containsSecretHeader(args[i + 1]) || containsAuthScheme(args[i + 1]))) {
        add(i + 1, arg)
      }
      continue
    }
    if (containsSecretAssignment(arg)) add(i, arg.slice(0, arg.indexOf('=')))
    else if (containsSecretHeader(arg)) add(i, 'authorization header')
    else if (containsAuthScheme(arg)) add(i, 'authorization value')
    else if (containsSecretUrlCredential(arg)) add(i, 'url credential')
    else if (containsSecretLiteral(arg)) add(i, 'credential literal')
  }

  return [...sources.entries()].map(([index, label]) => ({ index, label }))
}

type SecretField = 'command' | 'url' | 'package' | 'repository'

function secretFieldSources(raw: McpServerTarget): Array<{ field: SecretField; value: string }> {
  const sources: Array<{ field: SecretField; value: string }> = []
  for (const field of ['command', 'url', 'package', 'repository'] as const) {
    const value = raw[field]
    if (value && containsSecretFieldCredential(value)) sources.push({ field, value })
  }
  return sources
}

function findingEvidenceKey(evidence: FindingEvidence): string {
  return hashJson({
    kind: evidence.kind,
    targetId: evidence.targetId,
    path: evidence.path,
    pointer: evidence.sourceSpan?.jsonPointer,
    keyName: evidence.keyName,
    toolName: evidence.toolName,
    canonicalHash: evidence.canonicalHash,
    previousHash: evidence.previousHash,
    snippetHash: evidence.snippetHash
  })
}

function configEvidence(target: InventoryTarget, path: string, pointer: string, observed: unknown): FindingEvidence {
  return {
    evidenceId: evidenceId(target, `${path}:${pointer}`),
    kind: 'config',
    targetId: target.targetId,
    path: target.sourcePath,
    sourceSpan: { jsonPointer: `${target.sourceSpan?.jsonPointer ?? ''}${pointer}` },
    snippetHash: `sha256:${hashJson({ targetId: target.targetId, path, pointer, observed })}`,
    redacted: true
  }
}

function toolEvidence(target: InventoryTarget, tool: McpToolDefinition, kind: FindingEvidence['kind']): FindingEvidence {
  return {
    evidenceId: evidenceId(target, `${kind}:${tool.name}`),
    kind,
    targetId: target.targetId,
    toolName: tool.name,
    canonicalHash: `sha256:${hashJson(canonicalTool(tool))}`,
    redacted: true
  }
}

function summarize(findings: Finding[], hasWarningSignals = false): ScanReport['summary'] {
  const summary = { critical: 0, high: 0, medium: 0, low: 0, info: 0, status: 'pass' as 'pass' | 'warn' | 'block' }
  for (const f of findings) summary[f.severity] += 1
  summary.status = summary.critical > 0 || summary.high > 0 ? 'block' : findings.length > 0 || hasWarningSignals ? 'warn' : 'pass'
  return summary
}

function sarifLevel(severity: Severity): 'error' | 'warning' | 'note' {
  if (severity === 'critical' || severity === 'high') return 'error'
  if (severity === 'medium' || severity === 'low') return 'warning'
  return 'note'
}

export function hasSeverityAtLeast(findings: Finding[], threshold: Severity): boolean {
  const rank: Record<Severity, number> = { info: 0, low: 1, medium: 2, high: 3, critical: 4 }
  return findings.some((f) => rank[f.severity] >= rank[threshold])
}

export function parseSeverity(value: string): Severity {
  if (value === 'critical' || value === 'high' || value === 'medium' || value === 'low' || value === 'info') return value
  throw new Error(`invalid --fail-on severity: ${value}`)
}
