import pg from 'pg';

const summaries = new Map(Object.entries({
  '22001': 'Value is too long',
  '22P02': 'Invalid value format',
  '23502': 'Missing required value',
  '23503': 'Foreign key violation',
  '23505': 'Unique constraint violation',
  '23514': 'Check constraint violation',
  '23P01': 'Exclusion constraint violation',
  '25P03': 'Idle transaction timed out',
  '28000': 'Database sign-in refused',
  '28P01': 'Database sign-in refused',
  '3D000': 'Database does not exist',
  '40001': 'Serialization failure',
  '40P01': 'Deadlock detected',
  '42601': 'SQL syntax error',
  '42703': 'Column does not exist',
  '42P01': 'Table does not exist',
  '42501': 'Database permission denied',
  '53300': 'Too many database connections',
  '55P03': 'Lock unavailable',
  '57014': 'Query canceled or timed out',
  '57P01': 'Database shut down',
  '57P03': 'Database is starting up or shutting down',
  DB_CLOSED: 'Database connection is closed',
  DB_BACKOFF: 'Database reconnect is backed off',
  DB_QUERY_TIMEOUT: 'Database query timed out',
  DB_POOL_SIZE: 'ARCHIE_DB_POOL_MAX must be a whole number from 1 to 50',
  TIMEOUT: 'Database operation timed out',
  ECONNREFUSED: 'Connection refused',
  ECONNRESET: 'Connection reset',
  EPIPE: 'Connection closed',
  ETIMEDOUT: 'Connection timed out',
  ENOTFOUND: 'Database hostname not found',
  EAI_AGAIN: 'Database hostname lookup failed',
  EHOSTUNREACH: 'Database host unreachable',
  ENETUNREACH: 'Database network unreachable',
  CERT_HAS_EXPIRED: 'Database certificate has expired',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'Database certificate is self-signed',
  SELF_SIGNED_CERT_IN_CHAIN: 'Database certificate chain is self-signed',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'Database certificate verification failed',
  ERR_TLS_CERT_ALTNAME_INVALID: 'Database certificate hostname mismatch',
}));

const errorNames = new Set(['Error', 'TypeError', 'RangeError', 'AbortError', 'TimeoutError', 'AggregateError']);
// Only names from our schema are logged, including common constraints and indexes.
const schema = new Map(Object.entries({
  asked_changes: 'pkey bot_id_user_id_fkey from_check run_id_key run_id_user_id_fkey status_check',
  background_run_days: 'pkey bot_id_fkey enqueued_check hooks_check hooks_started_check rules_check rules_started_check started_check',
  bot_connections: 'pkey bot_id_user_id_fkey connection_id_user_id_fkey',
  bot_discord_apps: 'pkey app_id_check app_id_key app_name_check bot_id_fkey bot_user_id_check bot_user_key status_check sync_note_check user_id_fkey',
  bot_slack_apps: 'pkey app_id_check app_id_key app_name_check bot_id_fkey bot_user_id_check status_check team_id_check user_id_fkey',
  bots: 'pkey avatar_background_check avatar_drawing avatar_figure_check avatar_id_check avatar_id_key avatar_pair avatar_png_check disk_id_key display_name_check greeting_check icon_check id_user_id_key name_check personality_check sandbox_id_key user_id_fkey user_name_live_idx',
  chores: 'pkey kind_check one_running_per_user_idx status_check user_id_fkey',
  connect_links: 'pkey surface_check',
  connection_secrets: 'pkey user_id_fkey',
  connections: 'pkey auth_check host_idx id_user_id_key status_check tool_check user_id_fkey user_id_provider_key',
  discord_secrets: 'pkey state_check user_id_fkey',
  digest_answers: 'pkey bot_id_user_id_fkey run_id_fkey user_id_fkey',
  digest_bots: 'pkey bot_id_user_id_fkey user_id_fkey',
  digests: 'pkey minute_check user_id_fkey',
  discord_unlinks: 'pkey bot_id_fkey',
  hooks: 'pkey secret_hash_check secret_hash_key trigger_id_fkey',
  identities: 'pkey one_per_service_idx owner_key surface_check surface_workspace_id_external_user_id_key user_id_fkey web_check',
  live_sessions: 'pkey',
  machine_slots: 'pkey slot_check user_id_fkey user_id_key',
  oauth_states: 'pkey link_hash_fkey',
  owner_dms: 'pkey surface_check user_id_fkey user_id_surface_workspace_id_external_user_id_fkey',
  page_files: 'pkey bytes_check message_id_fkey',
  page_inbox: 'pkey message_id_fkey press_idx',
  page_messages: 'pkey bot_id_user_id_fkey buttons_check files_check look_check text_check user_id_fkey',
  profile_facts: 'pkey bot_id_fkey check once_idx status_check text_check user_id_fkey',
  profiles: 'pkey user_id_fkey',
  push_devices: 'pkey auth_check endpoint_check endpoint_key p256dh_check session_hash_fkey user_id_fkey',
  push_notices: 'pkey user_id_fkey',
  relay_grants: 'pkey bot_id_user_id_fkey connection_id_user_id_fkey for_one guest_id_fkey guest_live_idx live_idx run_id_user_id_fkey token_hash_key',
  run_launches: 'pkey bot_id_user_id_fkey',
  reminder_cards: 'pkey pressed_check run_id_user_id_fkey',
  runs: 'pkey bot_id_user_id_fkey id_user_id_key one_running_per_bot_idx status_check trigger_id_bot_id_fkey trigger_kind_check wake_state_check',
  schema_migrations: 'pkey',
  shared_folder_bots: 'pkey bot_id_user_id_fkey folder_id_user_id_fkey',
  shared_folders: 'pkey id_user_id_key name_check name_idx user_id_fkey',
  slack_unlinks: 'pkey bot_id_fkey',
  standing_approvals: 'pkey args_check bot_id_fkey connection_id_fkey covers_check user_id_fkey',
  suggested: 'pkey user_id_fkey what_check',
  suggestions: 'pkey status_check user_id_fkey user_id_key',
  surface_events: 'pkey user_id_fkey',
  threads: 'pkey bot_id_user_id_fkey surface_check',
  tool_approvals: 'pkey bot_id_user_id_fkey for_one guest_id_fkey one_pending_guest_idx one_pending_idx outcome_check run_id_user_id_fkey status_check',
  tool_cards: 'pkey user_id_fkey', asked_cards: 'pkey user_id_fkey', tool_notes: 'pkey user_id_fkey', asked_notes: 'pkey user_id_fkey', folder_bots_ever: 'pkey bot_id_fkey',
  triggers: 'pkey about_check bot_id_fkey id_bot_id_key kind_check',
  usage_events: 'pkey bot_id_user_id_fkey kind_check quantity_check run_id_user_id_fkey used_for_check user_id_fkey weight_check',
  user_locks: 'pkey user_id_fkey',
  users: 'pkey claude_auth_check home_disk_id_key profile_disk_id_key sandbox_id_key shared_disk_id_key',
  wake_command_results: 'pkey user_id_fkey',
  web_sessions: 'pkey user_id_fkey',
}).map(([table, names]) => [table, new Set(names.split(' ').map((name) => `${table}_${name}`))]));

/** Use SQLSTATE summaries and structured schema metadata. Raw driver messages may include values or the DSN. */
export function dbError(error) {
  const database = error instanceof pg.DatabaseError;
  const code = summaries.has(error?.code) || (database && /^[0-9A-Z]{5}$/.test(error.code)) ? error.code : null;
  const fields = { error: summaries.get(code) ?? (database ? 'PostgreSQL error' : 'Operation failed') };
  if (code) fields.code = code;
  else if (/^Connection terminated due to connection timeout\b|^timeout exceeded when trying to connect$/.test(error?.message ?? '')) {
    fields.error = 'Database connection timed out';
    fields.kind = 'timeout';
  } else if (/^Connection terminated(?: unexpectedly)?$/.test(error?.message ?? '')) {
    fields.error = 'Database connection lost';
  } else if (errorNames.has(error?.name)) fields.kind = error.name;
  if (database && code?.startsWith('23')) {
    const constraints = schema.get(error.table);
    if (constraints) fields.table = error.table;
    if (constraints?.has(error.constraint)) fields.constraint = error.constraint;
  }
  return fields;
}
