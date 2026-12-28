/**
 * C's own tool budgets. The cross-session limits (hop, rate, queue) live in A's
 * `src/shared/session-messaging-limits.ts`; these are the shape limits of one tool call.
 */
export const SESSION_GROUP_SCHEMA_VERSION = 1

export const SESSION_LIST_DEFAULT_LIMIT = 20
export const SESSION_LIST_MAX_LIMIT = 100

export const SESSION_READ_DEFAULT_LIMIT = 20
export const SESSION_READ_MAX_LIMIT = 50
export const SESSION_READ_DEFAULT_CHARS_PER_ITEM = 2000
export const SESSION_READ_MAX_CHARS_PER_ITEM = 8000
/** One page never exceeds this many characters; a 50-item page cannot balloon into a megabyte. */
export const SESSION_READ_PAGE_CHARS = 20_000

export const SESSION_GROUP_TIMEOUT_MS = 30_000
export const SESSION_DELEGATE_WAIT_HEADROOM_MS = 1_000
export const SESSION_WAIT_DEFAULT_TIMEOUT_MS = 20_000
export const SESSION_WAIT_MAX_TIMEOUT_MS = 25_000

export const SESSION_INTERRUPT_MAX_REASON = 500

export const SESSION_MAX_MESSAGE_BYTES = 16 * 1024
export const SESSION_MAX_CLIENT_REQUEST_ID = 200
