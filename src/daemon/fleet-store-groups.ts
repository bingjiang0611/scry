import { randomUUID } from 'node:crypto'
import type { FleetOrigin } from '../shared/fleet'
import { FLEET_MAX_MACHINE_IDS } from '../shared/fleet'
import { type FleetStoreCore, json, parseJson } from './fleet-store-core'
import {
  FleetStoreError,
  type FleetGroupMember,
  type FleetSchedulingGroup
} from './fleet-store-types'

function validMachineId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !value.includes('\0')
}

function memberFromRow(row: Record<string, unknown>): FleetGroupMember {
  return {
    machineId: String(row.machine_id),
    authorized: Number(row.authorized) === 1,
    updatedAt: Number(row.updated_at),
    updatedByMachine: String(row.updated_by_machine),
    origin: parseJson<FleetOrigin>(row.origin_json, { kind: 'user', surface: 'desktop' })
  }
}

function groupFromRows(row: Record<string, unknown>, members: FleetGroupMember[]): FleetSchedulingGroup {
  return {
    id: String(row.group_id),
    label: String(row.label),
    revision: Number(row.revision),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    origin: parseJson<FleetOrigin>(row.origin_json, { kind: 'user', surface: 'desktop' }),
    members
  }
}

function readGroup(core: FleetStoreCore, groupId: string): FleetSchedulingGroup | null {
  const row = core.db.prepare('SELECT * FROM fleet_group WHERE group_id = ?').get(groupId) as Record<string, unknown> | undefined
  if (!row) return null
  const members = core.db
    .prepare('SELECT * FROM fleet_group_member WHERE group_id = ? ORDER BY machine_id ASC')
    .all(groupId) as Array<Record<string, unknown>>
  return groupFromRows(row, members.map(memberFromRow))
}

// A cursor only covers the previously authorized group membership. Re-read the group's
// history on this host, and signal its peers to do the same even if they initiate sync first.
function membershipChanged(core: FleetStoreCore, groupId: string): void {
  core.setMeta('sync_epoch', randomUUID())
  core.db.prepare(
    `UPDATE fleet_sync_peer SET pull_cursor = 0, push_cursor = 0
     WHERE peer_id IN (SELECT machine_id FROM fleet_group_member WHERE group_id = ?)`
  ).run(groupId)
}

export function createGroup(
  core: FleetStoreCore,
  input: { id: string; label: string; origin: FleetOrigin; members?: string[] }
): FleetSchedulingGroup {
  if (!validMachineId(input.id)) throw new FleetStoreError('invalid_store_input', 'invalid_group_id')
  if (typeof input.label !== 'string' || input.label.length === 0 || input.label.length > 200) {
    throw new FleetStoreError('invalid_store_input', 'invalid_group_label')
  }
  const members = input.members === undefined ? [] : [...new Set(input.members)]
  if (members.length > FLEET_MAX_MACHINE_IDS || members.some((id) => !validMachineId(id))) {
    throw new FleetStoreError('invalid_store_input', 'invalid_group_members')
  }
  return core.tx(() => {
    const existing = readGroup(core, input.id)
    if (existing) throw new FleetStoreError('group_exists')
    const now = core.now()
    core.db.prepare(
      `INSERT INTO fleet_group (group_id, label, revision, created_at, updated_at, origin_json)
       VALUES (?, ?, 1, ?, ?, ?)`
    ).run(input.id, input.label, now, now, json(input.origin))
    const authorized = new Set(members)
    authorized.add(core.localId)
    const insert = core.db.prepare(
      `INSERT INTO fleet_group_member
       (group_id, machine_id, authorized, updated_at, updated_by_machine, origin_json)
       VALUES (?, ?, 1, ?, ?, ?)`
    )
    for (const machineId of [...authorized].sort()) {
      insert.run(input.id, machineId, now, core.localId, json(input.origin))
    }
    if (authorized.size > 1) membershipChanged(core, input.id)
    core.audit({
      action: 'group.create',
      entityKind: 'group',
      entityId: input.id,
      groupId: input.id,
      origin: input.origin,
      detail: { members: [...authorized].sort() }
    })
    return readGroup(core, input.id) as FleetSchedulingGroup
  })
}

export function getGroup(core: FleetStoreCore, groupId: string): FleetSchedulingGroup | null {
  return readGroup(core, groupId)
}

export function listGroups(core: FleetStoreCore): FleetSchedulingGroup[] {
  const rows = core.db.prepare('SELECT group_id FROM fleet_group ORDER BY created_at ASC, group_id ASC').all() as Array<{ group_id: string }>
  return rows.map((row) => readGroup(core, row.group_id)).filter((group): group is FleetSchedulingGroup => group !== null)
}

export function setGroupMember(
  core: FleetStoreCore,
  groupId: string,
  machineId: string,
  authorized: boolean,
  input: { origin: FleetOrigin }
): FleetSchedulingGroup {
  if (!validMachineId(machineId)) throw new FleetStoreError('invalid_store_input', 'invalid_machine_id')
  if (machineId === core.localId && !authorized) {
    throw new FleetStoreError('unauthorized_group_member', 'local_machine_cannot_be_revoked')
  }
  return core.tx(() => {
    const group = readGroup(core, groupId)
    if (!group) throw new FleetStoreError('group_not_found')
    const now = core.now()
    core.db.prepare(
      `INSERT INTO fleet_group_member
       (group_id, machine_id, authorized, updated_at, updated_by_machine, origin_json)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(group_id, machine_id) DO UPDATE SET
         authorized = excluded.authorized,
         updated_at = excluded.updated_at,
         updated_by_machine = excluded.updated_by_machine,
         origin_json = excluded.origin_json`
    ).run(groupId, machineId, authorized ? 1 : 0, now, core.localId, json(input.origin))
    const previouslyAuthorized = group.members.some(member => member.machineId === machineId && member.authorized)
    if (authorized !== previouslyAuthorized) membershipChanged(core, groupId)
    core.db.prepare('UPDATE fleet_group SET revision = revision + 1, updated_at = ? WHERE group_id = ?').run(now, groupId)
    core.audit({
      action: authorized ? 'group.member.authorize' : 'group.member.revoke',
      entityKind: 'group',
      entityId: groupId,
      groupId,
      origin: input.origin,
      detail: { machineId }
    })
    return readGroup(core, groupId) as FleetSchedulingGroup
  })
}

export function authorizedMemberIds(core: FleetStoreCore, groupId: string): string[] {
  const rows = core.db
    .prepare('SELECT machine_id FROM fleet_group_member WHERE group_id = ? AND authorized = 1 ORDER BY machine_id ASC')
    .all(groupId) as Array<{ machine_id: string }>
  return rows.map((row) => row.machine_id)
}

export function isGroupMember(core: FleetStoreCore, groupId: string, machineId: string): boolean {
  if (machineId === core.localId) {
    const group = core.db.prepare('SELECT 1 AS present FROM fleet_group WHERE group_id = ?').get(groupId)
    return Boolean(group)
  }
  const row = core.db
    .prepare('SELECT authorized FROM fleet_group_member WHERE group_id = ? AND machine_id = ?')
    .get(groupId, machineId) as { authorized?: number } | undefined
  return Number(row?.authorized) === 1
}

export function authorizedGroupIds(core: FleetStoreCore, machineId: string): string[] {
  const rows = core.db
    .prepare('SELECT group_id FROM fleet_group_member WHERE machine_id = ? AND authorized = 1 ORDER BY group_id ASC')
    .all(machineId) as Array<{ group_id: string }>
  return rows.map((row) => row.group_id)
}
