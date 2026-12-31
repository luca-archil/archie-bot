// What a bot can do in Slack with its own app. The same as discord.js, which says how to read it. Which scopes a method wants comes from Slack's own pages (slack-fields.js).
const back = (says) => Object.freeze({ says, forGood: false });
const gone = (says) => Object.freeze({ says, forGood: true });
/** Who may open something. Making somebody else its owner is another thing: only the new owner can give it back. So anything but to read or write is gone. */
const access = (what) => Object.freeze({
  says: (args) => (['read', 'write'].includes(args.access_level) ? `Let others open the ${what}: {access_level}[, for {user_ids}][, for {channel_ids}]`
    : args.access_level === 'owner' ? `Give the ${what} away: its owner becomes[ {user_ids}][ {channel_ids}]. Only the new owner can give it back` : `Change who has the ${what}: {access_level}[, for {user_ids}][, for {channel_ids}]`),
  forGood: (args) => !['read', 'write'].includes(args.access_level),
});

export const CHANGES = Object.freeze({
  // Messages
  'chat.postMessage': back('Send a message in {channel}[, in the thread {thread_ts}]'),
  'chat.postEphemeral': gone('Send a message in {channel} that only {user} sees'),
  'chat.meMessage': back('Send a "me" message in {channel}'),
  'chat.scheduleMessage': back('Send a message in {channel} later, at {post_at}'),
  'chat.deleteScheduledMessage': gone('Delete the message {scheduled_message_id} that waits to be sent in {channel}'),
  'chat.update': gone('Change the message {ts} in {channel}. Its old words are not kept'),
  'chat.delete': gone('Delete the message {ts} in {channel}'),
  'pins.add': back('Pin the message {timestamp} in {channel}'),
  'pins.remove': back('Unpin the message {timestamp} in {channel}'),
  'reactions.add': back('React with {name} to the message {timestamp} in {channel}'),
  'reactions.remove': back('Take back its own reaction {name}[ from the message {timestamp}][ in {channel}][ from the file {file}]'),
  // Channels
  'conversations.create': back('Make a channel named {name}'),
  'conversations.rename': back('Rename {channel} to {name}'),
  'conversations.archive': gone('Archive {channel}. Nobody can write there any more, and only a person can open it again'),
  'conversations.setTopic': back('Set the topic of {channel} to {topic}'),
  'conversations.setPurpose': back('Set the description of {channel} to {purpose}'),
  'conversations.invite': back('Add {users} to {channel}'),
  'conversations.kick': gone('Remove {user} from {channel}'),
  'conversations.join': back('Join {channel}'),
  'conversations.leave': gone('Leave {channel}. Somebody there has to add it again if the channel is private'),
  'conversations.open': back('Open a direct message[ with {users}][ {channel}]'),
  'conversations.close': back('Close the direct message {channel}'),
  'conversations.mark': back('Mark {channel} as read by it up to {ts}'),
  // Channels shared with other organizations
  'conversations.inviteShared': gone('Invite people outside your organization to {channel}[: {emails}][: {user_ids}]'),
  'conversations.acceptSharedInvite': gone('Accept an invitation to share the channel {channel_name} with another organization'),
  'conversations.approveSharedInvite': gone('Approve the invitation {invite_id} to share a channel with another organization'),
  'conversations.declineSharedInvite': gone('Decline the invitation {invite_id} to share a channel with another organization'),
  'conversations.externalInvitePermissions.set': back('Change what the other organization {target_team} may do in {channel}: {action}'),
  'conversations.requestSharedInvite.approve': gone('Approve the request {invite_id} to add somebody from outside to a channel'),
  'conversations.requestSharedInvite.deny': gone('Deny the request {invite_id} to add somebody from outside to a channel'),
  'team.externalTeams.disconnect': gone('End every connection with the organization {target_team}'),
  // Bookmarks, canvases, lists
  'bookmarks.add': back('Add the bookmark {title}[ to {channel_id}][, which opens {link}]'),
  'bookmarks.edit': back('Change the bookmark {bookmark_id}[ in {channel_id}]'),
  'bookmarks.remove': gone('Delete the bookmark {bookmark_id}[ in {channel_id}]'),
  'canvases.create': back('Make a canvas[ named {title}][ in {channel_id}]'),
  'conversations.canvases.create': back('Make the canvas of the channel {channel_id}'),
  'canvases.edit': gone('Change the canvas {canvas_id}. What is replaced is not kept'),
  'canvases.delete': gone('Delete the canvas {canvas_id}'),
  'canvases.access.set': access('canvas {canvas_id}'),
  'canvases.access.delete': back('No longer let others open the canvas {canvas_id}[: {user_ids}][: {channel_ids}]'),
  'slackLists.create': back('Make a list named {name}'),
  'slackLists.update': back('Change the list {id}'),
  'slackLists.access.set': access('list {list_id}'),
  'slackLists.access.delete': back('No longer let others open the list {list_id}[: {user_ids}][: {channel_ids}]'),
  'slackLists.items.create': back('Add an item to the list {list_id}'),
  'slackLists.items.update': gone('Change items in the list {list_id}. What is replaced is not kept'),
  'slackLists.items.delete': gone('Delete the item {id} from the list {list_id}'),
  'slackLists.items.deleteMultiple': gone('Delete several items from the list {list_id}'),
  'slackLists.download.start': back('Have Slack get the list {list_id} ready to download'),
  // Files
  'files.delete': gone('Delete the file {file}'),
  'files.comments.delete': gone('Delete a comment on the file {file}'),
  'files.revokePublicURL': gone('Stop the public link of the file {file}'),
  'files.remote.add': back('Add {title} from {external_url} as a file'),
  'files.remote.update': back('Change a file that is kept elsewhere[: {file}][: {external_id}]'),
  'files.remote.remove': gone('Remove a file that is kept elsewhere[: {file}][: {external_id}]'),
  'files.remote.share': back('Share a file that is kept elsewhere in {channels}[: {file}][: {external_id}]'),
  // Groups of people
  'usergroups.create': back('Make the user group {name}'),
  'usergroups.update': back('Change the user group {usergroup}'),
  'usergroups.enable': back('Turn the user group {usergroup} on again'),
  'usergroups.disable': back('Turn the user group {usergroup} off'),
  'usergroups.users.update': gone('Replace everybody in the user group {usergroup} with {users}. Who was in it is not kept'),
  // Calls, workflows, itself
  'calls.add': back('Show a call that people can join at {join_url}'),
  'calls.update': back('Change the call {id}'),
  'calls.end': gone('End the call {id}'),
  'calls.participants.add': back('Show more people as in the call {id}'),
  'calls.participants.remove': back('No longer show some people as in the call {id}'),
  'workflows.featured.add': back('Feature workflows in {channel_id}'),
  'workflows.featured.remove': back('No longer feature some workflows in {channel_id}'),
  'workflows.featured.set': gone('Replace the workflows featured in {channel_id}. Which they were is not kept'),
  'workflows.triggers.permissions.add': back('Let more people start the workflow {trigger_id}'),
  'workflows.triggers.permissions.remove': back('Let fewer people start the workflow {trigger_id}'),
  'workflows.triggers.permissions.set': back('Change who can start the workflow {trigger_id}: {permission_type}'),
  'users.setPresence': back('Show itself as {presence}'),
  // Slackbot
  'slackbot.skills.create': back('Teach Slackbot the skill {display_name}'),
  'slackbot.skills.update': gone("Change Slackbot's skill {skill_id}. What is replaced is not kept"),
  'slackbot.skills.delete': gone("Delete Slackbot's skill {skill_id}"),
  'slackbot.skills.library.add': back("Turn Slackbot's skill {skill_id} on"),
  'slackbot.skills.library.remove': back("Turn Slackbot's skill {skill_id} off"),
  'slackbot.skillSets.create': back('Make the Slackbot skill set {display_name}'),
  'slackbot.skillSets.update': back('Change the Slackbot skill set {skill_set_id}'),
  'slackbot.skillSets.delete': gone('Delete the Slackbot skill set {skill_set_id}'),
  'slackbot.skillSets.items.add': back('Add skills to the Slackbot skill set {skill_set_id}'),
  'slackbot.skillSets.items.remove': back('Remove skills from the Slackbot skill set {skill_set_id}'),
  'slackbot.skillSets.library.add': back('Turn the Slackbot skill set {skill_set_id} on'),
  'slackbot.skillSets.library.remove': back('Turn the Slackbot skill set {skill_set_id} off'),
});

/** What only reads. By name, not by GET or POST: Slack declines an invitation with a GET. */
export const READS = Object.freeze(['bookmarks.list', 'bots.info', 'calls.info', 'canvases.getContent', 'canvases.sections.lookup', 'chat.getPermalink', 'chat.scheduledMessages.list', 'conversations.history',
  'conversations.info', 'conversations.list', 'conversations.listConnectInvites', 'conversations.members', 'conversations.replies', 'conversations.requestSharedInvite.list', 'dnd.info', 'dnd.teamInfo', 'emoji.list',
  'files.info', 'files.list', 'files.remote.info', 'files.remote.list', 'pins.list', 'reactions.get', 'reactions.list', 'slackLists.download.get', 'slackLists.items.info', 'slackLists.items.list', 'slackbot.skillSets.info',
  'slackbot.skillSets.list', 'slackbot.skills.info', 'slackbot.skills.list', 'team.billing.info', 'team.externalTeams.list', 'team.info', 'team.preferences.list', 'team.profile.get', 'usergroups.list', 'usergroups.users.list',
  'users.conversations', 'users.discoverableContacts.lookup', 'users.getPresence', 'users.info', 'users.list', 'users.lookupByEmail', 'users.profile.get', 'workflows.featured.list', 'workflows.triggers.permissions.list']);
/** Methods that need no scope: Slack's page names none, as for those only a person may use. */
export const NO_SCOPE = Object.freeze(['chat.getPermalink', 'chat.scheduledMessages.list']);

/** Left out, and why: by the start of the name. A method without bot scopes is for a person or an admin, and isn't in the list at all. */
export const LEFT_OUT = Object.freeze({
  'apps.': 'the app itself', 'migration.': 'the app itself',
  'agents.': "shows a coding agent's own session, which a bot here has none of", 'assistant.threads.': 'archie shows this itself',
  'assistant.search.': 'wants a press or a mention that Slack hands over', 'chat.unfurl': 'wants an event that Slack hands over',
  'chat.startStream': 'chat.postMessage does it', 'chat.appendStream': 'chat.postMessage does it', 'chat.stopStream': 'chat.postMessage does it',
  'files.upload': "sends a file, which a card can't show", 'files.getUploadURLExternal': "sends a file, which a card can't show", 'files.completeUploadExternal': "sends a file, which a card can't show",
  'users.setActive': 'does nothing any more', 'conversations.unarchive': 'Slack only lets a person do it',
});
/** Left out wherever they stand in a request. */
export const NOWHERE = Object.freeze(Object.fromEntries(['blocks', 'attachments', 'unfurled_attachments', 'action_id'].map((k) => [k, 'buttons and menus: a press on them would reach archie as if they were its own'])));
/** Left out as a field of the call itself. */
export const NO_FIELDS = Object.freeze({
  ...NOWHERE,
  ...Object.fromEntries(['username', 'icon_emoji', 'icon_url', 'as_user'].map((k) => [k, 'a message is from the bot, never under a name it picks'])),
  metadata: 'nobody sees it in the message', preview_image: "a card can't show a picture", current_draft_last_updated_ts: 'only for a person', file_ids: "a card can't show files",
  mcp_servers: 'which tools Slackbot has is for a person to say',
});

/** What some fields are, where Slack's pages don't say it or say too little. Any other field without a type is text. What decides who is notified takes one form only, so the card can't miss another. */
export const TYPES = Object.freeze({
  link_names: 'boolean', reply_broadcast: 'boolean', parse: 'none or full', page: 'integer', count: 'integer', document_content: 'object', criteria: 'object',
});
