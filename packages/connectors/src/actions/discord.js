// What a bot can do in Discord with its own app, one line for each call that changes something: what its card says, and the permissions Discord wants for it.
// Which fields a call takes stands in discord-fields.js, made by bin/build-actions.js from Discord's own description of its API. A test keeps the three lists here
// and that file in step: every call a bot could make is read, changed or left out for a reason, and a new one of Discord's is none of these until somebody says which.
//
// back: it can be put right afterwards. gone: it can't, so the card says that, and "Don't ask again" never covers it. What is only sent counts as back: it can be deleted.
// In a sentence {x} is that field, by name where archie can look it up, and [ …{x}] is only there when that field is.

/** Each permission: its bit and what Discord calls it in its settings. */
export const PERMISSIONS = Object.freeze({
  CREATE_INSTANT_INVITE: [0, 'Create Invite'], KICK_MEMBERS: [1, 'Kick Members'], BAN_MEMBERS: [2, 'Ban Members'], ADMINISTRATOR: [3, 'Administrator'],
  MANAGE_CHANNELS: [4, 'Manage Channels'], MANAGE_GUILD: [5, 'Manage Server'], ADD_REACTIONS: [6, 'Add Reactions'], VIEW_AUDIT_LOG: [7, 'View Audit Log'],
  PRIORITY_SPEAKER: [8, 'Priority Speaker'], STREAM: [9, 'Video'], VIEW_CHANNEL: [10, 'View Channels'], SEND_MESSAGES: [11, 'Send Messages'],
  SEND_TTS_MESSAGES: [12, 'Send Text-to-Speech Messages'], MANAGE_MESSAGES: [13, 'Manage Messages'], EMBED_LINKS: [14, 'Embed Links'], ATTACH_FILES: [15, 'Attach Files'],
  READ_MESSAGE_HISTORY: [16, 'Read Message History'], MENTION_EVERYONE: [17, 'Mention @everyone, @here and All Roles'], USE_EXTERNAL_EMOJIS: [18, 'Use External Emoji'],
  VIEW_GUILD_INSIGHTS: [19, 'View Server Insights'], CONNECT: [20, 'Connect'], SPEAK: [21, 'Speak'], MUTE_MEMBERS: [22, 'Mute Members'], DEAFEN_MEMBERS: [23, 'Deafen Members'],
  MOVE_MEMBERS: [24, 'Move Members'], USE_VAD: [25, 'Use Voice Activity'], CHANGE_NICKNAME: [26, 'Change Nickname'], MANAGE_NICKNAMES: [27, 'Manage Nicknames'],
  MANAGE_ROLES: [28, 'Manage Roles'], MANAGE_WEBHOOKS: [29, 'Manage Webhooks'], MANAGE_GUILD_EXPRESSIONS: [30, 'Manage Expressions'],
  USE_APPLICATION_COMMANDS: [31, 'Use Application Commands'], REQUEST_TO_SPEAK: [32, 'Request to Speak'], MANAGE_EVENTS: [33, 'Manage Events'],
  MANAGE_THREADS: [34, 'Manage Threads'], CREATE_PUBLIC_THREADS: [35, 'Create Public Threads'], CREATE_PRIVATE_THREADS: [36, 'Create Private Threads'],
  USE_EXTERNAL_STICKERS: [37, 'Use External Stickers'], SEND_MESSAGES_IN_THREADS: [38, 'Send Messages in Threads'], USE_EMBEDDED_ACTIVITIES: [39, 'Use Activities'],
  MODERATE_MEMBERS: [40, 'Time Out Members'], VIEW_CREATOR_MONETIZATION_ANALYTICS: [41, 'View Server Subscription Insights'], USE_SOUNDBOARD: [42, 'Use Soundboard'],
  CREATE_GUILD_EXPRESSIONS: [43, 'Create Expressions'], CREATE_EVENTS: [44, 'Create Events'], USE_EXTERNAL_SOUNDS: [45, 'Use External Sounds'],
  SEND_VOICE_MESSAGES: [46, 'Send Voice Messages'], SET_VOICE_CHANNEL_STATUS: [48, 'Set Voice Channel Status'], SEND_POLLS: [49, 'Create Polls'],
  USE_EXTERNAL_APPS: [50, 'Use External Apps'], PIN_MESSAGES: [51, 'Pin Messages'], BYPASS_SLOWMODE: [52, 'Bypass Slowmode'],
});

const back = (says, ...needs) => Object.freeze({ says, needs, forGood: false });
const gone = (says, ...needs) => Object.freeze({ says, needs, forGood: true });
/** Only with one of these fields is it gone; without them it can be put right. */
const goneWith = (fields, says, ...needs) => Object.freeze({ says, needs, forGood: (args) => fields.some((k) => Object.hasOwn(args, k)) });
/** Permissions that hang on which fields are given. */
const by = (fields, ...always) => (args) => [...always, ...Object.entries(fields).filter(([k]) => Object.hasOwn(args, k)).map(([, p]) => p)];
const SEEN = ['VIEW_CHANNEL', 'READ_MESSAGE_HISTORY'];
const RULES = ['MANAGE_GUILD'];
const member = by({ nick: 'MANAGE_NICKNAMES', roles: 'MANAGE_ROLES', mute: 'MUTE_MEMBERS', deaf: 'DEAFEN_MEMBERS', channel_id: 'MOVE_MEMBERS', communication_disabled_until: 'MODERATE_MEMBERS', flags: 'MODERATE_MEMBERS' });
const channel = (args) => (['archived', 'locked', 'invitable', 'auto_archive_duration'].some((k) => Object.hasOwn(args, k)) ? ['MANAGE_THREADS']
  : by({ permission_overwrites: 'MANAGE_ROLES' }, 'MANAGE_CHANNELS')(args));

export const CHANGES = Object.freeze({
  // Messages
  create_message: back('Send a message in {channel_id}', 'VIEW_CHANNEL', 'SEND_MESSAGES'),
  update_message: gone('Change the message {message_id} in {channel_id}. Its old words are not kept', 'VIEW_CHANNEL'),
  delete_message: gone('Delete the message {message_id} in {channel_id}', 'VIEW_CHANNEL', 'MANAGE_MESSAGES'),
  bulk_delete_messages: gone('Delete several messages at once in {channel_id}', 'VIEW_CHANNEL', 'MANAGE_MESSAGES'),
  crosspost_message: gone('Publish the message {message_id} from {channel_id} to every server that follows it', 'SEND_MESSAGES', 'MANAGE_MESSAGES'),
  create_pin: back('Pin the message {message_id} in {channel_id}', 'PIN_MESSAGES'),
  delete_pin: back('Unpin the message {message_id} in {channel_id}', 'PIN_MESSAGES'),
  add_my_message_reaction: back('React with {emoji_name} to the message {message_id} in {channel_id}', ...SEEN, 'ADD_REACTIONS'),
  delete_my_message_reaction: back('Take back its own reaction {emoji_name} from the message {message_id} in {channel_id}', ...SEEN),
  delete_user_message_reaction: gone('Remove the reaction {emoji_name} of {user_id} from the message {message_id} in {channel_id}', 'MANAGE_MESSAGES'),
  delete_all_message_reactions: gone('Remove every reaction from the message {message_id} in {channel_id}', 'MANAGE_MESSAGES'),
  delete_all_message_reactions_by_emoji: gone('Remove every reaction {emoji_name} from the message {message_id} in {channel_id}', 'MANAGE_MESSAGES'),
  poll_expire: gone('End the poll {message_id} in {channel_id} now', 'VIEW_CHANNEL'),
  trigger_typing_indicator: back('Show that it is typing in {channel_id}', 'VIEW_CHANNEL', 'SEND_MESSAGES'),
  create_dm: back('Open a direct message with {recipient_id}'),
  // Threads
  create_thread: back('Start a thread or post named {name} in {channel_id}', 'VIEW_CHANNEL', 'CREATE_PUBLIC_THREADS'),
  create_thread_from_message: back('Start a thread named {name} from the message {message_id} in {channel_id}', 'VIEW_CHANNEL', 'CREATE_PUBLIC_THREADS'),
  join_thread: back('Join the thread {channel_id}', 'VIEW_CHANNEL'),
  leave_thread: back('Leave the thread {channel_id}'),
  add_thread_member: back('Add {user_id} to the thread {channel_id}', 'VIEW_CHANNEL', 'SEND_MESSAGES_IN_THREADS'),
  delete_thread_member: back('Remove {user_id} from the thread {channel_id}', 'MANAGE_THREADS'),
  // Channels
  create_guild_channel: back('Make a channel named {name} in the server {guild_id}', 'MANAGE_CHANNELS'),
  update_channel: goneWith(['permission_overwrites', 'available_tags', 'type'], 'Change the settings of {channel_id}[ and replace who may do what there, the old permissions are not kept ({permission_overwrites})][ and replace its tags, posts lose those that go ({available_tags})]', channel),
  bulk_update_guild_channels: back('Move channels around in the server {guild_id}', 'MANAGE_CHANNELS'),
  delete_channel: gone('Delete the channel {channel_id} with everything in it', 'MANAGE_CHANNELS'),
  set_channel_permission_overwrite: back('Change what the role or person {overwrite_id} may do in {channel_id}', 'MANAGE_ROLES'),
  delete_channel_permission_overwrite: gone('Delete the special permissions of the role or person {overwrite_id} in {channel_id}', 'MANAGE_ROLES'),
  follow_channel: back('Send what is published in {channel_id} to the channel {webhook_channel_id} too', 'MANAGE_WEBHOOKS'),
  update_voice_channel_status: back('Set the status of the voice channel {channel_id}', 'SET_VOICE_CHANNEL_STATUS', 'MANAGE_CHANNELS'),
  // Invites
  create_channel_invite: back('Make an invite to {channel_id}. Whoever has it can join', 'CREATE_INSTANT_INVITE'),
  invite_revoke: gone('Delete the invite {code}', 'MANAGE_GUILD'),
  add_invite_target_user: back('Let {user_id} use the invite {code}', 'MANAGE_GUILD'),
  remove_invite_target_user: back('No longer let {user_id} use the invite {code}', 'MANAGE_GUILD'),
  bulk_add_invite_target_users: back('Let several people use the invite {code}', 'MANAGE_GUILD'),
  bulk_remove_invite_target_users: back('No longer let several people use the invite {code}', 'MANAGE_GUILD'),
  // Members
  add_guild_member_role: back('Give the role {role_id} to {user_id} in the server {guild_id}', 'MANAGE_ROLES'),
  delete_guild_member_role: back('Take the role {role_id} from {user_id} in the server {guild_id}', 'MANAGE_ROLES'),
  update_guild_member: back('Change {user_id} in the server {guild_id}[, their nickname to {nick}][, their roles to only the ones below ({roles})][, moved to the voice channel {channel_id}][, timed out until {communication_disabled_until}]', member),
  update_my_guild_member: back('Change how it looks itself in the server {guild_id}', 'CHANGE_NICKNAME'),
  delete_guild_member: gone('Kick {user_id} out of the server {guild_id}', 'KICK_MEMBERS'),
  ban_user_from_guild: gone('Ban {user_id} from the server {guild_id}[ and delete their messages of the last {delete_message_seconds} seconds][ and delete their messages of the last {delete_message_days} days]', 'BAN_MEMBERS'),
  bulk_ban_users_from_guild: gone('Ban several people from the server {guild_id}[ and delete their messages of the last {delete_message_seconds} seconds]', 'BAN_MEMBERS', 'MANAGE_GUILD'),
  unban_user_from_guild: back('Lift the ban of {user_id} in the server {guild_id}', 'BAN_MEMBERS'),
  prune_guild: gone('Kick everybody who has been away for long out of the server {guild_id}[ ({days} days)]', 'MANAGE_GUILD', 'KICK_MEMBERS'),
  action_guild_join_request: gone('Answer the request {request_id} to join the server {guild_id}: {action}', 'KICK_MEMBERS'),
  update_voice_state: back('Change {user_id} on the stage in the server {guild_id}', 'MUTE_MEMBERS'),
  // Roles
  create_guild_role: back('Make a role[ named {name}] in the server {guild_id}', 'MANAGE_ROLES'),
  update_guild_role: back('Change the role {role_id} in the server {guild_id}', 'MANAGE_ROLES'),
  bulk_update_guild_roles: back('Change the order of the roles in the server {guild_id}', 'MANAGE_ROLES'),
  delete_guild_role: gone('Delete the role {role_id} in the server {guild_id}. Everybody who has it loses it', 'MANAGE_ROLES'),
  // The server
  update_guild: back('Change the settings of the server {guild_id}', 'MANAGE_GUILD'),
  update_guild_incident_actions: back('Pause or allow invites and direct messages in the server {guild_id}', 'MANAGE_GUILD'),
  update_guild_welcome_screen: back('Change the welcome screen of the server {guild_id}', 'MANAGE_GUILD'),
  update_guild_widget_settings: back('Change the widget of the server {guild_id}, which anybody on the web can see', 'MANAGE_GUILD'),
  put_guilds_onboarding: gone('Replace what new members of the server {guild_id} are asked and shown. What was there is not kept', 'MANAGE_GUILD', 'MANAGE_ROLES'),
  delete_guild_integration: gone('Remove the integration {integration_id} from the server {guild_id}, with its webhooks and its bot', 'MANAGE_GUILD'),
  leave_guild: gone('Leave the server {guild_id}. Only a person can add it again'),
  create_auto_moderation_rule: back('Add the AutoMod rule {name} in the server {guild_id}', ...RULES),
  update_auto_moderation_rule: back('Change the AutoMod rule {rule_id} in the server {guild_id}', ...RULES),
  delete_auto_moderation_rule: gone('Delete the AutoMod rule {rule_id} in the server {guild_id}', ...RULES),
  create_guild_template: back('Make a template named {name} from the server {guild_id}', ...RULES),
  update_guild_template: back('Change the name or description of the template {code} of the server {guild_id}', ...RULES),
  sync_guild_template: gone('Overwrite the template {code} with how the server {guild_id} is now', ...RULES),
  delete_guild_template: gone('Delete the template {code} of the server {guild_id}', ...RULES),
  // Emoji, stickers, sounds
  update_guild_emoji: back('Change the emoji {emoji_id} in the server {guild_id}', 'MANAGE_GUILD_EXPRESSIONS'),
  delete_guild_emoji: gone('Delete the emoji {emoji_id} in the server {guild_id}', 'MANAGE_GUILD_EXPRESSIONS'),
  update_guild_sticker: back('Change the sticker {sticker_id} in the server {guild_id}', 'MANAGE_GUILD_EXPRESSIONS'),
  delete_guild_sticker: gone('Delete the sticker {sticker_id} in the server {guild_id}', 'MANAGE_GUILD_EXPRESSIONS'),
  update_guild_soundboard_sound: back('Change the sound {sound_id} in the server {guild_id}', 'MANAGE_GUILD_EXPRESSIONS'),
  delete_guild_soundboard_sound: gone('Delete the sound {sound_id} in the server {guild_id}', 'MANAGE_GUILD_EXPRESSIONS'),
  // Events and stages
  create_guild_scheduled_event: back('Add the event {name} in the server {guild_id}', 'CREATE_EVENTS'),
  update_guild_scheduled_event: goneWith(['status'], 'Change the event {guild_scheduled_event_id} in the server {guild_id}[: {status}]', 'MANAGE_EVENTS'),
  delete_guild_scheduled_event: gone('Delete the event {guild_scheduled_event_id} in the server {guild_id}', 'MANAGE_EVENTS'),
  create_guild_scheduled_event_exception: goneWith(['is_canceled'], 'Change one date ({original_scheduled_start_time}) of the event {guild_scheduled_event_id} in the server {guild_id}[, cancelled: {is_canceled}]', 'MANAGE_EVENTS'),
  update_guild_scheduled_event_exception: goneWith(['is_canceled'], 'Change one changed date ({exception_id}) of the event {guild_scheduled_event_id} in the server {guild_id}[, cancelled: {is_canceled}]', 'MANAGE_EVENTS'),
  delete_guild_scheduled_event_exception: gone('Delete one changed date ({exception_id}) of the event {guild_scheduled_event_id} in the server {guild_id}', 'MANAGE_EVENTS'),
  create_stage_instance: back('Start a stage about {topic} in {channel_id}', 'MANAGE_CHANNELS', 'MUTE_MEMBERS', 'MOVE_MEMBERS'),
  update_stage_instance: back('Change the stage in {channel_id}', 'MANAGE_CHANNELS', 'MUTE_MEMBERS', 'MOVE_MEMBERS'),
  delete_stage_instance: gone('End the stage in {channel_id}', 'MANAGE_CHANNELS', 'MUTE_MEMBERS', 'MOVE_MEMBERS'),
  // Webhooks
  create_webhook: back('Make a webhook named {name} in {channel_id}. Its secret address is only shown in Discord', 'MANAGE_WEBHOOKS'),
  update_webhook: back('Change the webhook {webhook_id}', 'MANAGE_WEBHOOKS'),
  delete_webhook: gone('Delete the webhook {webhook_id}. What posts with it stops working', 'MANAGE_WEBHOOKS'),
});

/** Numbers that say nothing to whoever has to allow them. */
export const VALUES = Object.freeze({ update_guild_scheduled_event: { status: { 1: 'set it to planned', 2: 'start it now', 3: 'end it', 4: 'cancel it' } } });

/** What only reads and wants more than seeing the channel. */
export const READ_NEEDS = Object.freeze({
  list_messages: SEEN, get_message: SEEN, list_pins: SEEN, list_message_reactions_by_emoji: SEEN, get_answer_voters: SEEN, guild_search: SEEN, thread_search: SEEN,
  list_public_archived_threads: SEEN, list_my_private_archived_threads: SEEN, list_private_archived_threads: [...SEEN, 'MANAGE_THREADS'],
  list_channel_invites: ['MANAGE_CHANNELS'], list_guild_invites: ['MANAGE_GUILD'], get_invite_target_users: ['MANAGE_GUILD'], get_invite_target_users_job_status: ['MANAGE_GUILD'],
  list_guild_audit_log_entries: ['VIEW_AUDIT_LOG'], list_guild_bans: ['BAN_MEMBERS'], get_guild_ban: ['BAN_MEMBERS'], preview_prune_guild: ['MANAGE_GUILD', 'KICK_MEMBERS'], get_guild_join_requests: ['KICK_MEMBERS'],
  list_auto_moderation_rules: RULES, get_auto_moderation_rule: RULES, list_guild_integrations: RULES, list_guild_templates: RULES, get_guild_vanity_url: RULES, get_guild_widget_settings: RULES, get_guild_welcome_screen: RULES,
  list_channel_webhooks: ['MANAGE_WEBHOOKS'], get_guild_webhooks: ['MANAGE_WEBHOOKS'], get_webhook: ['MANAGE_WEBHOOKS'],
});

/** Left out, and why. By the start of the address, then by name. */
export const LEFT_OUT_PATHS = Object.freeze({
  '/applications': 'the app itself: archie keeps its settings and commands',
  '/oauth2': 'sign-ins',
  '/partner-sdk': "games, not servers",
  '/lobbies': 'games, not servers',
  '/interactions': 'the address holds a secret, and archie answers presses itself',
  '/gateway': 'the live connection is archie\'s',
  '/skus': "the app's shop",
  '/webhooks/{webhook_id}/{webhook_token}': 'the address holds a secret',
});
export const LEFT_OUT = Object.freeze({
  ...Object.fromEntries(['deprecated_list_pins', 'deprecated_create_pin', 'deprecated_delete_pin'].map((k) => [k, 'old: Discord has another one for it'])),
  ...Object.fromEntries(['get_current_user_application_entitlements', 'get_application_user_role_connection', 'update_application_user_role_connection', 'delete_application_user_role_connection', 'get_my_guild_member', 'list_my_connections'].map((k) => [k, 'only for a person who signs in'])),
  add_guild_member: "wants a person's own sign-in; an invite does the same", add_group_dm_user: "wants a person's own sign-in", delete_group_dm_user: 'apps are in no group messages',
  update_my_user: 'the app itself: archie keeps its name and picture',
  ...Object.fromEntries(['create_guild_sticker', 'create_guild_emoji', 'create_guild_soundboard_sound', 'update_invite_target_users'].map((k) => [k, "sends a file, which a card can't show"])),
  get_guild_widget_png: 'a picture',
  send_soundboard_sound: 'wants a live voice connection', update_self_voice_state: 'wants a live voice connection',
});
/** Left out wherever they stand in a request. */
export const NOWHERE = Object.freeze({
  components: 'buttons and menus: a press on them would reach archie as if they were its own', custom_id: 'buttons and menus: a press on them would reach archie as if they were its own',
  attachments: "a card can't show files", files: "a card can't show files", payload_json: 'it would hide what is sent',
});
/** Left out as a field of the call itself. A picture in an embed is an address, which a card does show. */
export const NO_FIELDS = Object.freeze({
  ...NOWHERE,
  ...Object.fromEntries(['avatar', 'banner', 'icon', 'image', 'splash', 'discovery_splash', 'home_header', 'sound'].map((k) => [k, "a card can't show a picture or a sound"])),
  owner_id: 'giving a server away is for its owner, in Discord',
});
