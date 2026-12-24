// A fleet handler receives the trusted, grant-bound machine id of the peer and
// the business request. The transport authorizes and re-authorizes the peer
// before invoking it; handlers must not accept an actor/machine identity from
// request data.
export type FleetHandler = (peerId: string, request: unknown) => Promise<unknown>
