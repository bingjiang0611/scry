export type QoderAuthAccessStatus = 'ok' | 'missing' | 'denied' | 'error'

export interface QoderAuthAccessSnapshot {
  status: QoderAuthAccessStatus
  canOpenSystemSettings: boolean
  credentialPath: string
}
