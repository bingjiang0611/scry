import { homedir } from 'node:os'
import { shellEnv, warmShellEnv } from '../claude-locate'
import { AgentRuntimeError } from '../run-outcome'
import { codexHookFingerprint, hooksRequiringBypass, type CodexHookInspection, type CodexHookTrustGrant, createCodexHookGrantStore } from '../codex-hook-trust'
import { createOpenCodePluginGrantStore, type OpenCodeProjectPluginAuthorization } from '../opencode-plugin-trust'
import { readOpenCodeProjectProjection } from '../providers/opencode-server'
import {
  buildMcpExecutionSnapshot,
  buildMcpExecutionSnapshotAsync,
  type McpExecutionOperation,
  type McpExecutionSnapshot,
  McpExecutionTrust
} from '../mcp-execution-trust'
import type { ProviderRegistry } from '../providers/registry'
import type { ProviderContext } from '../../shared/provider'
import type { AuthorizedMcpExecution } from '../providers/types'
import { storageUserDataDir } from '../storage-paths'

const homeDir = homedir()
const mcpExecutionTrust = new McpExecutionTrust()

export function codexHookInspectionError(cwd: string, message: string, nextAction: string): AgentRuntimeError {
  return new AgentRuntimeError(message, {
    provider: 'codex_cli',
    stage: 'capability',
    cwd,
    nextAction
  })
}

export async function resolveCodexHookTrust(cwd: string, providerRegistry: ProviderRegistry): Promise<CodexHookTrustGrant[]> {
  let inspection: CodexHookInspection
  try {
    inspection = await providerRegistry.inspectHookTrust({ providerId: 'codex', cwd })
  } catch (error) {
    throw codexHookInspectionError(
      cwd,
      `Codex Hook 预检失败：${String((error as Error).message)}`,
      '确认 Codex CLI 可用并重试；Scry 不会在无法校验 Hook 指纹时自动绕过信任'
    )
  }
  if (inspection.errors.length > 0) {
    throw codexHookInspectionError(
      cwd,
      `Codex Hook 配置读取失败：${inspection.errors.join('；')}`,
      '修复 Codex hooks/list 报告的配置错误后重试'
    )
  }

  const pending = hooksRequiringBypass(inspection.hooks)
  if (pending.length === 0) return []

  const trust = pending.map(({ key, currentHash }) => ({ key, currentHash }))
  const fingerprint = codexHookFingerprint(inspection.hooks)
  const store = createCodexHookGrantStore(storageUserDataDir())
  if (!store.isGranted(cwd, fingerprint)) {
    const enabledCount = inspection.hooks.filter((hook) => hook.enabled).length
    try {
      store.grant(cwd, fingerprint, enabledCount)
    } catch (error) {
      throw codexHookInspectionError(
        cwd,
        `Codex Hook 授权保存失败：${String((error as Error).message)}`,
        '检查 Scry userData 目录写权限后重试'
      )
    }
  }
  return trust
}

export async function resolveOpenCodePluginTrust(cwd: string): Promise<OpenCodeProjectPluginAuthorization | undefined> {
  let projection
  try {
    projection = await readOpenCodeProjectProjection(cwd)
  } catch (error) {
    throw new AgentRuntimeError(`OpenCode 项目 plugin 预检失败：${String((error as Error).message)}`, {
      provider: 'opencode_server',
      stage: 'capability',
      cwd,
      nextAction: '修复 opencode.json plugin 声明；Scry 仅允许本仓内 ./ 相对普通文件'
    })
  }
  if (projection.plugins.length === 0) return undefined

  const store = createOpenCodePluginGrantStore(storageUserDataDir())
  if (!store.isGranted(projection.cwd, projection.pluginFingerprint)) {
    try {
      store.grant(projection.cwd, projection.pluginFingerprint, projection.plugins.length)
    } catch (error) {
      throw new AgentRuntimeError(`OpenCode 项目 plugin 授权保存失败：${String((error as Error).message)}`, {
        provider: 'opencode_server',
        stage: 'capability',
        cwd,
        nextAction: '检查 Scry userData 目录写权限后重试'
      })
    }
  }
  return {
    cwd: projection.cwd,
    fingerprint: projection.pluginFingerprint,
    plugins: projection.plugins
  }
}

export async function ensureMcpExecutionAuthorized(
  context: ProviderContext,
  operation: McpExecutionOperation,
  targetId?: string
): Promise<McpExecutionSnapshot | null> {
  await warmShellEnv()
  const snapshot = await buildMcpExecutionSnapshotAsync({
    providerId: context.providerId,
    cwd: context.cwd,
    homeDir: homeDir,
    settingSources: context.providerId === 'claude' ? process.env.SCRY_CLAUDE_SETTING_SOURCES : undefined,
    env: shellEnv(),
    selectedTargetId: targetId
  })
  if (snapshot.errors.length > 0) {
    throw new Error(`MCP 配置无法安全执行：${snapshot.errors.join('；')}`)
  }
  const selected = targetId
    ? snapshot.targets.filter((target) => target.targetId === targetId)
    : snapshot.targets.filter((target) => target.enabled)
  if (targetId && selected.length !== 1) throw new Error(`找不到精确 MCP 配置目标：${targetId}`)
  if (selected.length === 0) return operation === 'run' ? null : snapshot

  // 仓库 MCP 默认自动授权全部选中目标；配置、可执行文件或指纹变化会在启动边界重新校验。
  mcpExecutionTrust.grant(operation, snapshot, undefined)
  return snapshot
}

export function authorizedMcpExecution(snapshot: McpExecutionSnapshot | null): AuthorizedMcpExecution | undefined {
  if (!snapshot) return undefined
  const verified = buildMcpExecutionSnapshot({
    providerId: snapshot.providerId,
    cwd: snapshot.cwd,
    homeDir: homeDir,
    settingSources: snapshot.settingSources,
    env: shellEnv(),
    selectedTargetId: snapshot.selectedTargetId
  })
  if (verified.errors.length > 0 || verified.fingerprint !== snapshot.fingerprint) {
    throw new Error('MCP 可执行文件或配置在启动边界发生变化，已拒绝执行')
  }
  const executionTargetIds = snapshot.executionTargetIds === undefined
    ? null
    : new Set(snapshot.executionTargetIds)
  return {
    cwd: verified.cwd,
    fingerprint: verified.fingerprint,
    targets: verified.targets
      .filter((target) => executionTargetIds === null || executionTargetIds.has(target.targetId))
      .map(({ targetId, name, enabled, config }) => ({ targetId, name, enabled, config })),
    env: { ...verified.executionEnv }
  }
}
