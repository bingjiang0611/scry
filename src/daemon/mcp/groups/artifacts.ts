import { parseArtifactInput, type ArtifactInput, type ArtifactVersion } from '../../../shared/artifacts'
import type { AgentCallerIdentity, ToolGroup } from '../tool-group'
import { toolError, toolText } from './tool-result'

const title = { type: 'string', maxLength: 160 }
const path = { type: 'string' }

export const ARTIFACT_GROUP = 'artifact.publish'

export function createArtifactGroup(
  publish: (caller: AgentCallerIdentity, input: ArtifactInput) => Promise<ArtifactVersion>
): ToolGroup {
  return {
    id: ARTIFACT_GROUP,
    schemaVersion: 1,
    access: 'write',
    providers: {},
    limits: { perRun: 24, perMinute: 12, maxConcurrent: 4, timeoutMs: 30_000 },
    tools: [{
      name: 'scry_artifact_publish',
      description: 'Show a saved deliverable in this conversation’s Artifacts tab. Use a workspace-relative path, or HTML frames for design. HTML must be self-contained (inline CSS/JS, data images). Reuse artifactId to update.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'title'],
        properties: {
          kind: { type: 'string', enum: ['html', 'markdown', 'image', 'design'] },
          title,
          artifactId: { type: 'string' },
          path,
          frames: {
            type: 'array', minItems: 1, maxItems: 8,
            items: {
              type: 'object', additionalProperties: false, required: ['title', 'path', 'width', 'height'],
              properties: {
                title, path,
                width: { type: 'integer', minimum: 160, maximum: 2560 },
                height: { type: 'integer', minimum: 120, maximum: 2560 }
              }
            }
          }
        }
      }
    }],
    async handle({ caller, args }) {
      let input: ArtifactInput
      try {
        input = parseArtifactInput(args)
      } catch (error) {
        return toolError('invalid_request', error instanceof Error ? error.message : '作品参数无效')
      }
      try {
        const { artifactId, versionId } = await publish(caller, input)
        return toolText({ artifactId, versionId })
      } catch (error) {
        return toolError('publish_failed', error instanceof Error && !('code' in error) ? error.message : '无法发布作品，请检查文件和会话状态')
      }
    }
  }
}
