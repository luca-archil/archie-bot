// Scoped runtime database logins, phase A: one NOLOGIN group role per program, table-level least privilege, and a check each
// program makes on its own connection. Design: notes/plan/scoped-runtime-logins.md and Red Team's
// notes/security/2026-12-22-live-postgres-runtime-roles.md. The admin login stays the only one that migrates, backs up or lays out roles.

import { SLACK_APP_READS, SLACK_APP_ROUTINES } from './slack-apps.js';

/** The group role each program's login is a member of. A login is a member of its one role and nothing else. */
export const RUNTIME_ROLES = Object.freeze({ gateway: 'archie_gateway', web: 'archie_web', worker: 'archie_worker' });
const SERVICES = Object.keys(RUNTIME_ROLES);

// I insert, U update, D delete. Nothing else is ever granted (no TRUNCATE, TRIGGER, REFERENCES). Derived from what each program
// runs today (its own SQL, the typed functions it calls and the library code it uses), so a program works with exactly its writes.
const GRANTS = {
  gateway: {
    surface_events: 'ID', runs: 'IU', chores: 'I', threads: 'IU', connect_links: 'ID', live_sessions: 'IUD', owner_dms: 'IU', triggers: 'IUD',
    wake_command_results: 'IU', profile_facts: 'IUD', profiles: 'IU', page_messages: 'I', page_inbox: 'D',
  },
  web: {
    bots: 'IU', bot_connections: 'IUD', connections: 'IUD', connection_secrets: 'IUD', connect_links: 'IUD',
    gateway_copy_ack: 'IUD', identities: 'IU', oauth_states: 'IUD', users: 'IU', web_sessions: 'IUD',
    triggers: 'IUD', background_run_days: 'IU', runs: 'IU', chores: 'IU', wake_command_results: 'IU', profiles: 'IU', profile_facts: 'IUD',
    owner_dms: 'ID', relay_grants: 'IUD', tool_approvals: 'IU', machine_slots: 'IUD', run_launches: 'IUD', user_locks: 'IU', guest_reminders: 'D', bot_check_ins: 'IU',
    page_messages: 'ID', page_inbox: 'I', page_files: 'I', push_devices: 'ID', hooks: 'IU', standing_approvals: 'D', digests: 'IU', digest_bots: 'ID', shared_folders: 'IUD', shared_folder_bots: 'ID', folder_bots_ever: 'I', quiet_channels: 'ID', quiet_new: 'IUD', channel_limits: 'IUD', rule_skips: 'ID', where_i_am: 'IUD',
  },
  worker: {
    usage_events: 'I', bots: 'IU', runs: 'IU', threads: 'IU', surface_events: 'D', connect_links: 'ID',
    relay_grants: 'IUD', connection_secrets: 'UD', machine_slots: 'IUD', run_launches: 'ID',
    user_locks: 'IU', triggers: 'U', background_run_days: 'IU', profile_facts: 'IUD', profiles: 'IU', tool_approvals: 'IUD',
    owner_dms: 'ID', connections: 'UD', guest_messages: 'UD', join_looks: 'UD', talk: 'ID', asked_changes: 'UD', guest_reminders: 'UD', guest_days: 'IUD', page_messages: 'ID', push_notices: 'ID', reminder_cards: 'I', digest_answers: 'ID', tool_cards: 'IUD', tool_notes: 'IUD', asked_cards: 'IUD', asked_notes: 'IUD',
  },
};
// What the gateway, the program that listens to the outside, can read: these tables, and of most only the columns its own statements name.
// A table or column that is not here is not readable, so a new one is not until somebody writes it down. It has none of the approval or
// grant tables (a press goes through tool_approval_press), no connection, session, secret or usage table, no hash of a sign-in link and
// nothing of a run's text. PostgreSQL also wants SELECT on a column that only appears in a WHERE, a SET or an ON CONFLICT.
// The defaults for new tables that the layout takes back are those of this schema, set by the role that applies it. Nothing here sets others;
// on a database set up elsewhere, look first for defaults without a schema or of another creator (pg_default_acl).
const READS = {
  gateway: {
    users: ['id', 'claude_signed_in', 'login_expired_at', 'sandbox_id', 'deleting_at', 'time_zone', 'paused_at'],
    identities: ['user_id', 'surface', 'workspace_id', 'external_user_id', 'created_at'],
    bots: ['id', 'user_id', 'name', 'job', 'display_name', 'personality', 'greeting', 'avatar_id', 'avatar_png', 'ready_at', 'created_at', 'deleted_at'],
    bot_discord_apps: ['bot_id', 'user_id', 'app_id', 'bot_user_id', 'version', 'status', 'sync_profile', 'synced_name', 'synced_avatar', 'guests', 'guests_rev', 'joins', 'joins_rev'],
    bot_slack_apps: SLACK_APP_READS,
    surface_events: ['dedupe_key', 'answer', 'user_id', 'created_at'],
    threads: ['surface', 'workspace_id', 'channel_id', 'thread_id', 'user_id', 'bot_id', 'session_id'],
    runs: ['id', 'user_id', 'bot_id', 'trigger_id', 'trigger_kind', 'reply_to', 'status', 'created_at', 'finished_at', 'claim_id', 'lease_until', 'wake_state'],
    owner_dms: ['user_id', 'surface', 'workspace_id', 'external_user_id', 'channel_id', 'app', 'verif'],
    connect_links: ['expires_at'],
    live_sessions: ['id', 'claim', 'session', 'resuming_ms'],
    triggers: ['id', 'bot_id', 'kind', 'spec', 'enabled', 'next_run_at', 'created_at'],
    wake_command_results: ['user_id', 'request_id', 'result'],
    profile_facts: ['id', 'user_id', 'bot_id', 'status', 'text', 'fingerprint', 'created_at', 'decided_at'],
    profiles: ['user_id', 'rev', 'removed_rev', 'saved_facts', 'saved_bytes'],
    page_messages: ['id', 'user_id', 'mine'], // what was said only through page_inbox_take
    page_inbox: ['id'],
  },
};
// The other two read everything but these: tables whose rows they have no business seeing. (Secrets tables only hold vault names, never tokens.)
const NO_READ = {
  web: ['tool_notes', 'asked_notes', 'push_notices', 'reminder_cards', 'digest_answers', 'suggested', 'guest_messages', 'join_looks', 'page_files', 'talk', 'people', 'people_changes', 'people_policy', 'people_proposals'],
  worker: ['web_sessions', 'push_devices', 'hooks', 'standing_approvals', 'oauth_states', 'page_inbox', 'people', 'people_changes', 'people_policy', 'people_proposals', 'quiet_channels', 'quiet_new', 'channel_limits', 'rule_skips', 'bot_alone', 'where_i_am'],
};
// UPDATE on named columns only. The gateway locks the owner row (FOR NO KEY UPDATE, FOR SHARE) to serialise admissions and keep the
// account-deletion fence, and PostgreSQL needs UPDATE on one column for either lock; created_at is the one column that means nothing.
// The worker takes and finishes chores and keeps the machine and Claude sign-in state of an account. It can neither say that an account is
// to be deleted (users.deleting_at) nor turn a chore into a deletion or give it to someone else (chores.kind, chores.user_id). The columns
// it has on chores do not reach a deletion: chores_guard (accountDeletionGuardSql) refuses that row to every program.
const PAGE_EDITS = ['text', 'buttons', 'changed_at']; // what a message on the page says, never whose it is or who wrote it
const COLUMN_UPDATES = {
  gateway: { users: ['created_at'], page_messages: PAGE_EDITS },
  web: {},
  worker: {
    users: ['home_disk_id', 'profile_disk_id', 'shared_disk_id', 'sandbox_id', 'sandbox_image_id', 'claude_signed_in', 'login_expired_at', 'login_noticed_at', 'login_notice_retry_at',
      'limited_until', 'limit_noticed_at', 'limit_notice_pending', 'limit_reset_known', 'background_resume_after', 'tools_revocation_attempted_at'],
    chores: ['status', 'attempts', 'waits', 'not_before', 'claim_id', 'lease_until'],
    bot_check_ins: ['status', 'claim_id', 'lease_until', 'next_at', 'looked_on', 'looks', 'wrote_on', 'writes', 'said_at', 'unanswered'],
    suggestions: ['status', 'claim_id', 'lease_until', 'next_at', 'looked_at'], // never what the owner chose
    reminder_cards: ['sent_at'], // never the words, whose it is or what was pressed
    digests: ['sent_on', 'claim_id', 'lease_until'], // nor here
    digest_answers: ['sent', 'sent_to', 'trying'],
    page_messages: PAGE_EDITS,
  },
};

// Sequences a trigger on a table the program writes takes a value from. Never discord_app_generation: only the routines below take one.
const SEQUENCE_USAGE = { web: ['connections_gen_seq', 'bot_connections_gen_seq'], worker: ['connections_gen_seq', 'bot_connections_gen_seq'], gateway: [] };

const frozen = (value) => { if (value && typeof value === 'object') { Object.values(value).forEach(frozen); Object.freeze(value); } return value; };
/**
 * The tables above, read-only, for whoever compares what a login can do with what the layout gives it (deploy/live-rights.js). reads: a
 * program that is not named there reads every table but noRead's and the managed Slack ones. Routines are in RUNTIME_ROUTINES.
 */
export const RUNTIME_RIGHTS = frozen({ writes: GRANTS, reads: READS, noRead: NO_READ, columnUpdates: COLUMN_UPDATES, sequences: SEQUENCE_USAGE });

/** What the gateway may read: table -> its columns, always by name. Nothing else. */
export const GATEWAY_READS = Object.freeze(READS.gateway);

/** Tables each program may INSERT, UPDATE or DELETE on (some by named column only). */
export const RUNTIME_WRITES = Object.freeze(Object.fromEntries(SERVICES.map((s) => [s, Object.freeze([...new Set([...Object.keys(GRANTS[s]), ...Object.keys(COLUMN_UPDATES[s])])].sort())])));

// The typed routines (SECURITY DEFINER, static SQL, search path pinned, no PUBLIC execute) through which the Discord own-app tables are
// written and an account is removed: no program has INSERT, UPDATE or DELETE on bot_discord_apps or discord_secrets, nor DELETE on users.
// signature -> programs that may execute it (none: only the other routines and the admin login do).
export const RUNTIME_ROUTINES = Object.freeze({
  'account_deletion_mark(uuid)': ['worker'], // one way: from what chores shows to nobody's claim
  'account_deletion_take(integer)': ['worker'],
  'account_deletion_renew(uuid, uuid, uuid, integer)': ['worker'],
  'account_deletion_release(uuid, uuid, uuid, text, integer)': ['worker'],
  'account_deletion_live(uuid, uuid, uuid)': [],
  'account_deletion_names(uuid)': [],
  'account_deletion_unlink(uuid, uuid, uuid)': ['worker'],
  'account_deletion_close(uuid, uuid, uuid)': ['worker'],
  'account_deletion_cleared(uuid, uuid, uuid, text[])': ['worker'],
  'account_deletion_finish(uuid, uuid, uuid)': ['worker'],
  'users_deletion_names()': [], // the trigger on users, which needs nobody's right to run
  'discord_apps_drop(uuid, uuid)': [],
  'discord_bot_unlink(uuid, uuid)': ['web', 'worker'],
  'discord_secret_reserve(uuid, uuid, text, integer)': ['web'],
  'discord_secret_reserve(uuid, uuid, text)': ['web'], // for the image before 0026, which a failed update goes back to
  'discord_secret_abandon(uuid, text)': ['web'],
  'discord_secrets_close(uuid, integer)': ['web'],
  'discord_secrets_close_user(uuid)': [], // for the image before 0027, which uses the admin login
  'discord_secrets_finish(uuid, text[])': ['web'],
  'discord_app_attach(uuid, uuid, text, text, text, boolean, integer)': ['web'],
  'discord_app_sync_profile(uuid, uuid, boolean)': ['web'],
  'discord_app_guests(uuid, uuid, integer, boolean)': ['web'],
  'discord_guest_admit(uuid, integer, integer, text, text, jsonb, text)': ['gateway'], // migration 0030: the gateway's one way to guest_messages
  'quiet_there(jsonb)': ['gateway', 'web', 'worker'], // migrations 0090 and 0093: is a bot silent in that channel? All the gateway and the worker can see of quiet_channels and quiet_new
  'only_there(jsonb)': ['worker'], // migration 0097: does a bot do less for others in that channel? All the worker can see of channel_limits
  'quiet_forget()': [], // migration 0090: the trigger on bots, which needs nobody's right to run
  'rule_fire(uuid, text, integer, text, jsonb, text, boolean)': ['gateway'], // migration 0079: a message that fits a rule, once for each
  'rule_skip_add()': [], 'rule_skips_over()': [], // migration 0098: the triggers on rule_skips, triggers and bots, which need nobody's right to run
  'discord_app_joins(uuid, uuid, integer, boolean)': ['web'],
  'discord_join_look(uuid, integer, integer, text, jsonb)': ['gateway'], // migration 0031: and to join_looks
  'discord_app_level(uuid, uuid, integer, text, text)': ['web'], // migration 0036
  'bot_quiet(uuid, uuid)': ['web'], // migration 0037: all the page can see of join_looks and guest_messages
  'guest_grant_live(uuid)': ['web', 'worker'], // migration 0039: yes or no, for the grant of a message from somebody else
  'bot_talk_forget(uuid, uuid)': ['web'], // migration 0040: deletes, and tells nothing
  'bot_talk_list(uuid, uuid)': ['web'], // migration 0046: the owner's own exchanges, and of others' only where and when
  'bot_talk_remove(uuid, uuid, text, bigint)': ['web'],
  'bot_talk_search(uuid, text[])': ['web'], // migration 0075: only the owner's own exchanges
  'asked_changes_propose(uuid, uuid, jsonb, text, integer)': ['worker'], // what the owner asked a bot in chat to set or cancel
  'asked_changes_press(uuid, uuid, boolean, text, text, text, text, text)': ['gateway'], // and their Allow, which does it
  'suggestions_set(uuid, boolean, text)': ['gateway', 'web'], 'suggestion_propose(uuid, uuid, uuid, text, jsonb, text, text)': ['worker'], 'suggestion_stop(uuid, uuid, text, text, text, text, text)': ['gateway'], // migration 0102
  'suggested_came()': [], 'suggested_forget()': [], // and its triggers on asked_changes and bots, which need nobody's right to run
  'asked_changes_practice(uuid, uuid, text, text, text, text, text)': ['gateway'], // migration 0073: or their Try it now, which saves nothing
  'rule_pass(uuid, uuid, text, text)': ['worker'], // migration 0086: a message a rule passes on to another bot, queued as the run of that rule ends
  'rule_remind(uuid, uuid, text)': ['worker'], // migration 0083: a reminder by a rule, set as the run of that rule ends
  'reminder_press(text, text, text, uuid, text)': ['gateway'], // migration 0068: a button under a reminder, for the person it reminded
  'bot_switches(uuid, uuid)': ['gateway'], // migration 0051: the form with a bot's switches, for its owner in chat
  'bot_switches_set(uuid, uuid, jsonb)': ['gateway'],
  'bot_tools(uuid, uuid)': ['gateway'], 'bot_tools_set(uuid, uuid, boolean, jsonb)': ['gateway'], // migration 0052: the form with a bot's tools, for its owner in chat
  'page_inbox_take()': ['gateway'], // migration 0055: its one way to what the owner says on the page
  'page_messages_sweep()': ['worker'],
  'page_files_sweep()': ['worker'], 'page_files_size()': ['web'], // migration 0061
  'page_texts_sweep()': ['worker'], // migration 0067
  'push_targets(uuid)': ['worker'], 'push_gone(uuid)': ['worker'], // migration 0060: its one way to the browsers that get notifications
  'bot_hand_off(uuid, uuid, uuid, jsonb, integer)': ['worker'], // migration 0064: a job from one bot to another of the same owner
  'guest_reminder_set(uuid, uuid, timestamp with time zone, text)': ['worker'], // migration 0045: the one way to a reminder for somebody else
  'discord_app_mark_broken(uuid, integer)': ['gateway'],
  'discord_app_mark_told(uuid, integer)': ['gateway'],
  'discord_app_synced_avatar(uuid, integer, text)': ['gateway'],
  'discord_app_synced_name(uuid, integer, text)': ['gateway'],
  'discord_app_sync_note(uuid, integer, text)': ['gateway'],
  ...SLACK_APP_ROUTINES, // migrations 0032 to 0036
  'tool_approval_press(uuid, uuid, boolean, text, text, text, text, text)': ['gateway'],
  'asked_note_open(uuid, uuid, text, text, text, text, integer)': ['gateway'], 'asked_note_press(uuid, uuid, boolean, text, text, text, text, text, integer)': ['gateway'], // migration 0092: the private card in the channel they asked in
  'asked_card_here(uuid, uuid, text, text, text, text, text)': [], // migration 0091: the same for what the owner asked for in chat
  'tool_card_here(uuid, uuid, text, text, text, text, text)': [], // migration 0085: only what an answer calls first
  // migration 0087: the private card of somebody who asked in a channel
  'tool_note_open(uuid, uuid, text, text, text, text, integer)': ['gateway'], 'tool_note_press(uuid, uuid, boolean, text, text, text, text, text, integer)': ['gateway'],
  // migration 0062: the text of a call, for its owner to change before they allow it: in a form in chat, or on the page
  'tool_approval_open(uuid, uuid, text, text, text, text, text)': ['gateway', 'web'], 'tool_approval_change(uuid, uuid, text, text, text, text, jsonb)': ['gateway', 'web'],
  // migration 0074: a call its owner doesn't want to be asked about again, from the card of one; and the one way such a call goes without a card
  'standing_shape(jsonb, text[])': [], 'tool_approval_always(uuid, uuid, text, text, text, text, integer)': ['gateway', 'web'], 'use_standing_approval(uuid, uuid, uuid, uuid, uuid, text, text, text, text)': ['web'],
  'standing_goes(uuid, uuid, uuid, uuid, uuid, uuid, text, timestamp with time zone, timestamp with time zone)': ['web'], 'sweep_standing_approvals()': ['worker'],
  // migration 0099: a bot that works on its own: its owner's word for it, and the one way a call of such a bot goes without their Allow
  'bot_alone_set(uuid, uuid, boolean)': ['gateway', 'web'], 'use_alone(uuid, uuid, uuid, uuid, uuid, text, text, text, text, boolean, integer, integer, integer)': ['web'],
  'alone_goes(uuid, uuid, uuid, uuid, uuid, uuid, timestamp with time zone)': ['web'],
  'people_may(text, boolean)': ['gateway', 'web', 'worker'],
  'people_propose(text, text, text, text, text, text, boolean, text)': ['gateway'],
  'people_open(uuid)': [],
  'people_start(uuid, text)': ['web'],
  'people_signed(text, text, text, text, text)': ['web'],
  'people_shown(uuid, text)': ['web'],
  'people_owners(text, text)': [], 'people_same(text)': [], 'people_entry(text, boolean, boolean)': [], 'people_listed()': [], // migration 0057
  'web_session_lives(text)': ['web'], 'web_session_sure(text)': [], 'people_answered(uuid, text)': [], 'people_vouched(uuid, text, text)': ['web'],
  'people_recorded(uuid)': ['web'], 'people_look(uuid, uuid)': ['web'],
  'account_disconnect(text, text, text, text)': ['web'], // the one way a chat account leaves an archie account that goes on
  'account_move(text, text, text, text, text, boolean)': ['web'],
  'bot_own_app_hold(uuid, uuid, text)': ['web'], // migration 0082: does a bot's own app work, and it stays so until what is being turned on for it is saved
  'bots_unlimited(uuid)': ['gateway', 'web', 'worker'], // migration 0080: is this user the owner, who has no limit of bots
  'people_owner(text)': ['web'], // migration 0050: whose archie this is, for the owner's sign-in without a link
  'people_confirm(uuid, text)': ['web'], // never the gateway: it proposes, and its word is not proof of who the owner is
});

/** The one way the gateway reaches an approval: the owner's press on the card that was sent for it. Migration 0028. */
/** copies: as since 0085, also on one of the other cards for the same request (tool-cards.js). */
export function toolApprovalPressSql({ copies = false, replace = false } = {}) {
  return `-- A press on a tool card, in one call. It counts only from the owner, on the message, service, workspace and person the card was sent
-- to, while that is still their recorded direct message, and while the approval is pending and in time. made: this press decided. Otherwise
-- what the approval came to, for the same person on the same card; no row for anybody else. Never the call, its text or its grant.
${replace ? 'CREATE OR REPLACE' : 'CREATE'} FUNCTION tool_approval_press(p_user uuid, p_approval uuid, p_yes boolean, p_surface text, p_workspace text, p_actor text, p_channel text, p_message text)
RETURNS TABLE (status text, outcome text, made boolean) LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
${copies ? '  PERFORM tool_card_here(p_user, p_approval, p_surface, p_workspace, p_actor, p_channel, p_message);\n' : ''}  RETURN QUERY UPDATE tool_approvals a SET status = CASE WHEN p_yes THEN 'approved' ELSE 'declined' END, decided_at = now()
    WHERE a.id = p_approval AND a.user_id = p_user AND a.status = 'pending' AND a.expires_at > now()
      AND a.card_surface = p_surface AND a.card_workspace = p_workspace AND a.card_actor = p_actor
      AND a.card_ref->>'channelId' = p_channel AND a.card_ref->>'messageId' = p_message
      AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = a.user_id AND d.surface = a.card_surface AND d.workspace_id = a.card_workspace
        AND d.external_user_id = a.card_actor AND d.channel_id = a.card_ref->>'channelId' AND d.verif = a.card_dm)
    RETURNING a.status, NULL::text, true;
  IF FOUND THEN RETURN; END IF;
  RETURN QUERY SELECT CASE WHEN a.status = 'approved' AND a.expires_at < now() THEN 'expired' ELSE a.status END, a.outcome, false FROM tool_approvals a
    WHERE a.id = p_approval AND a.user_id = p_user AND ${copies ? '(' : ''}a.card_surface = p_surface AND a.card_workspace = p_workspace AND a.card_actor = p_actor
      AND a.card_ref->>'channelId' = p_channel AND a.card_ref->>'messageId' = p_message${copies ? `
      OR EXISTS (SELECT 1 FROM tool_cards c WHERE c.approval_id = a.id AND c.surface = p_surface AND c.workspace_id = p_workspace AND c.actor = p_actor
        AND c.ref->>'channelId' = p_channel AND c.ref->>'messageId' = p_message))` : ''};
END
$f$;
`;
}

const PRIV = { I: 'INSERT', U: 'UPDATE', D: 'DELETE' };
const lit = (value) => `'${String(value).replaceAll("'", "''")}'`;

/**
 * The SQL that puts the role layout in place in the current schema, safe to run twice: create the roles if missing, take every right
 * from PUBLIC and the roles (also what new tables would be given), then give each role exactly what is above. Run by the admin login, by migrations 0025 to 0032 and again after a
 * restore (pg_restore --no-owner --no-privileges drops the privileges, not the roles).
 */
export function runtimeLayoutSql() {
  const lines = [];
  for (const service of SERVICES) {
    const role = lit(RUNTIME_ROLES[service]);
    lines.push(`  EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', s, ${role});`);
    for (const [table, columns] of Object.entries(READS[service] ?? {})) {
      lines.push(`  EXECUTE format('GRANT SELECT (${columns.join(', ')}) ON %I.%I TO %I', s, ${lit(table)}, ${role});`);
    }
    if (!READS[service]) {
      lines.push(`  FOR t IN SELECT c.relname FROM pg_class c WHERE c.relnamespace = s::regnamespace AND c.relkind IN ('r', 'p') AND c.relname NOT LIKE 'slack\\_managed\\_%' AND c.relname <> ALL (ARRAY[${NO_READ[service].map(lit).join(', ')}]::text[]) LOOP`);
      lines.push(`    EXECUTE format('GRANT SELECT ON %I.%I TO %I', s, t, ${role});`);
      lines.push('  END LOOP;');
    }
    for (const [table, privs] of Object.entries(GRANTS[service])) {
      const allowed = [...privs].map((p) => PRIV[p]);
      const update = allowed.includes('UPDATE');
      for (const privilege of allowed.filter((p) => p !== 'UPDATE')) lines.push(`  EXECUTE format('GRANT ${privilege} ON %I.%I TO %I', s, ${lit(table)}, ${role});`);
      if (update) lines.push(`  EXECUTE format('GRANT UPDATE ON %I.%I TO %I', s, ${lit(table)}, ${role});`);
      if (allowed.includes('INSERT')) {
        lines.push(`  FOR q IN SELECT sq.relname FROM pg_depend d JOIN pg_class sq ON sq.oid = d.objid AND sq.relkind = 'S' WHERE d.refobjid = format('%I.%I', s, ${lit(table)})::regclass AND d.deptype IN ('a', 'i') LOOP`);
        lines.push(`    EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, q, ${role});`);
        lines.push('  END LOOP;');
      }
    }
    for (const [table, columns] of Object.entries(COLUMN_UPDATES[service])) {
      lines.push(`  EXECUTE format('GRANT UPDATE (${columns.map(() => '%I').join(', ')}) ON %I.%I TO %I', ${columns.map(lit).join(', ')}, s, ${lit(table)}, ${role});`);
    }
    for (const sequence of SEQUENCE_USAGE[service]) {
      lines.push(`  IF to_regclass(format('%I.%I', s, ${lit(sequence)})) IS NOT NULL THEN EXECUTE format('GRANT USAGE ON SEQUENCE %I.%I TO %I', s, ${lit(sequence)}, ${role}); END IF;`);
    }
  }
  const roles = SERVICES.map((s) => lit(RUNTIME_ROLES[s])).join(', ');
  return `DO $layout$
DECLARE
  s text := current_schema();
  r text;
  t text;
  q text;
BEGIN
  FOREACH r IN ARRAY ARRAY[${roles}] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', r);
    END IF;
    EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', s, r);
    EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I', s, r);
    EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I', s, r);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON TABLES FROM %I', s, r);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM %I', s, r);
  END LOOP;
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM PUBLIC', s);
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM PUBLIC', s);
  EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM PUBLIC', s);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON TABLES FROM PUBLIC', s);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM PUBLIC', s);
${lines.join('\n')}
${routineLines().join('\n')}
END
$layout$;
`;
}

/** Only the rights on these routines, for a migration that adds them and changes nothing else. */
export const routineGrantsSql = (signatures) => `DO $grants$
DECLARE
  s text := current_schema();
BEGIN
${routineLines(signatures).join('\n')}
END
$grants$;
`;

function routineLines(signatures = Object.keys(RUNTIME_ROUTINES)) {
  const out = [];
  for (const signature of signatures) {
    const services = RUNTIME_ROUTINES[signature];
    const name = signature.slice(0, signature.indexOf('('));
    const args = signature.slice(signature.indexOf('(') + 1, -1);
    out.push(`  EXECUTE format('ALTER FUNCTION %I.${name}(${args}) SET search_path = pg_catalog, %I, pg_temp', s, s);`);
    out.push(`  EXECUTE format('REVOKE ALL ON FUNCTION %I.${name}(${args}) FROM PUBLIC, %I, %I, %I', s, ${Object.values(RUNTIME_ROLES).map(lit).join(', ')});`); // also a right an earlier layout gave
    for (const service of services) out.push(`  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.${name}(${args}) TO %I', s, ${lit(RUNTIME_ROLES[service])});`);
  }
  return out;
}

// A restore brings the managed Slack routines back with the right every new one has: PUBLIC may execute them. Migrations 0022 and 0024 took
// it away, but do not run again. Where they still hold there is nothing to do, and the admin login, which does not own them then, could not.
// A right that cannot be taken away is only a warning to PostgreSQL, so that is checked. Kept out of runtimeLayoutSql(), which migrations hold.
const CLOSE_MANAGED_SLACK = `DO $managed$
DECLARE
  roles constant text[] := ARRAY[${Object.values(RUNTIME_ROLES).map(lit).join(', ')}];
  f regprocedure;
BEGIN
  FOR f IN SELECT p.oid FROM pg_proc p WHERE p.pronamespace = current_schema()::regnamespace AND p.proname LIKE 'slack\\_managed\\_%'
    AND EXISTS (SELECT 1 FROM unnest(roles) r WHERE has_function_privilege(r, p.oid, 'EXECUTE')) LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, %I, %I, %I', f, roles[1], roles[2], roles[3]);
    IF EXISTS (SELECT 1 FROM unnest(roles) r WHERE has_function_privilege(r, f, 'EXECUTE')) THEN
      RAISE EXCEPTION 'a managed Slack routine stays open to the programs' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END LOOP;
END
$managed$;
`;

/** Put the role layout back: after a restore, and safe to run again. Run by the admin login, before any program connects. */
export async function applyRuntimeLayout(db) {
  await db.exec(runtimeLayoutSql() + CLOSE_MANAGED_SLACK);
}

// One query, no schema names. The login must be the physical login (session_user = current_user), with no elevated attribute, an
// effective member (membership and inherited privileges) of its service's role and of no other role, owning nothing (relations,
// functions, types, schemas, the database) and holding no direct grant of its own on any relation, column, function, schema or the
// database: everything it can do comes through its one group role. $2, when given, is the one login name the launcher issued.
export const RUNTIME_LOGIN_CHECK = `WITH me AS (SELECT oid FROM pg_roles WHERE rolname = session_user)
SELECT
  EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname = session_user AND NOT r.rolsuper AND NOT r.rolcreaterole AND NOT r.rolcreatedb
    AND NOT r.rolbypassrls AND NOT r.rolreplication AND r.rolcanlogin)
  AND session_user = current_user
  AND ($2::text IS NULL OR session_user = $2::text)
  AND pg_has_role(session_user, $1, 'MEMBER') AND pg_has_role(session_user, $1, 'USAGE')
  AND NOT EXISTS (SELECT 1 FROM pg_roles o WHERE o.rolname NOT IN (session_user, $1) AND pg_has_role(session_user, o.oid, 'MEMBER'))
  AND NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.relowner = (SELECT oid FROM me))
  AND NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.proowner = (SELECT oid FROM me))
  AND NOT EXISTS (SELECT 1 FROM pg_type t WHERE t.typowner = (SELECT oid FROM me) AND t.typrelid = 0)
  AND NOT EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspowner = (SELECT oid FROM me))
  AND NOT EXISTS (SELECT 1 FROM pg_database d WHERE d.datdba = (SELECT oid FROM me))
  AND NOT EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) x WHERE x.grantee = (SELECT oid FROM me))
  AND NOT EXISTS (SELECT 1 FROM pg_attribute t, aclexplode(t.attacl) x WHERE x.grantee = (SELECT oid FROM me))
  AND NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x WHERE x.grantee = (SELECT oid FROM me))
  AND NOT EXISTS (SELECT 1 FROM pg_namespace n, aclexplode(n.nspacl) x WHERE x.grantee = (SELECT oid FROM me))
  AND NOT EXISTS (SELECT 1 FROM pg_database d, aclexplode(d.datacl) x WHERE x.grantee = (SELECT oid FROM me))
  AS ok`;

/**
 * A program calls this before it serves, and does not serve if it throws: its login must be exactly its service's runtime login.
 * With `login`, it must also be the one login the launcher issued for this launch (not another login for the same service).
 * @param {{ query: Function }} db  @param {'gateway'|'web'|'worker'} service  @param {string} [login]
 */
export async function requireRuntimeLogin(db, service, login) {
  const role = RUNTIME_ROLES[service];
  if (!role) throw new Error(`unknown runtime service ${String(service)}`);
  const { rows } = await db.query(RUNTIME_LOGIN_CHECK, [role, login ?? null]);
  if (rows[0]?.ok !== true) throw Object.assign(new Error(`this database login is not an isolated ${role} runtime login`), { code: 'DB_RUNTIME_LOGIN' });
}

/**
 * The routines that write the Discord own-app tables and remove an account. They take typed arguments and check them
 * here, not in the program: the database picks the generation, builds every vault name itself and ties it to its owner, bot and app. Created by the admin
 * login (their owner), in migrations 0025 to 0027. runtimeLayoutSql() pins each one's search path and grants EXECUTE to the right programs only.
 */
export function runtimeRoutinesSql() {
  return `-- Unlinks. The bot's count of unlinks goes up first: discord_app_attach holds the count's row while it checks it, so an attach is
-- either finished here already (and its app is unlinked below) or comes after, finds another count and does nothing. That holds
-- whether or not the bot has an app now, and whether or not the unlinked row has been cleaned up.
CREATE FUNCTION discord_apps_drop(p_user uuid, p_bot uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  INSERT INTO discord_unlinks AS u (bot_id, n) SELECT b.id, 1 FROM bots b WHERE b.user_id = p_user AND (p_bot IS NULL OR b.id = p_bot) ORDER BY b.id
    ON CONFLICT (bot_id) DO UPDATE SET n = u.n + 1;
  WITH retire AS (
    UPDATE discord_secrets s SET state = 'retired' FROM bot_discord_apps b
     WHERE b.user_id = p_user AND (p_bot IS NULL OR b.bot_id = p_bot) AND b.status <> 'disabled' AND s.state = 'active' AND s.user_id = p_user
       AND s.ref = 'discord/' || b.user_id || '/' || b.bot_id || '/' || b.app_id || '/' || b.version RETURNING 1)
  UPDATE bot_discord_apps SET status = 'disabled', version = nextval('discord_app_generation'), updated_at = now()
   WHERE user_id = p_user AND ((p_bot IS NULL AND status <> 'disabled') OR bot_id = p_bot);
END
$f$;

-- The database allocates the generation and binds the reservation: the name is built here from the owner, bot, app and the generation
-- taken here, the owner and bot must exist and belong together, and the generation on record now (none: no app yet) is kept with the
-- reservation, for attach to check. p_unlinks is the bot's count of unlinks (discord_unlinks, 0 without a row) that the save read before it
-- did anything else; it is kept too, and the count gets its row here, for attach to hold. No row comes back when the owner is going, the bot is not theirs, or the bot was unlinked since the save began.
CREATE FUNCTION discord_secret_reserve(p_user uuid, p_bot uuid, p_app text, p_unlinks integer) RETURNS TABLE (gen integer, ref text)
LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE g integer; r text; w integer;
BEGIN
  PERFORM 1 FROM bots b JOIN users u ON u.id = b.user_id
   WHERE b.id = p_bot AND b.user_id = p_user AND b.deleted_at IS NULL AND u.deleting_at IS NULL FOR SHARE OF u;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO discord_unlinks (bot_id, n) VALUES (p_bot, 0) ON CONFLICT (bot_id) DO NOTHING;
  PERFORM 1 FROM discord_unlinks c WHERE c.bot_id = p_bot AND c.n = p_unlinks;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT a.version INTO w FROM bot_discord_apps a WHERE a.bot_id = p_bot AND a.user_id = p_user;
  g := nextval('discord_app_generation');
  r := 'discord/' || p_user || '/' || p_bot || '/' || p_app || '/' || g;
  INSERT INTO discord_secrets (ref, user_id, state, replaces, unlinks) VALUES (r, p_user, 'pending', w, p_unlinks);
  RETURN QUERY SELECT g, r;
END
$f$;

-- The same for a program that does not pass the count (the image before migration 0026, after a failed update went back to it): the
-- count is read here, so its saves work, and an unlink after the reservation ends them.
CREATE FUNCTION discord_secret_reserve(p_user uuid, p_bot uuid, p_app text) RETURNS TABLE (gen integer, ref text) LANGUAGE sql SECURITY DEFINER AS $f$
  SELECT r.gen, r.ref FROM discord_secret_reserve(p_user, p_bot, p_app, coalesce((SELECT c.n FROM discord_unlinks c WHERE c.bot_id = p_bot), 0)) r;
$f$;

CREATE FUNCTION discord_secret_abandon(p_user uuid, p_ref text) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE discord_secrets SET state = 'abandoned' WHERE ref = p_ref AND user_id = p_user AND state = 'pending';
$f$;

CREATE FUNCTION discord_secrets_close(p_user uuid, p_pending_ms integer) RETURNS TABLE (ref text, user_id uuid) LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE discord_secrets s SET closed = true WHERE (p_user IS NULL OR s.user_id = p_user)
    AND NOT EXISTS (SELECT 1 FROM bot_discord_apps b WHERE b.status <> 'disabled' AND s.ref = 'discord/' || b.user_id || '/' || b.bot_id || '/' || b.app_id || '/' || b.version)
    AND (s.state IN ('abandoned', 'retired') OR (s.state = 'pending' AND s.created_at < now() - p_pending_ms * interval '1 millisecond')
      OR (s.state = 'active' AND s.created_at < now() - interval '1 day'))
    RETURNING s.ref, s.user_id;
$f$;

CREATE FUNCTION discord_secrets_close_user(p_user uuid) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE discord_secrets SET closed = true WHERE user_id = p_user;
$f$;

-- Deletes only names that are already closed (and, given an owner, only that owner's), and disabled apps.
CREATE FUNCTION discord_secrets_finish(p_user uuid, p_refs text[]) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  WITH gone AS (DELETE FROM discord_secrets WHERE ref = ANY (p_refs) AND closed AND (p_user IS NULL OR user_id = p_user) RETURNING 1)
  DELETE FROM bot_discord_apps WHERE status = 'disabled' AND (p_user IS NULL OR user_id = p_user);
$f$;

-- The name of the new token is derived here from the owner, bot, app and generation (it must be the pending, open name that
-- discord_secret_reserve made for this owner). The generation it may replace is the one kept with that reservation, and the name it
-- replaces is derived from the row being replaced: the caller passes neither. The count of unlinks is held from its check to the
-- end, so no unlink comes in between (see discord_apps_drop).
CREATE FUNCTION discord_app_attach(p_bot uuid, p_user uuid, p_app_id text, p_bot_user_id text, p_name text, p_public boolean,
  p_gen integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE
  n integer;
  seen integer;
  began integer;
  new_ref text := 'discord/' || p_user || '/' || p_bot || '/' || p_app_id || '/' || p_gen;
BEGIN
  SELECT s.replaces, s.unlinks INTO seen, began FROM discord_secrets s WHERE s.ref = new_ref AND s.user_id = p_user AND s.state = 'pending' AND NOT s.closed FOR UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;
  PERFORM 1 FROM discord_unlinks c WHERE c.bot_id = p_bot AND c.n = began FOR SHARE;
  IF NOT FOUND THEN RETURN 0; END IF;
  IF seen IS NOT NULL THEN
    WITH prev AS (SELECT 'discord/' || user_id || '/' || bot_id || '/' || app_id || '/' || version AS ref FROM bot_discord_apps
          WHERE bot_id = p_bot AND user_id = p_user AND version = seen),
      done AS (UPDATE bot_discord_apps SET app_id = p_app_id, bot_user_id = p_bot_user_id, app_name = p_name, is_public = p_public, status = 'ok', told = false, sync_note = NULL,
          sync_profile = CASE WHEN app_id = p_app_id AND status <> 'disabled' THEN sync_profile ELSE false END,
          synced_name = CASE WHEN app_id = p_app_id THEN synced_name END, synced_avatar = CASE WHEN app_id = p_app_id THEN synced_avatar END,
          version = p_gen, updated_at = now() WHERE bot_id = p_bot AND user_id = p_user AND version = seen AND p_gen > seen
          AND EXISTS (SELECT 1 FROM users WHERE id = p_user AND deleting_at IS NULL) RETURNING 1),
      claim AS (UPDATE discord_secrets SET state = 'active' WHERE ref = new_ref AND user_id = p_user AND EXISTS (SELECT 1 FROM done)),
      old AS (UPDATE discord_secrets SET state = 'retired' WHERE user_id = p_user AND ref = (SELECT ref FROM prev) AND ref <> new_ref AND EXISTS (SELECT 1 FROM done) RETURNING 1)
    SELECT count(*)::int INTO n FROM done;
  ELSE
    WITH done AS (INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, is_public, version)
          SELECT b.id, b.user_id, p_app_id, p_bot_user_id, p_name, p_public, p_gen FROM bots b JOIN users u ON u.id = b.user_id
          WHERE b.id = p_bot AND b.user_id = p_user AND b.deleted_at IS NULL AND u.deleting_at IS NULL
          ON CONFLICT (bot_id) DO NOTHING RETURNING 1),
      claim AS (UPDATE discord_secrets SET state = 'active' WHERE ref = new_ref AND user_id = p_user AND EXISTS (SELECT 1 FROM done))
    SELECT count(*)::int INTO n FROM done;
  END IF;
  RETURN n;
END
$f$;

CREATE FUNCTION discord_app_sync_profile(p_user uuid, p_bot uuid, p_on boolean) RETURNS integer LANGUAGE sql SECURITY DEFINER AS $f$
  WITH changed AS (
    UPDATE bot_discord_apps SET sync_profile = p_on, sync_note = NULL, updated_at = now()
     WHERE bot_id = p_bot AND user_id = p_user AND status <> 'disabled' RETURNING 1)
  SELECT count(*)::int FROM changed;
$f$;

-- What the gateway reports about an app it runs, each only for the generation it was running (an unlink or a new token moves it on).
CREATE FUNCTION discord_app_mark_broken(p_bot uuid, p_gen integer) RETURNS SETOF uuid LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE bot_discord_apps SET status = 'broken', updated_at = now() WHERE bot_id = p_bot AND version = p_gen AND status = 'ok' RETURNING user_id;
$f$;

CREATE FUNCTION discord_app_mark_told(p_bot uuid, p_gen integer) RETURNS SETOF uuid LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE bot_discord_apps SET told = true WHERE bot_id = p_bot AND version = p_gen AND NOT told RETURNING user_id;
$f$;

CREATE FUNCTION discord_app_synced_avatar(p_bot uuid, p_gen integer, p_value text) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE bot_discord_apps SET synced_avatar = p_value WHERE bot_id = p_bot AND version = p_gen;
$f$;

CREATE FUNCTION discord_app_synced_name(p_bot uuid, p_gen integer, p_value text) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE bot_discord_apps SET synced_name = p_value WHERE bot_id = p_bot AND version = p_gen;
$f$;

CREATE FUNCTION discord_app_sync_note(p_bot uuid, p_gen integer, p_note text) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  UPDATE bot_discord_apps SET sync_note = p_note WHERE bot_id = p_bot AND version = p_gen;
$f$;

${accountDeletionSql()}`;
}

/** Migration 0027's routines: the only way an account ends. Every step needs the live claim on the deletion its owner confirmed. */
export function accountDeletionSql() {
  return `-- What the chores table keeps of a deletion's claim. The claim itself is a secret of the worker that took the deletion: every worker can read
-- chores, and one that lost a deletion must not be able to go on under the claim of the next holder. What the table shows is no claim.
CREATE FUNCTION account_deletion_mark(p_claim uuid) RETURNS uuid LANGUAGE sql SECURITY DEFINER AS $f$
  SELECT encode(substr(sha256(uuid_send(p_claim)), 1, 16), 'hex')::uuid;
$f$;

-- Takes the next deletion that is due, for one worker, under a claim made here and given only in this answer: the oldest of a confirmed
-- account with nothing else running or waiting before it. One whose worker stopped renewing goes back in the queue first. The lease is at
-- most 15 minutes.
CREATE FUNCTION account_deletion_take(p_lease_ms integer) RETURNS SETOF chores LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE claim uuid := gen_random_uuid(); job chores%ROWTYPE;
BEGIN
  UPDATE chores SET status = 'queued', claim_id = NULL, lease_until = NULL WHERE id IN (SELECT c.id FROM chores c
    WHERE c.kind = 'delete_user' AND c.status = 'running' AND (c.lease_until IS NULL OR c.lease_until < clock_timestamp()) FOR UPDATE SKIP LOCKED);
  UPDATE chores SET status = 'running', claim_id = account_deletion_mark(claim), attempts = attempts + 1, cleanup_listed_at = NULL,
      lease_until = clock_timestamp() + least(greatest(p_lease_ms, 1), 900000) * interval '1 millisecond'
    WHERE id = (SELECT c.id FROM chores c JOIN users u ON u.id = c.user_id
      WHERE c.kind = 'delete_user' AND c.status = 'queued' AND u.deleting_at IS NOT NULL AND (c.not_before IS NULL OR c.not_before <= clock_timestamp())
        AND NOT EXISTS (SELECT 1 FROM chores o WHERE o.user_id = c.user_id AND (o.status = 'running' OR (o.status = 'queued' AND (o.created_at, o.id) < (c.created_at, c.id))))
      ORDER BY c.created_at, c.id LIMIT 1 FOR UPDATE OF c SKIP LOCKED)
    RETURNING * INTO job;
  IF NOT FOUND THEN RETURN; END IF;
  job.claim_id := claim;
  RETURN NEXT job;
END
$f$;

-- Keeps a deletion that is still held. False: it is not, and an ended lease cannot be brought back.
CREATE FUNCTION account_deletion_renew(p_user uuid, p_chore uuid, p_claim uuid, p_lease_ms integer) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  PERFORM 1 FROM chores WHERE id = p_chore FOR UPDATE; -- first, so that the time below is read after any wait for it
  UPDATE chores SET lease_until = clock_timestamp() + least(greatest(p_lease_ms, 1), 900000) * interval '1 millisecond'
    WHERE id = p_chore AND user_id = p_user AND kind = 'delete_user' AND status = 'running' AND claim_id = account_deletion_mark(p_claim) AND lease_until > clock_timestamp();
  RETURN FOUND;
END
$f$;

-- Gives a deletion back, for another try after a while ('queued', at most a day) or for good ('failed'). False: it was not held.
CREATE FUNCTION account_deletion_release(p_user uuid, p_chore uuid, p_claim uuid, p_status text, p_delay_ms integer) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('queued', 'failed') THEN RAISE EXCEPTION 'a deletion is given back as queued or failed'; END IF;
  PERFORM 1 FROM chores WHERE id = p_chore FOR UPDATE; -- first, so that the time below is read after any wait for it
  UPDATE chores SET status = p_status, claim_id = NULL, lease_until = NULL,
      not_before = clock_timestamp() + least(greatest(coalesce(p_delay_ms, 0), 0), 86400000) * interval '1 millisecond'
    WHERE id = p_chore AND user_id = p_user AND kind = 'delete_user' AND status = 'running' AND claim_id = account_deletion_mark(p_claim) AND lease_until > clock_timestamp();
  RETURN FOUND;
END
$f$;

-- True only for the worker that holds the deletion now: this chore, of kind delete_user, for this account, running under this claim, its
-- lease not over, and the account marked for deletion (only confirm_account_deletion marks it, together with the chore). Both rows stay
-- locked to the end of the caller's transaction, and the lease is read after the locks were waited for. That is the moment that counts: a
-- step that began in time may end after the lease, and nobody else can take the deletion until it has, because the chore stays locked.
CREATE FUNCTION account_deletion_live(p_user uuid, p_chore uuid, p_claim uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE job chores%ROWTYPE; going timestamptz;
BEGIN
  SELECT * INTO job FROM chores WHERE id = p_chore FOR UPDATE;
  SELECT deleting_at INTO going FROM users WHERE id = p_user FOR NO KEY UPDATE;
  RETURN coalesce(job.user_id = p_user AND job.kind = 'delete_user' AND job.status = 'running' AND job.claim_id = account_deletion_mark(p_claim)
    AND job.lease_until > clock_timestamp() AND going IS NOT NULL, false);
END
$f$;

-- Every own Discord app of the account is unlinked. False: the claim is not live, and nothing changed.
CREATE FUNCTION account_deletion_unlink(p_user uuid, p_chore uuid, p_claim uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  IF NOT account_deletion_live(p_user, p_chore, p_claim) THEN RETURN false; END IF;
  PERFORM discord_apps_drop(p_user, NULL);
  RETURN true;
END
$f$;

-- Puts the vault names that only a connection has on record, closed. Done when the account is marked for deletion (a trigger on users), so
-- that a connection changed or removed after that takes no name with it, and once more when the names are listed.
CREATE FUNCTION account_deletion_names(p_user uuid) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  INSERT INTO connection_secrets (ref, user_id, closed)
    SELECT c.secret_ref, p_user, true FROM connections c WHERE c.user_id = p_user AND c.secret_ref IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM connections other WHERE other.user_id <> p_user AND other.secret_ref = c.secret_ref)
    UNION SELECT 'anthropic/' || p_user, p_user, true FROM connections c WHERE c.user_id = p_user AND c.provider = 'anthropic'
    ON CONFLICT (ref) DO NOTHING;
$f$;

-- Writes down every vault name of the account and closes it, so none is written after it was deleted. They are the list of what must be
-- deleted from the vault. False: as above.
CREATE FUNCTION account_deletion_close(p_user uuid, p_chore uuid, p_claim uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  IF NOT account_deletion_live(p_user, p_chore, p_claim) THEN RETURN false; END IF;
  PERFORM account_deletion_names(p_user);
  UPDATE connection_secrets SET closed = true WHERE user_id = p_user;
  UPDATE discord_secrets SET closed = true WHERE user_id = p_user;
  UPDATE chores SET cleanup_listed_at = clock_timestamp() WHERE id = p_chore;
  RETURN true;
END
$f$;

-- The worker says these names are gone from the vault, after the vault said so. Only this takes a name off the list; one that is not
-- reported stays for the next try. False: as above.
CREATE FUNCTION account_deletion_cleared(p_user uuid, p_chore uuid, p_claim uuid, p_refs text[]) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  IF NOT account_deletion_live(p_user, p_chore, p_claim) THEN RETURN false; END IF;
  DELETE FROM connection_secrets WHERE user_id = p_user AND closed AND ref = ANY (p_refs);
  DELETE FROM discord_secrets WHERE user_id = p_user AND closed AND ref = ANY (p_refs);
  RETURN true;
END
$f$;

-- Removes the account, and only that one. Anything else than 'gone' removed nothing and says what is in the way: 'not_live' (the claim),
-- 'resources' (a machine, disk, launch or change on record), 'secrets' (the vault names were not listed under this claim, one is still on the list, or a Discord app is linked),
-- 'copy' (a run of the web program may still have its Discord tokens in the gateway's copy).
CREATE FUNCTION account_deletion_finish(p_user uuid, p_chore uuid, p_claim uuid) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  IF NOT account_deletion_live(p_user, p_chore, p_claim) THEN RETURN 'not_live'; END IF;
  IF EXISTS (SELECT 1 FROM users u WHERE u.id = p_user AND (u.sandbox_id IS NOT NULL OR u.profile_disk_id IS NOT NULL OR u.home_disk_id IS NOT NULL))
    OR EXISTS (SELECT 1 FROM bots b WHERE b.user_id = p_user AND b.disk_id IS NOT NULL)
    OR EXISTS (SELECT 1 FROM run_launches r WHERE r.user_id = p_user)
    OR EXISTS (SELECT 1 FROM user_locks l WHERE l.user_id = p_user AND (l.busy_id IS NOT NULL OR l.change_until > clock_timestamp()
      OR EXISTS (SELECT 1 FROM jsonb_each(l.runs) r WHERE (r.value)::numeric > extract(epoch FROM clock_timestamp()) * 1000)))
  THEN RETURN 'resources'; END IF;
  IF EXISTS (SELECT 1 FROM chores c WHERE c.id = p_chore AND c.cleanup_listed_at IS NULL)
    OR EXISTS (SELECT 1 FROM connection_secrets s WHERE s.user_id = p_user)
    OR EXISTS (SELECT 1 FROM discord_secrets s WHERE s.user_id = p_user)
    OR EXISTS (SELECT 1 FROM bot_discord_apps a WHERE a.user_id = p_user AND a.status <> 'disabled')
  THEN RETURN 'secrets'; END IF;
  IF EXISTS (SELECT 1 FROM gateway_copy_ack g WHERE p_user = ANY (g.holds)) THEN RETURN 'copy'; END IF;
  DELETE FROM connect_links l USING identities i
    WHERE i.user_id = p_user AND (l.surface, l.workspace_id, l.external_user_id) = (i.surface, i.workspace_id, i.external_user_id);
  DELETE FROM users WHERE id = p_user;
  RETURN 'gone';
END
$f$;

-- One bot's own app: the owner unlinks it, or the worker deletes the bot. Without a bot it does nothing: an account's apps go through account_deletion_unlink.
CREATE FUNCTION discord_bot_unlink(p_user uuid, p_bot uuid) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  SELECT discord_apps_drop(p_user, p_bot) WHERE p_bot IS NOT NULL;
$f$;
`;
}

/** Migration 0065's account_deletion_finish: as before, and the disk of the shared folders counts too. `before`: the one it replaces. */
export function sharedDeletionSql({ before = false } = {}) {
  const sql = accountDeletionSql();
  const at = sql.indexOf('CREATE FUNCTION account_deletion_finish(');
  const old = sql.slice(at, sql.indexOf('$f$;\n', at) + 5).replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION');
  const routine = before ? old : old.replace('u.home_disk_id IS NOT NULL)', 'u.home_disk_id IS NOT NULL OR u.shared_disk_id IS NOT NULL)');
  return `${routine}${routineGrantsSql(['account_deletion_finish(uuid, uuid, uuid)'])}`;
}

/**
 * Migration 0027's guards, for the rows a program has table or column rights near but may not touch. They let through the tables' owner,
 * which is who the routines above run as (and the admin login), and nobody else.
 */
export function accountDeletionGuardSql() {
  return `-- A deletion in the chores table: a program can only ask for one, for an account that is marked. Taking, keeping and ending it is for the
-- account_deletion_ routines.
CREATE FUNCTION chores_guard() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  IF pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID), 'USAGE') THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' AND NEW.status = 'queued' AND NEW.claim_id IS NULL AND NEW.lease_until IS NULL AND NEW.cleanup_listed_at IS NULL
    AND EXISTS (SELECT 1 FROM users u WHERE u.id = NEW.user_id AND u.deleting_at IS NOT NULL) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'an account deletion is changed only by its own routines' USING ERRCODE = 'insufficient_privilege';
END
$f$;
CREATE TRIGGER chores_guard_insert BEFORE INSERT ON chores FOR EACH ROW WHEN (NEW.kind = 'delete_user') EXECUTE FUNCTION chores_guard();
CREATE TRIGGER chores_guard_update BEFORE UPDATE ON chores FOR EACH ROW WHEN (OLD.kind = 'delete_user' OR NEW.kind = 'delete_user') EXECUTE FUNCTION chores_guard();

-- The vault names of an account that is going: a program can still close one, and any other change is left out without an error (a tool
-- being saved at that moment tidies up its own names, and must not fail for it). They leave the list through account_deletion_cleared.
CREATE FUNCTION connection_secrets_guard() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  IF NOT pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    AND EXISTS (SELECT 1 FROM users u WHERE u.id = OLD.user_id AND u.deleting_at IS NOT NULL) THEN
    IF TG_OP = 'DELETE' THEN RETURN NULL; END IF;
    IF NOT NEW.closed OR NEW.ref <> OLD.ref OR NEW.user_id <> OLD.user_id THEN RETURN NULL; END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$f$;
CREATE TRIGGER connection_secrets_guard BEFORE UPDATE OR DELETE ON connection_secrets FOR EACH ROW EXECUTE FUNCTION connection_secrets_guard();

-- The moment an account is marked for deletion, whoever marks it: from here on the guard above keeps its names.
CREATE FUNCTION users_deletion_names() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  PERFORM account_deletion_names(NEW.id);
  RETURN NULL;
END
$f$;
CREATE TRIGGER users_deletion_names AFTER UPDATE OF deleting_at ON users FOR EACH ROW WHEN (OLD.deleting_at IS NULL AND NEW.deleting_at IS NOT NULL)
  EXECUTE FUNCTION users_deletion_names();

DO $pin$
BEGIN
  EXECUTE format('ALTER FUNCTION users_deletion_names() SET search_path = pg_catalog, %I, pg_temp', current_schema());
  EXECUTE format('ALTER FUNCTION chores_guard() SET search_path = pg_catalog, %I, pg_temp', current_schema());
  EXECUTE format('ALTER FUNCTION connection_secrets_guard() SET search_path = pg_catalog, %I, pg_temp', current_schema());
END
$pin$;
`;
}
