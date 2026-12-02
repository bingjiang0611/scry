

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info'

export type Transport = 'stdio' | 'streamable_http' | 'sse' | 'unknown'

export interface McpToolDefinition {
  name: string
  description?: string
  inputSchema?: unknown
}

export interface McpServerTarget {
  targetId: string
  serverName: string
  client: string
  scope: string
  transport: Transport
  sourceType: 'local_config' | 'server_dir' | 'package'
  sourcePath: string
  sourceSpan?: { jsonPointer?: string }
  command?: string
  args: string[]
  url?: string
  package?: string
  version?: string
  repository?: string
  envKeys: string[]
  envSecretSources: EnvSecretSource[]
  roots: string[]
  rootSources: RootSource[]
  tools: McpToolDefinition[]
  enabled: boolean
}

export interface EnvSecretSource {
  key: string
  pointer: string
  value: string
}

export interface RootSource {
  value: string
  pointer: string
  resolvedValue?: string
  workspaceRoot?: string
  homeRoot?: string
}

export interface ToolFingerprint {
  name: string
  kind: 'tool'
  canonicalHash: string
  previousHash?: string
  changed: boolean
}

export interface InventoryTarget extends Omit<McpServerTarget, 'tools' | 'rootSources' | 'envSecretSources'> {
  serverDigest: string
  toolFingerprints: ToolFingerprint[]
  introspection: { status: 'not_observed' | 'not_run'; reason: string }
}

export interface FindingEvidence {
  evidenceId: string
  kind: 'config' | 'tool_fingerprint' | 'tool_description' | 'baseline'
  targetId: string
  path?: string
  sourceSpan?: { jsonPointer?: string }
  keyName?: string
  toolName?: string
  canonicalHash?: string
  previousHash?: string
  snippetHash?: string
  redacted: true
}

export interface Finding {
  findingInstanceId: string
  dedupeKey: string
  fingerprint: string
  title: string
  severity: Severity
  confidence: 'high' | 'medium' | 'possible'
  affectedTargets: Array<{ targetId: string; role: 'subject' | 'source' | 'sink' }>
  rule: { id: string; version: string; source: 'mcpguard-rules' }
  category: string
  firstSeen: string | null
  baselineSeen: boolean | null
  evidence: FindingEvidence[]
  relationships: Array<Record<string, unknown>>
  impact: string
  recommendation: string
  references: string[]
  policy: {
    profile: 'enterprise-default'
    decision: 'block' | 'warn' | 'pass'
    exceptionId: string | null
    allowException: boolean
  }
}

export interface ScanReport {
  schemaVersion: '0.1'
  scan: {
    id: string
    tool: 'mcpguard'
    toolVersion: string
    ruleVersion: string
    startedAt: string
    mcpSpecVersion: string
    mode: 'static'
    offline: boolean
    redactionPolicy: 'hash_secret_values_keep_key_names'
    analyzers: Array<{ name: string; version: string }>
  }
  targets: InventoryTarget[]
  summary: Record<'critical' | 'high' | 'medium' | 'low' | 'info', number> & { status: 'pass' | 'warn' | 'block' }
  sessionAuthPosture: { status: 'not_analyzed'; missingAuthCount: null; items: unknown[] }
  findings: Finding[]
  audit: { reportHash: string; signedBundle: null; generatedFor: 'local-only' }
  errors: string[]
  skipped: Array<{ targetId: string; reason: string }>
}

export interface ScanOptions {
  configPaths?: string[]
  configDir?: string
  serverDir?: string
  packageSpec?: string
  baselinePath?: string
  now?: string
  cwd?: string
  home?: string
}

export interface CliResult {
  report: ScanReport
  text: string
  exitCode: number
}
