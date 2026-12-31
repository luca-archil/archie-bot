// Shared domain types (JSDoc). They mirror the tables in packages/db/migrations.
// Values that are stored as text with a CHECK constraint are listed as frozen arrays
// so code and schema can be checked against each other (see packages/db/test).

/** Chat surfaces. New surfaces are adapters behind the Surface interface. */
export const SURFACES = Object.freeze(['slack', 'discord', 'web']);

/** Those a person can sign in to archie's page with, so also those a sign-in link can be for. On archie's own page ('web') only the owner is let in (people_may). */
export const SIGN_IN_SURFACES = Object.freeze(['slack', 'discord']);

/** What can wake a bot. */
export const TRIGGER_KINDS = Object.freeze(['message', 'schedule', 'task', 'watch', 'hook', 'event', 'rule']);

/** Life of one run: wake → work → sleep. */
export const RUN_STATUSES = Object.freeze(['queued', 'running', 'succeeded', 'failed', 'cancelled']);

/** Kinds of metered usage written per run. */
export const USAGE_KINDS = Object.freeze(['model_tokens', 'sandbox_seconds', 'exec_calls', 'disk_bytes']);

/**
 * @typedef {object} User
 * @property {string} id
 * @property {string|null} displayName
 * @property {string} plan                 'free' until billing is decided
 * @property {string|null} timeZone        an IANA name; null: not known yet, taken as UTC
 * @property {string|null} profileDiskId   Archil disk with the shared user profile (archie-u-<id>)
 * @property {string|null} homeDiskId      Archil disk holding ~/.claude (archie-h-<id>); mounted only by the user's sandbox
 * @property {string|null} sandboxId       the user's Archil sandbox (archie-s-<id>), which runs all their bots
 * @property {Date} createdAt
 */

/**
 * A user's account on one surface, e.g. a Slack user in one workspace.
 * @typedef {object} Identity
 * @property {string} id
 * @property {string} userId
 * @property {'slack'|'discord'|'web'} surface
 * @property {string} workspaceId   Slack team id / Discord guild id ('' for DMs outside a workspace)
 * @property {string} externalUserId
 */

/**
 * @typedef {object} Bot
 * @property {string} id
 * @property {string} userId
 * @property {string} name       unique per user
 * @property {string} job        what this bot is for (seeds memory/job.md)
 * @property {string|null} diskId      Archil disk (archie-b-<id>)
 * @property {string|null} sandboxId   unused since decision 6 (one sandbox per user: User.sandboxId)
 * @property {object|null} homeChannel  where background runs post: { surface, workspaceId, channelId }, or
 *   { surface, workspaceId, externalUserId } for a private message to the owner, which it starts as
 * @property {Date} createdAt
 * @property {Date|null} deletedAt
 */

/**
 * A user's connection to an outside service (OAuth or key). Tokens never live here:
 * secretRef points at the vault entry that is injected at egress.
 * @typedef {object} Connection
 * @property {string} id
 * @property {string} userId
 * @property {string} provider   e.g. 'google', 'github', 'notion'
 * @property {string|null} secretRef
 * @property {string} status     'active' | 'revoked' | 'error'
 */

/**
 * @typedef {object} Trigger
 * @property {string} id
 * @property {string} botId
 * @property {'message'|'schedule'|'task'|'watch'|'hook'|'event'|'rule'} kind
 * @property {object} spec        schedule: { when }, task: { prompt, due }, watch: { source, check, intervalSec }
 * @property {boolean} enabled
 * @property {Date|null} nextRunAt
 * @property {string|null} lastHash   watches: hash of the last result
 */

/**
 * @typedef {object} Run
 * @property {string} id
 * @property {string} userId     always the bot's owner (enforced by the schema)
 * @property {string} botId
 * @property {string|null} triggerId  must be a trigger of the same bot
 * @property {'message'|'schedule'|'task'|'watch'|'hook'|'event'|'rule'} triggerKind
 * @property {object} event
 * @property {'queued'|'running'|'succeeded'|'failed'|'cancelled'} status
 * @property {Date|null} startedAt
 * @property {Date|null} finishedAt
 * @property {string|null} error
 */

export {};
