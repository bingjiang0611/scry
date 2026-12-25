import { useEffect, useState } from 'react'
import type { FleetNotification } from '@shared/fleet'
import type { FleetCopy } from '../constants/fleet-copy'
import { useFleet } from '../hooks/useFleet'
import {
  ensureFleetNotifications,
  fleetBusyKeys,
  loadMoreFleetNotifications,
  markAllFleetNotificationsRead,
  markFleetNotificationRead,
  refreshFleetNotifications,
  setFleetNotificationsUnreadOnly
} from '../fleet-store'
import { formatDateTime } from '../fleet-form'
import { Button } from './primitives/Button'
import { BusyLabel } from './primitives/BusyLabel'
import { EmptyState } from './primitives/EmptyState'
import { Icon } from './primitives/Icon'
import { Notice } from './primitives/Notice'
import { Segmented } from './primitives/Segmented'
import { DelayedSkeletonRows } from './primitives/Skeleton'

function reasonText(reason: string | null, copy: FleetCopy): string {
  return (reason ?? '').length > 0 ? reason! : copy.errors.unknown
}

export function FleetNotificationCenter({
  copy,
  onOpenSchedule,
  onOpenSession
}: {
  copy: FleetCopy
  onOpenSchedule: (scheduleId: string) => void
  onOpenSession: (sessionKey: string, machineId: string | null) => void
}): JSX.Element {
  const state = useFleet()
  const [actionError, setActionError] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState<string>('')
  const notifications = state.notifications
  const markingAll = Boolean(state.busy[fleetBusyKeys.readAll])
  const unread = notifications.unread
  const loading = notifications.status === 'loading'
  const error = reasonText(notifications.error, copy)

  useEffect(() => { ensureFleetNotifications() }, [])

  const markRead = (id: string): void => {
    setActionError(null)
    void markFleetNotificationRead(id).then((result) => {
      if (!result.ok) setActionError(copy.notifications.markReadFailed(reasonText(result.error, copy)))
      else setAnnouncement(copy.notifications.readDone)
    })
  }

  const markAllRead = (): void => {
    setActionError(null)
    void markAllFleetNotificationsRead().then((result) => {
      if (!result.ok) setActionError(copy.notifications.markAllReadFailed(reasonText(result.error, copy)))
      else setAnnouncement(copy.notifications.allReadDone(result.value))
    })
  }

  const openNotificationSession = (notification: FleetNotification): void => {
    if (!notification.sessionKey) return
    const match = state.sessions.items.find((row) => row.sessionKey === notification.sessionKey)
    onOpenSession(notification.sessionKey, match?.machineId ?? null)
  }

  return (
    <section className="fleet-panel" aria-label={copy.notifications.title}>
      <header className="fleet-panel-head">
        <div>
          <h2>{copy.notifications.title}</h2>
          <p className="fleet-hint">{copy.notifications.hint}</p>
        </div>
        <div className="fleet-panel-actions">
          {unread !== null && (
            <span className="fleet-list-count">{copy.notifications.unreadCount(unread)}</span>
          )}
          <Button
            size="sm"
            disabled={loading}
            aria-busy={loading || undefined}
            onClick={() => { void refreshFleetNotifications() }}
          >
            <Icon name="refresh" /> {loading ? copy.common.refreshing : copy.common.refresh}
          </Button>
        </div>
      </header>

      <div className="fleet-notification-controls">
        <Segmented
          label={copy.notifications.filtersLabel}
          value={notifications.unreadOnly ? 'unread' : 'all'}
          onChange={(value) => setFleetNotificationsUnreadOnly(value === 'unread')}
          options={[
            { value: 'all', label: copy.notifications.filters.all },
            { value: 'unread', label: copy.notifications.filters.unread }
          ]}
        />
        <Button
          size="sm"
          variant={unread !== null && unread > 0 ? 'primary' : 'secondary'}
          disabled={unread === 0 || markingAll}
          aria-busy={markingAll || undefined}
          onClick={markAllRead}
        >
          <BusyLabel busy={markingAll}>
            {markingAll ? copy.notifications.markingAllRead : copy.notifications.markAllRead}
          </BusyLabel>
        </Button>
      </div>

      {(actionError || announcement) && (
        <div className="fleet-notification-feedback">
          {actionError && (
            <Notice
              tone="bad"
              size="sm"
              role="alert"
              action={<Button size="sm" onClick={() => setActionError(null)}>{copy.common.close}</Button>}
            >
              {actionError}
            </Notice>
          )}
          {announcement && <p className="visually-hidden" role="status">{announcement}</p>}
        </div>
      )}

      {notifications.status === 'error' && notifications.items.length === 0 && (
        <EmptyState
          size="page"
          picture="alert"
          announcement="alert"
          title={copy.notifications.readFailedTitle}
          description={copy.notifications.readFailedDetail(error)}
          actions={[{ label: copy.common.retry, icon: 'refresh', onClick: () => { void refreshFleetNotifications() } }]}
        />
      )}
      {notifications.status === 'error' && notifications.items.length > 0 && (
        <Notice
          tone="bad"
          role="alert"
          action={<Button size="sm" onClick={() => { void refreshFleetNotifications() }}>{copy.common.retry}</Button>}
        >
          {copy.notifications.readFailedDetail(error)}
        </Notice>
      )}
      {notifications.status === 'ready' && notifications.error && notifications.items.length > 0 && (
        <Notice
          tone="bad"
          role="alert"
          action={<Button size="sm" onClick={() => { void loadMoreFleetNotifications() }}>{copy.common.retry}</Button>}
        >
          {copy.notifications.readFailedDetail(error)}
        </Notice>
      )}
      {notifications.status === 'loading' && notifications.items.length === 0 && (
        <DelayedSkeletonRows loading rows={4} label={copy.notifications.loading} />
      )}
      {notifications.status === 'ready' && notifications.items.length === 0 && (
        <EmptyState
          size="page"
          picture="clock"
          title={notifications.unreadOnly ? copy.notifications.emptyUnreadTitle : copy.notifications.emptyTitle}
          description={copy.notifications.emptyDetail}
        />
      )}

      {notifications.items.length > 0 && (
        <>
          <p className="fleet-list-count">{copy.notifications.totalCount(notifications.total)}</p>
          <ul className="fleet-notification-list">
            {notifications.items.map((notification) => (
              <NotificationRow
                key={notification.id}
                notification={notification}
                copy={copy}
                marking={Boolean(state.busy[fleetBusyKeys.read(notification.id)])}
                onMarkRead={() => markRead(notification.id)}
                onOpenSchedule={() => { if (notification.scheduleId) onOpenSchedule(notification.scheduleId) }}
                onOpenSession={() => openNotificationSession(notification)}
              />
            ))}
          </ul>
        </>
      )}

      {notifications.cursor && notifications.items.length > 0 && (
        <div className="fleet-panel-more">
          <Button
            size="sm"
            disabled={notifications.loadingMore}
            aria-busy={notifications.loadingMore || undefined}
            onClick={() => { void loadMoreFleetNotifications() }}
          >
            <BusyLabel busy={notifications.loadingMore}>
              {notifications.loadingMore ? copy.notifications.loadingMore : copy.notifications.loadMore}
            </BusyLabel>
          </Button>
        </div>
      )}
    </section>
  )
}

function NotificationRow({
  notification,
  copy,
  marking,
  onMarkRead,
  onOpenSchedule,
  onOpenSession
}: {
  notification: FleetNotification
  copy: FleetCopy
  marking: boolean
  onMarkRead: () => void
  onOpenSchedule: () => void
  onOpenSession: () => void
}): JSX.Element {
  const unread = notification.readAt === null
  return (
    <li className="fleet-notification" data-unread={unread || undefined}>
      <div className="fleet-notification-head">
        <span className="fleet-severity-badge" data-severity={notification.severity}>
          <Icon name={notification.severity === 'failure' ? 'alert' : notification.severity === 'success' ? 'check' : 'info'} />
          {copy.notifications.severity[notification.severity]}
        </span>
        <span className="fleet-notification-kind">{copy.notifications.kind[notification.kind]}</span>
        <h3>{notification.title}</h3>
        <span className="fleet-read-state" data-unread={unread || undefined}>
          {unread ? copy.notifications.readStateUnread : copy.notifications.readStateRead}
        </span>
      </div>
      {notification.body.trim().length > 0 && <p className="fleet-notification-body">{notification.body}</p>}
      <div className="fleet-notification-meta">
        <span>{formatDateTime(notification.createdAt, copy)}</span>
        {notification.channels.length > 0 && (
          <span>
            {notification.channels.map((channel) => copy.notifications.channels[channel]).join(' / ')}
          </span>
        )}
      </div>
      <div className="fleet-notification-actions" role="group" aria-label={notification.title}>
        {unread && (
          <Button size="sm" disabled={marking} aria-busy={marking || undefined} onClick={onMarkRead}>
            <BusyLabel busy={marking}>{marking ? copy.notifications.markingRead : copy.notifications.markRead}</BusyLabel>
          </Button>
        )}
        {notification.scheduleId && (
          <Button size="sm" variant="quiet" onClick={onOpenSchedule}>
            <Icon name="clock" /> {copy.notifications.openSchedule}
          </Button>
        )}
        {notification.sessionKey && (
          <Button size="sm" variant="quiet" onClick={onOpenSession}>
            <Icon name="message" /> {copy.notifications.openSession}
          </Button>
        )}
      </div>
    </li>
  )
}
