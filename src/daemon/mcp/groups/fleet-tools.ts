import {
  FLEET_MAX_CLIENT_REQUEST_ID,
  FLEET_MAX_DEPENDENCIES,
  FLEET_SCHEDULE_HISTORY_MAX_LIMIT,
  FLEET_SCHEDULE_LIST_MAX_LIMIT,
  FLEET_SESSION_LIST_MAX_LIMIT
} from '../../../shared/fleet'
import type { McpToolDefinition, ToolGroupId, ToolGroupLimits } from '../tool-group'

export const FLEET_GROUP_ID: ToolGroupId = 'fleet'
export const FLEET_GROUP_SCHEMA_VERSION = 1
export const SCHEDULE_NOTIFY_MAX_SUMMARY = 1_000

export const FLEET_GROUP_LIMITS: ToolGroupLimits = {
  perRun: 300,
  perMinute: 90,
  maxConcurrent: 4,
  timeoutMs: 30_000
}

const clientRequestId = { type: 'string', minLength: 1, maxLength: FLEET_MAX_CLIENT_REQUEST_ID } as const
const scheduleId = { type: 'string', minLength: 1, maxLength: 128 } as const
const machineId = { type: 'string', minLength: 1, maxLength: 128 } as const
const cursor = { type: 'string', maxLength: 512 } as const
const modelChoice = {
  type: 'object',
  description: '{ provider, model, effort? }'
} as const
const modelPlan = {
  type: 'object',
  description: '{ preferred: { provider, model, effort? }, fallbacks: [...] }'
} as const
const scheduleTrigger = {
  type: 'object',
  description: 'once{at} | interval{everyMs,anchorAt} | cron{expression,timezone}'
} as const
const scheduleWorkspace = {
  type: 'object',
  description: 'git_repo{repository,branch?,paths?} | machine_paths{paths,branch?}'
} as const
const placement = {
  type: 'object',
  description: 'auto | prefer{machineIds} | fixed{machineIds}'
} as const
const notification = {
  type: 'object',
  description: '{ policy: always|failure|agent|never, channels: desktop|iphone|center[] }'
} as const
const sessionWorkspace = {
  type: 'object',
  description: 'path{path,branch?} | git_repo{repository,branch?}'
} as const
const RUN_STATUSES = ['pending', 'starting', 'running', 'succeeded', 'failed', 'stopped', 'skipped', 'unknown'] as const

const draftProperties = {
  name: { type: 'string', minLength: 1, maxLength: 200 },
  prompt: { type: 'string', minLength: 1, description: 'up to 64 KiB' },
  trigger: scheduleTrigger,
  workspace: scheduleWorkspace,
  placement,
  strict: { type: 'boolean' },
  models: modelPlan,
  notification,
  overlap: { type: 'string', enum: ['skip', 'queue_once'] },
  dependsOn: { type: 'array', maxItems: FLEET_MAX_DEPENDENCIES, items: { type: 'string' } }
} as const

const draftSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['name', 'prompt', 'trigger', 'workspace', 'models'],
  properties: draftProperties
} as const

const patchSchema = {
  type: 'object',
  additionalProperties: false,
  description: 'at least one field',
  properties: {
    ...draftProperties,
    state: { type: 'string', enum: ['active', 'paused'] }
  }
} as const

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const
const DESTRUCTIVE_WRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } as const

export const FLEET_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'scry_schedule_create',
    description:
      'Create a schedule that runs an agent prompt on a trigger. `clientRequestId` is the idempotency key. Placement, notification, overlap and dependency fields default when omitted; notification policy `agent` lets the scheduled run call scry_schedule_notify.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['clientRequestId', 'draft'],
      properties: { clientRequestId, draft: draftSchema }
    },
    annotations: WRITE
  },
  {
    name: 'scry_schedule_list',
    description: 'List schedules with their state, revision and next run time. Read-only; page with cursor and limit.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        state: { type: 'string', enum: ['active', 'paused', 'completed', 'all'] },
        cursor,
        limit: { type: 'integer', minimum: 1, maximum: FLEET_SCHEDULE_LIST_MAX_LIMIT }
      }
    },
    annotations: READ_ONLY
  },
  {
    name: 'scry_schedule_get',
    description: 'Read one schedule by id. Read-only.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['scheduleId'],
      properties: { scheduleId }
    },
    annotations: READ_ONLY
  },
  {
    name: 'scry_schedule_update',
    description:
      'Update a schedule using its current revision (optimistic concurrency). `clientRequestId` is the idempotency key; `patch` must change at least one field.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['scheduleId', 'revision', 'patch', 'clientRequestId'],
      properties: {
        scheduleId,
        revision: { type: 'integer', minimum: 0 },
        patch: patchSchema,
        clientRequestId
      }
    },
    annotations: WRITE
  },
  {
    name: 'scry_schedule_delete',
    description: 'Delete a schedule using its current revision. `clientRequestId` is the idempotency key.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['scheduleId', 'revision', 'clientRequestId'],
      properties: {
        scheduleId,
        revision: { type: 'integer', minimum: 0 },
        clientRequestId
      }
    },
    annotations: DESTRUCTIVE_WRITE
  },
  {
    name: 'scry_schedule_run',
    description:
      'Trigger a manual run of a schedule. `clientRequestId` is the idempotency key. The run is only reported as started when its returned status is known; `unknown` is an error.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['scheduleId', 'clientRequestId'],
      properties: { scheduleId, clientRequestId }
    },
    annotations: WRITE
  },
  {
    name: 'scry_schedule_history',
    description: 'List runs of one schedule, filtered by status or time range. Read-only; page with cursor and limit.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['scheduleId'],
      properties: {
        scheduleId,
        status: {
          type: 'array',
          maxItems: RUN_STATUSES.length,
          items: { type: 'string', enum: RUN_STATUSES }
        },
        from: { type: 'integer', minimum: 0 },
        to: { type: 'integer', minimum: 0 },
        cursor,
        limit: { type: 'integer', minimum: 1, maximum: FLEET_SCHEDULE_HISTORY_MAX_LIMIT }
      }
    },
    annotations: READ_ONLY
  },
  {
    name: 'scry_schedule_stop',
    description:
      'Stop one run of a schedule. `clientRequestId` is the idempotency key. An `unknown` run status is an error; check scry_schedule_history before retrying.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['scheduleId', 'runId', 'clientRequestId'],
      properties: {
        scheduleId,
        runId: { type: 'string', minLength: 1, maxLength: 128 },
        reason: { type: 'string', minLength: 1, maxLength: 500 },
        clientRequestId
      }
    },
    annotations: WRITE
  },
  {
    name: 'scry_machine_list',
    description: 'List paired and known machines with their availability. Read-only.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    annotations: READ_ONLY
  },
  {
    name: 'scry_machine_status',
    description: 'Read one machine’s providers, workspaces and active runs. Read-only.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['machineId'],
      properties: { machineId }
    },
    annotations: READ_ONLY
  },
  {
    name: 'scry_machine_workspaces',
    description: 'List workspaces observed on one machine. `refresh` asks for a fresh observation; read-only.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['machineId'],
      properties: {
        machineId,
        refresh: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: FLEET_SESSION_LIST_MAX_LIMIT }
      }
    },
    annotations: READ_ONLY
  },
  {
    name: 'scry_machine_providers',
    description: 'List provider availability and models on one machine. `refresh` asks for a fresh observation; read-only.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['machineId'],
      properties: { machineId, refresh: { type: 'boolean' } }
    },
    annotations: READ_ONLY
  },
  {
    name: 'scry_machine_select',
    description:
      'Select a machine for a placement mode, optionally constrained by workspace and models. Returns the selection and any per-machine rejection reasons; no match is not a selection.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['placement'],
      properties: {
        placement,
        workspace: scheduleWorkspace,
        models: modelPlan
      }
    },
    annotations: READ_ONLY
  },
  {
    name: 'scry_session_create',
    description:
      'Create a session on a paired machine with its workspace, model and first prompt. `clientRequestId` is the idempotency key.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['clientRequestId', 'machineId', 'workspace', 'model', 'prompt'],
      properties: {
        clientRequestId,
        machineId,
        workspace: sessionWorkspace,
        model: modelChoice,
        prompt: { type: 'string', minLength: 1, description: 'up to 64 KiB' },
        title: { type: 'string', minLength: 1, maxLength: 200 }
      }
    },
    annotations: WRITE
  }
]

export const SCHEDULE_NOTIFY_TOOL: McpToolDefinition = {
  name: 'scry_schedule_notify',
  description:
    'Send the agent-chosen notification for the current scheduled run. Only available when this run was started by a schedule whose notification policy is `agent`, and at most once per run. The host binds the schedule from the active run; arguments cannot name another run or schedule.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['summary'],
    properties: {
      summary: { type: 'string', minLength: 1, maxLength: SCHEDULE_NOTIFY_MAX_SUMMARY }
    }
  },
  annotations: WRITE
}
