import type { RemoteDevice, RemotePendingPairing } from '../shared/remote'
import type { HostAdminReply } from './host-admin-socket'
import {
  formatRemainingSeconds, groupFingerprint64, normalizeHexPrefix, sanitizeTerminalText, shortFingerprint16
} from './host-cli-format'
import type { HostCliServiceContext } from './host-cli-service'
import { EXIT_OK, EXIT_USAGE_OR_REFUSED, EXIT_USER_CANCELLED } from './host-cli-service'
import { validFleetLabel, validFleetMachineId, type FleetEndpoint } from './fleet-transport-protocol'

export interface FleetCliDeps {
  call(method: string, args?: Record<string, unknown>): Promise<HostAdminReply>
  fail(reply: Extract<HostAdminReply, { ok: false }>, ctx: HostCliServiceContext): Promise<number>
  now(): number
  sleep(ms: number): Promise<void>
}

interface FleetHostBinding {
  machineId: string
  label: string
  identityKey: string
  deviceId: string
  boundAt: number
}

interface FleetPendingExpectation {
  pairingId: string
  machineId: string
  label?: string
  expiresAt: number
}

interface FleetPeerStatus {
  id: string
  label: string
  online: boolean
  state: 'pending' | 'paired' | 'unpaired'
  pairingId?: string
  expiresAt?: number
  deviceId?: string
}

interface FleetStatusPayload {
  enabled: boolean
  machineId?: string
  publicKeySHA256?: string
  host?: boolean
  remoteHostEnabled?: boolean
  hostId?: string
  hosts?: FleetHostBinding[]
  pendingHostPairings?: FleetPendingExpectation[]
  peers?: FleetPeerStatus[]
}

interface FleetPairPayload {
  pairingId: string
  invitation: string
  expiresAt: number
  localMachineId: string
  localPublicKeySHA256: string
  hostId: string
  peerMachineId: string
  endpoint: FleetEndpoint
}

interface FleetJoinPayload {
  state: 'pending' | 'paired'
  publicKeySHA256: string
  deviceId?: string
  expiresAt?: number
  hostMachineId: string
}

async function fleetStatus(deps: FleetCliDeps): Promise<{ ok: true; status: FleetStatusPayload } | { ok: false; reply: Extract<HostAdminReply, { ok: false }> }> {
  const reply = await deps.call('fleet_status')
  if (!reply.ok) return { ok: false, reply }
  return { ok: true, status: reply.result as FleetStatusPayload }
}

export async function runFleetId(rest: readonly string[], ctx: HostCliServiceContext, deps: FleetCliDeps): Promise<number> {
  const json = rest.includes('--json')
  if (rest.some((arg) => arg !== '--json')) { ctx.stderr('用法: scry-host fleet-id [--json]\n'); return EXIT_USAGE_OR_REFUSED }
  const current = await fleetStatus(deps)
  if (!current.ok) return await deps.fail(current.reply, ctx)
  const { status } = current
  if (!status.enabled) { ctx.stderr('后台服务未启用 fleet 状态。\n'); return EXIT_USAGE_OR_REFUSED }
  if (json) {
    ctx.stdout(`${JSON.stringify({
      machineId: status.machineId,
      publicKeySHA256: status.publicKeySHA256,
      hostId: status.hostId,
      host: status.host
    }, null, 2)}\n`)
    return EXIT_OK
  }
  ctx.stdout(
    `本机 machineId: ${sanitizeTerminalText(status.machineId ?? '')}\n` +
    `公钥指纹:      ${status.publicKeySHA256 ? groupFingerprint64(status.publicKeySHA256) : '未知'}\n` +
    `hostId:        ${status.hostId ?? '未知'}\n` +
    `监听 fleetPeer: ${status.host ? '是' : '否'}\n`
  )
  return EXIT_OK
}

export async function runFleetStatus(rest: readonly string[], ctx: HostCliServiceContext, deps: FleetCliDeps): Promise<number> {
  const json = rest.includes('--json')
  if (rest.some((arg) => arg !== '--json')) { ctx.stderr('用法: scry-host fleet-status [--json]\n'); return EXIT_USAGE_OR_REFUSED }
  const current = await fleetStatus(deps)
  if (!current.ok) return await deps.fail(current.reply, ctx)
  const { status } = current
  if (!status.enabled) { ctx.stderr('后台服务未启用 fleet 状态。\n'); return EXIT_USAGE_OR_REFUSED }
  if (json) { ctx.stdout(`${JSON.stringify(status, null, 2)}\n`); return EXIT_OK }
  const now = deps.now()
  ctx.stdout(
    `本机 machineId: ${sanitizeTerminalText(status.machineId ?? '')}\n` +
    `公钥指纹:      ${status.publicKeySHA256 ? groupFingerprint64(status.publicKeySHA256) : '未知'}\n` +
    `远程访问:      ${status.remoteHostEnabled ? '已启用' : '未启用'}\n` +
    `监听 fleetPeer: ${status.host ? '是' : '否'}\n`
  )
  const hosts = status.hosts ?? []
  ctx.stdout(hosts.length === 0 ? '已批准机器绑定: 无\n' : '已批准机器绑定:\n' + hosts.map((host) =>
    `- ${sanitizeTerminalText(host.machineId)} (${sanitizeTerminalText(host.label)}) deviceId=${host.deviceId} key=${shortFingerprint16(host.identityKey)}\n`
  ).join(''))
  const pending = status.pendingHostPairings ?? []
  if (pending.length > 0) {
    ctx.stdout('待批准的机器配对:\n' + pending.map((item) =>
      `- pairingId=${item.pairingId.slice(0, 8)} machineId=${sanitizeTerminalText(item.machineId)} 剩余 ${formatRemainingSeconds(item.expiresAt, now)}\n`
    ).join(''))
  }
  const peers = status.peers ?? []
  ctx.stdout(peers.length === 0 ? '出站机器: 无\n' : '出站机器:\n' + peers.map((peer) =>
    `- ${sanitizeTerminalText(peer.id)} (${sanitizeTerminalText(peer.label)}) state=${peer.state} online=${peer.online ? 'yes' : 'no'}` +
    `${peer.pairingId ? ` pairingId=${peer.pairingId.slice(0, 8)}` : ''}${peer.expiresAt ? ` 剩余 ${formatRemainingSeconds(peer.expiresAt, now)}` : ''}\n`
  ).join(''))
  return EXIT_OK
}

export async function runFleetPair(rest: readonly string[], ctx: HostCliServiceContext, deps: FleetCliDeps): Promise<number> {
  const positional: string[] = []
  let label: string | undefined
  let wait = false
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!
    if (arg === '--wait') wait = true
    else if (arg === '--label') {
      const value = rest[index + 1]
      if (value === undefined || value.startsWith('-') || label !== undefined) {
        ctx.stderr('用法: scry-host fleet-pair <peerMachineId> [--label <label>] [--wait]\n')
        return EXIT_USAGE_OR_REFUSED
      }
      label = value
      index += 1
    } else if (arg.startsWith('-')) {
      ctx.stderr('用法: scry-host fleet-pair <peerMachineId> [--label <label>] [--wait]\n')
      return EXIT_USAGE_OR_REFUSED
    } else positional.push(arg)
  }
  if (positional.length !== 1 || !validFleetMachineId(positional[0]) || (label !== undefined && !validFleetLabel(label))) {
    ctx.stderr('用法: scry-host fleet-pair <peerMachineId> [--label <label>] [--wait]\n')
    return EXIT_USAGE_OR_REFUSED
  }
  const reply = await deps.call('fleet_pair', { peerMachineId: positional[0], ...(label !== undefined ? { label } : {}) })
  if (!reply.ok) return await deps.fail(reply, ctx)
  const result = reply.result as FleetPairPayload
  ctx.stdout(
    `pairingId:      ${result.pairingId}\n` +
    `本机 machineId: ${sanitizeTerminalText(result.localMachineId)}\n` +
    `对方 machineId: ${sanitizeTerminalText(result.peerMachineId)}\n` +
    `剩余时间:       ${formatRemainingSeconds(result.expiresAt, deps.now())}\n` +
    '邀请（在对方终端运行 scry-host fleet-join <邀请> --wait）:\n' +
    `${result.invitation}\n`
  )
  if (result.endpoint.kind === 'direct') {
    ctx.stdout(
      '未配置中继：本机临时使用 127.0.0.1 回环配对/运行端口，请先建立 SSH 端口转发（无需公网监听）：\n' +
      `ssh -N -L 127.0.0.1:${result.endpoint.pairPort}:127.0.0.1:${result.endpoint.pairPort} ` +
      `-L 127.0.0.1:${result.endpoint.runPort}:127.0.0.1:${result.endpoint.runPort} <用户>@<本机>\n`
    )
  }
  if (!wait) return EXIT_OK
  ctx.stdout('等待对方提交证明…\n')
  const deadline = deps.now() + 125_000
  while (deps.now() < deadline) {
    await deps.sleep(1_000)
    const pendingReply = await deps.call('pending')
    if (!pendingReply.ok) return await deps.fail(pendingReply, ctx)
    const pending = (pendingReply.result as { pending: RemotePendingPairing[] }).pending
    const ready = pending.find((item) => item.state === 'awaiting_local_confirmation' && item.pairingId === result.pairingId)
    if (ready) return await runFleetApproveFlow(result.pairingId, ctx, deps)
    if (!pending.some((item) => item.pairingId === result.pairingId)) {
      ctx.stderr('邀请已过期或被取消。\n')
      return EXIT_USAGE_OR_REFUSED
    }
  }
  ctx.stderr('等待对方提交证明超时。\n')
  return EXIT_USAGE_OR_REFUSED
}

export async function runFleetJoin(rest: readonly string[], ctx: HostCliServiceContext, deps: FleetCliDeps): Promise<number> {
  const positional: string[] = []
  let label: string | undefined
  let wait = false
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!
    if (arg === '--wait') wait = true
    else if (arg === '--label') {
      const value = rest[index + 1]
      if (value === undefined || value.startsWith('-') || label !== undefined) {
        ctx.stderr('用法: scry-host fleet-join <邀请> [--label <hostLabel>] [--wait]\n')
        return EXIT_USAGE_OR_REFUSED
      }
      label = value
      index += 1
    } else if (arg.startsWith('-')) {
      ctx.stderr('用法: scry-host fleet-join <邀请> [--label <hostLabel>] [--wait]\n')
      return EXIT_USAGE_OR_REFUSED
    } else positional.push(arg)
  }
  if (positional.length !== 1 || label !== undefined && !validFleetLabel(label)) {
    ctx.stderr('用法: scry-host fleet-join <邀请> [--label <hostLabel>] [--wait]\n')
    return EXIT_USAGE_OR_REFUSED
  }
  const reply = await deps.call('fleet_join', { invitation: positional[0], ...(label !== undefined ? { hostLabel: label } : {}) })
  if (!reply.ok) {
    if (reply.error === 'fleet_peer_already_paired') {
      ctx.stderr('本机已与该 host 配对；如需重新配对，请先运行 scry-host fleet-forget <hostMachineId> --yes 移除旧绑定，并确认对方已撤销旧授权。\n')
    }
    return await deps.fail(reply, ctx)
  }
  let result = reply.result as FleetJoinPayload
  ctx.stdout(
    `目标 host machineId: ${sanitizeTerminalText(result.hostMachineId)}\n` +
    `本机公钥指纹:        ${groupFingerprint64(result.publicKeySHA256)}\n` +
    `配对状态:            ${result.state}\n`
  )
  if (!wait) {
    ctx.stdout('已提交配对证明；等待对方本机执行 scry-host fleet-approve。\n')
    return EXIT_OK
  }
  const deadline = deps.now() + 125_000
  while (result.state !== 'paired' && deps.now() < deadline) {
    await deps.sleep(1_000)
    const finish = await deps.call('fleet_finish', { hostMachineId: result.hostMachineId })
    if (!finish.ok) {
      if (['pairing_expired', 'pairing_not_active', 'pairing_cancelled', 'pairing_rejected', 'device_revoked'].includes(finish.error)) {
        ctx.stderr(`配对未成功（${finish.error}）。\n`)
        return EXIT_USAGE_OR_REFUSED
      }
      return await deps.fail(finish, ctx)
    }
    result = { ...(finish.result as Omit<FleetJoinPayload, 'hostMachineId'>), hostMachineId: result.hostMachineId }
  }
  if (result.state !== 'paired') {
    ctx.stderr('等待对方批准超时。\n')
    return EXIT_USAGE_OR_REFUSED
  }
  ctx.stdout(`已配对（deviceId: ${result.deviceId ?? '未知'}）。\n`)
  return EXIT_OK
}

export async function runFleetApprove(rest: readonly string[], ctx: HostCliServiceContext, deps: FleetCliDeps): Promise<number> {
  if (rest.some((arg) => arg.startsWith('-')) || rest.length > 1) {
    ctx.stderr('用法: scry-host fleet-approve [<pairingId-or-prefix>]\n')
    return EXIT_USAGE_OR_REFUSED
  }
  return await runFleetApproveFlow(rest[0], ctx, deps)
}

export async function runFleetApproveFlow(targetQuery: string | undefined, ctx: HostCliServiceContext, deps: FleetCliDeps): Promise<number> {
  const current = await fleetStatus(deps)
  if (!current.ok) return await deps.fail(current.reply, ctx)
  const expected = current.status.pendingHostPairings ?? []
  if (!current.status.enabled || expected.length === 0) {
    ctx.stderr('没有通过 fleet-pair 建立的待批准机器配对；普通设备请使用 scry-host approve。\n')
    return EXIT_USAGE_OR_REFUSED
  }
  const pendingReply = await deps.call('pending')
  if (!pendingReply.ok) return await deps.fail(pendingReply, ctx)
  const pending = (pendingReply.result as { pending: RemotePendingPairing[] }).pending
  const awaiting = pending.filter((item) => item.state === 'awaiting_local_confirmation' && typeof item.publicKeySHA256 === 'string' &&
    expected.some((entry) => entry.pairingId === item.pairingId))
  if (awaiting.length === 0) {
    ctx.stdout('当前没有等待本机确认的 fleet 配对（可能仍在等待设备提交证明）。\n')
    return EXIT_USAGE_OR_REFUSED
  }
  let chosen: RemotePendingPairing
  if (targetQuery) {
    const matches = awaiting.filter((item) => item.pairingId.startsWith(targetQuery.toLowerCase()))
    if (matches.length === 0) { ctx.stderr('无法匹配 fleet 配对标识。\n'); return EXIT_USAGE_OR_REFUSED }
    if (matches.length > 1) { ctx.stderr('配对标识前缀不唯一。\n'); return EXIT_USAGE_OR_REFUSED }
    chosen = matches[0]!
  } else if (awaiting.length === 1) {
    chosen = awaiting[0]!
  } else {
    ctx.stderr('存在多个待确认 fleet 配对，请指定至少 8 位唯一 pairingId 前缀。\n')
    return EXIT_USAGE_OR_REFUSED
  }
  const expectation = expected.find((entry) => entry.pairingId === chosen.pairingId)!
  const fullFp = chosen.publicKeySHA256!
  const safeLabel = sanitizeTerminalText(chosen.deviceLabel ?? '') || '未命名设备'
  ctx.stdout(
    `设备名:          ${safeLabel}\n` +
    `pairingId:       ${chosen.pairingId}\n` +
    `将关联 machineId: ${sanitizeTerminalText(expectation.machineId)}\n` +
    `指纹前 16 位:    ${shortFingerprint16(fullFp)}\n` +
    `完整指纹:        ${groupFingerprint64(fullFp)}\n` +
    `剩余时间:        ${formatRemainingSeconds(chosen.expiresAt, deps.now())}\n`
  )
  const entered = normalizeHexPrefix(await ctx.prompt('请输入设备上显示的指纹（至少 16 位十六进制，忽略空格与大小写）: '))
  if (entered.length < 16 || !/^[0-9a-f]+$/.test(entered)) {
    ctx.stderr('指纹格式无效：必须输入至少 16 位十六进制字符。\n')
    return EXIT_USAGE_OR_REFUSED
  }
  const matches = awaiting.filter((item) => item.publicKeySHA256!.toLowerCase().startsWith(entered))
  if (matches.length > 1) {
    ctx.stderr('fingerprint_ambiguous: 输入的指纹前缀匹配多台待确认设备，已拒绝。\n')
    return EXIT_USAGE_OR_REFUSED
  }
  if (!fullFp.toLowerCase().startsWith(entered)) {
    ctx.stderr('local_confirmation_mismatch: 输入的指纹与该待确认配对不匹配，已拒绝。\n')
    return EXIT_USAGE_OR_REFUSED
  }
  ctx.stdout(`后果说明：批准后对方机器将按本机指定的 machineId「${sanitizeTerminalText(expectation.machineId)}」获得 fleetPeer 程序间 RPC 权限；普通远程授权仍按现有权限模式。\n`)
  const confirm = (await ctx.prompt('输入 yes 确认批准该机器关联: ')).trim().toLowerCase()
  if (confirm !== 'yes') { ctx.stderr('已取消批准。\n'); return EXIT_USER_CANCELLED }
  const reply = await deps.call('fleet_approve', { pairingId: chosen.pairingId, publicKeySHA256: fullFp })
  if (!reply.ok) return await deps.fail(reply, ctx)
  const approved = reply.result as { device: RemoteDevice; binding: FleetHostBinding }
  ctx.stdout(`已批准设备「${sanitizeTerminalText(approved.device.deviceLabel ?? '') || '未命名设备'}」（deviceId: ${approved.device.deviceId}），绑定 machineId: ${sanitizeTerminalText(approved.binding.machineId)}。\n`)
  return EXIT_OK
}

export async function runFleetForget(rest: readonly string[], ctx: HostCliServiceContext, deps: FleetCliDeps): Promise<number> {
  const yes = rest.includes('--yes')
  const positional = rest.filter((arg) => arg !== '--yes')
  if (positional.length !== 1 || positional[0]!.startsWith('-')) {
    ctx.stderr('用法: scry-host fleet-forget <hostMachineId> [--yes]\n')
    return EXIT_USAGE_OR_REFUSED
  }
  const current = await fleetStatus(deps)
  if (!current.ok) return await deps.fail(current.reply, ctx)
  if (!current.status.enabled) { ctx.stderr('后台服务未启用 fleet 状态。\n'); return EXIT_USAGE_OR_REFUSED }
  const peers = current.status.peers ?? []
  const query = positional[0]!.trim()
  const matches = yes
    ? peers.filter((peer) => peer.id === query)
    : peers.filter((peer) => peer.id.startsWith(query))
  if (matches.length === 0) { ctx.stderr(`无法匹配出站机器（${yes ? 'id_not_found' : query.length < 4 ? 'id_prefix_too_short' : 'id_not_found'}）。\n`); return EXIT_USAGE_OR_REFUSED }
  if (matches.length > 1) { ctx.stderr('无法匹配出站机器（id_prefix_ambiguous）。\n'); return EXIT_USAGE_OR_REFUSED }
  const peer = matches[0]!
  if (!yes) {
    if (!ctx.stdinIsTTY || !ctx.stdoutIsTTY) {
      ctx.stderr('host_cli_requires_tty: 非交互调用需提供完整 machineId 与 --yes。\n')
      return EXIT_USAGE_OR_REFUSED
    }
    const answer = (await ctx.prompt(`输入 yes 确认移除本机保存的出站机器 ${peer.id}: `)).trim().toLowerCase()
    if (answer !== 'yes') { ctx.stderr('已取消。\n'); return EXIT_USER_CANCELLED }
  }
  const reply = await deps.call('fleet_forget', { hostMachineId: peer.id })
  if (!reply.ok) return await deps.fail(reply, ctx)
  ctx.stdout(`已移除出站机器 ${peer.id}（如需吊销对本机的授权，请在对方执行 scry-host revoke）。\n`)
  return EXIT_OK
}
