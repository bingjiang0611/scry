import type { FleetNotification, FleetPort, FleetRequest } from './fleet'

export type FleetSurface = 'desktop' | 'iphone'
export type FleetCallerScope = 'local' | 'remote'

export interface FleetCaller {
  surface: FleetSurface
  scope: FleetCallerScope
  peer: string | null
}

export type FleetPortFactory = (caller: FleetCaller) => FleetPort | undefined

export interface FleetNotificationOutlet {
  publish(notification: FleetNotification): void
}

const REMOTE_FLEET_OPS: ReadonlySet<FleetRequest['op']> = new Set([
  'schedule.list',
  'schedule.get',
  'schedule.create',
  'schedule.update',
  'schedule.delete',
  'schedule.run',
  'schedule.history',
  'schedule.stop',
  'machine.list',
  'machine.status',
  'machine.workspaces',
  'machine.providers',
  'machine.select',
  'session.list',
  'session.read',
  'notification.list',
  'notification.read'
])

export function isFleetOpAllowedRemotely(op: FleetRequest['op']): boolean {
  return REMOTE_FLEET_OPS.has(op)
}

const FLEET_ERROR_CODE = /^[a-z][a-z0-9_.:-]{0,63}$/

export function fleetErrorCode(error: unknown): string {
  const explicit = error && typeof error === 'object' && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined
  if (typeof explicit === 'string' && FLEET_ERROR_CODE.test(explicit)) return explicit
  if (error instanceof Error && FLEET_ERROR_CODE.test(error.message)) return error.message
  return 'fleet_error'
}
