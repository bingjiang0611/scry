// A narrow opt-in route for a device-facing request. `peerCertificateSHA256`
// is always derived from the verified inner-mTLS peer certificate, never from a
// request field, and dispatch re-authorizes the active grant before calling it.
export interface AuthenticatedRemoteRoute {
  readonly op: string
  // Optional liveness check so ping does not advertise a route whose backing
  // service failed to initialize.
  readonly available?: () => boolean
  handle(peerCertificateSHA256: string, request: Readonly<Record<string, unknown>>): Promise<unknown> | unknown
}
