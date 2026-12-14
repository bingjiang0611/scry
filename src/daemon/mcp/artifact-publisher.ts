import { randomUUID } from 'node:crypto'
import { canonicalJson, sha256Hex } from '../../host-runtime/orchestration/canonical-json'
import { publishArtifact } from '../../main/artifact-store'
import type { ArtifactInput, ArtifactVersion } from '../../shared/artifacts'
import type { SessionMessagingAuthority } from './session-messaging-wiring'
import type { AgentCallerIdentity } from './tool-group'

export async function publishForCaller(
  userDataDir: string,
  authority: SessionMessagingAuthority | undefined,
  caller: AgentCallerIdentity,
  input: ArtifactInput
): Promise<ArtifactVersion> {
  if (!authority) throw new Error('会话服务不可用')
  const { sink } = authority
  const { sessionKey, appSessionKey = '', runId: appRunId, providerId, providerSessionKey } = caller
  const cwd = sink.getSession(sessionKey)?.cwd ?? ''
  const payload = { sessionKey, appSessionKey, appRunId, providerId, providerSessionKey, cwd, inputSha256: sha256Hex(canonicalJson(input)) }
  const authorization = sink.execute({
    type: 'artifact.authorize_publish',
    commandId: randomUUID(),
    actor: `agent:${sha256Hex(providerSessionKey)}`,
    scope: 'system',
    at: Date.now(),
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  })
  if (authorization.kind !== 'accepted') throw new Error('只能在当前运行的托管会话中发布作品')
  return publishArtifact(userDataDir, appSessionKey, cwd, input, appRunId)
}
