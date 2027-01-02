// Builder's own checks for the scoped-login layout (QA's acceptance tests are in runtime-roles.test.js).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { suggestionsSql, worksAloneSql, ruleSkipsSql, ruleFirstSql, stillNotesSql, stillNotesUndoSql, askedCardsSql, askedCardsUndoSql, askedNotesSql, askedNotesUndoSql, ruleAboutSql, toolCardsSql, toolCardsUndoSql, slackNotesSql, slackNotesUndoSql, toolNotesSql, toolNotesUndoSql, SLACK_ATTACH_ROUTINES, slackAttachSql, OWN_APP_ROUTINES, ownAppHoldSql, rulesSql, RULE_REMIND_ROUTINES, rulePassSql, ruleRemindSql, talkSearchSql, TALK_SEARCH_ROUTINES, REMINDER_PRESS_ROUTINES, reminderPressSql, askedFewLooksSql, askedOwnerFirstSql, ASKED_PRACTICE_ROUTINES, askedPracticeSql, askedPracticeUndoSql, STANDING, STANDING_ROUTINES, standingSql, EDIT_APPROVALS_ROUTINES, editApprovalsSql, ACCOUNTS_ROUTINES, accountsSql, accountsUndoSql, askStop, pageChatSql, pageFilesSql, pageFilesUndoSql, sentPagesSql, sharedDeletionSql, handOffsSql, pushSql, placesSql, placesUndoSql, BOT_TOOLS_ROUTINES, botToolsSql, KEYLESS_52, KEYLESS_76, KEYLESS_81, MAY_STAND_ROUTINES, mayStandSql, checkInsSql, peopleOwnerSql, BOT_SWITCHES_ROUTINES, botSwitchesSql, askedPersonaSql, askedPersonaUndoSql, askedSettingsSql, RUNTIME_ROLES, RUNTIME_WRITES, RUNTIME_ROUTINES, GATEWAY_READS, runtimeLayoutSql, runtimeRoutinesSql, accountDeletionGuardSql, toolApprovalPressSql, peopleSql, guestsSql, joinsSql, slackJoinsSql, slackAppTablesSql, slackAppRoutinesSql, slackChannelsSql, slackGuestsSql, guestRemindersSql, levelsSql, quietSql, guestLinearSql, talkSql, askedWakesSql, talkPageSql, routineGrantsSql, TALK_PAGE_ROUTINES, listMigrations, migrateUp, migrateDown, applyRuntimeLayout, connectRuntime, requireRuntimeLogin } from '@archie/db';
import { tokenName } from '@archie/discord';
import { createConnectLink } from '../../apps/web/src/access.js';
import { changeCall, createApprovals, openCall, openStanding, standFor } from '@archie/connectors';
import { createTriggerStore } from '@archie/triggers';
import { asService, clearOfMidnight, openTestDb } from '../../packages/db/test/helpers.js';

const migrated = async () => { const db = await openTestDb(); await migrateUp(db); return db; };

const routines = async (db) => Object.fromEntries((await db.query(`SELECT p.oid::regprocedure::text AS name, pg_get_functiondef(p.oid) AS def, p.proacl::text AS acl
  FROM pg_proc p WHERE p.pronamespace = current_schema()::regnamespace AND (p.proname IN ('suggestions_set', 'suggestion_propose', 'suggestion_stop', 'bot_alone_set', 'use_alone', 'alone_goes', 'quiet_there', 'only_there', 'asked_note_open', 'asked_note_press', 'tool_note_open', 'tool_note_press', 'tool_card_here', 'asked_card_here', 'tool_approval_open', 'tool_approval_change', 'standing_shape', 'tool_approval_always', 'use_standing_approval', 'standing_goes', 'sweep_standing_approvals') OR p.proname LIKE 'discord\\_%' OR p.proname LIKE 'account\\_deletion\\_%' OR p.proname IN ('tool_approval_press', 'account_disconnect', 'account_move', 'web_session_lives', 'web_session_sure', 'bot_hand_off', 'bot_quiet', 'guest_grant_live', 'bot_talk_forget', 'bot_talk_list', 'bot_talk_remove', 'bot_talk_search', 'asked_changes_propose', 'asked_changes_press', 'asked_changes_practice', 'guest_reminder_set', 'reminder_press', 'rule_fire', 'rule_pass', 'rule_remind', 'bots_unlimited', 'bot_own_app_hold', 'bot_switches', 'bot_switches_set', 'bot_tools', 'bot_tools_set', 'page_inbox_take', 'page_messages_sweep', 'push_targets', 'push_gone', 'page_files_sweep', 'page_files_size', 'page_texts_sweep') OR p.proname LIKE 'people\\_%' OR (p.proname LIKE 'slack\\_%' AND p.proname NOT LIKE 'slack\\_managed\\_%')) ORDER BY 1`)).rows.map((r) => [r.name, [r.def, r.acl]]));

/** What each program may do: every table, column and routine right in this schema. */
const rights = async (db) => (await db.query(`SELECT r.rolname, c.relname AS name, a.privilege_type AS may FROM pg_class c, aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
    WHERE c.relnamespace = current_schema()::regnamespace AND r.rolname = ANY($1)
  UNION ALL SELECT r.rolname, c.relname || '.' || t.attname, a.privilege_type FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid, aclexplode(t.attacl) a JOIN pg_roles r ON r.oid = a.grantee
    WHERE NOT t.attisdropped AND c.relnamespace = current_schema()::regnamespace AND r.rolname = ANY($1) ORDER BY 1, 2, 3`, [Object.values(RUNTIME_ROLES)])).rows;

test('the migrations leave exactly the routines and the layout that runtime.js builds; undoing 0057 puts the routines of the list back as they were, undoing 0055 takes only its tables, undoing 0054 puts the people_may of 0029 back, undoing 0053 takes only its table, undoing 0052 takes its two routines, undoing 0051 takes its two routines, undoing 0050 takes only its routine, undoing 0049 takes two rights to read, undoing 0048 changes none, undoing 0047 leaves those of 0046, undoing 0046 leaves those of 0045, undoing 0045 leaves those of 0044, undoing 0044 puts the press of 0043 back, undoing 0043 puts the press of 0041 back, undoing 0042 changes none, undoing 0041 leaves those of 0040, undoing 0040 leaves those of 0039, undoing 0039 leaves those of 0037, undoing 0037 leaves those of 0036, undoing 0036 leaves those of 0035, undoing 0035 leaves those of 0034, undoing 0034 leaves those of 0033, undoing 0033 those of 0032, undoing 0032 leaves those of 0031, undoing 0031 those of 0030, undoing 0030 those of 0029, undoing 0029 and 0028 leaves those of 0027, and so on back to 0025', async () => {
  assert.equal(readFileSync('packages/db/migrations/0051_bot_switches.up.sql', 'utf8'), `${botSwitchesSql()}\n${routineGrantsSql(BOT_SWITCHES_ROUTINES)}`, '0051 is what packages/db builds');
  assert.equal(readFileSync('packages/db/migrations/0050_people_owner.up.sql', 'utf8'), `${peopleOwnerSql()}\n${routineGrantsSql(['people_owner(text)'])}`, 'and so are those of 0050');
  for (const [way, sql] of [['up', placesSql()], ['down', placesUndoSql()]]) assert.equal(readFileSync(`packages/db/migrations/0054_page_chat.${way}.sql`, 'utf8'), `${sql}\n${routineGrantsSql(['people_may(text, boolean)'])}`, `0054 ${way} is what packages/db builds`);
  assert.equal(readFileSync('packages/db/migrations/0074_standing_approvals.up.sql', 'utf8'), `${standingSql()}\n${routineGrantsSql(STANDING_ROUTINES)}`, '0074 is what packages/db builds');
  assert.equal(readFileSync('packages/db/migrations/0073_asked_practice.up.sql', 'utf8'), `${askedPracticeSql()}\n${routineGrantsSql(ASKED_PRACTICE_ROUTINES)}`, '0073 is what packages/db builds');
  assert.equal(readFileSync('packages/db/migrations/0073_asked_practice.down.sql', 'utf8'), askedPracticeUndoSql(), 'and so is its undoing');
  assert.ok(readFileSync('packages/db/migrations/0077_events.up.sql', 'utf8').endsWith(`\n${askedFewLooksSql()}`), '0077 is made from the text here too');
  assert.ok(readFileSync('packages/db/migrations/0077_events.down.sql', 'utf8').endsWith(`\n${askedOwnerFirstSql()}`), 'and so is its undoing');
  assert.equal(readFileSync('packages/db/migrations/0062_edit_approvals.up.sql', 'utf8'), `${editApprovalsSql()}\n${routineGrantsSql(EDIT_APPROVALS_ROUTINES)}`, '0062 is what packages/db builds');
  for (const [way, sql] of [['up', toolCardsSql()], ['down', toolCardsUndoSql()]]) assert.equal(readFileSync(`packages/db/migrations/0085_tool_cards.${way}.sql`, 'utf8'), sql, '0085 is what packages/db builds');
  for (const [way, sql] of [['up', toolNotesSql()], ['down', toolNotesUndoSql()]]) assert.equal(readFileSync(`packages/db/migrations/0087_tool_notes.${way}.sql`, 'utf8'), sql, '0087 is what packages/db builds');
  for (const [way, sql] of [['up', stillNotesSql()], ['down', stillNotesUndoSql()]]) assert.equal(readFileSync(new URL(`../../packages/db/migrations/0094_notes_still.${way}.sql`, import.meta.url), 'utf8'), sql);
  for (const [way, sql] of [['up', slackNotesSql()], ['down', slackNotesUndoSql()]]) assert.equal(readFileSync(`packages/db/migrations/0088_slack_notes.${way}.sql`, 'utf8'), sql, '0087 is what packages/db builds');
  for (const [way, sql] of [['up', askedCardsSql()], ['down', askedCardsUndoSql()]]) assert.equal(readFileSync(`packages/db/migrations/0091_asked_cards.${way}.sql`, 'utf8'), sql, '0091 is what packages/db builds');
  for (const [way, sql] of [['up', askedNotesSql()], ['down', askedNotesUndoSql()]]) assert.equal(readFileSync(`packages/db/migrations/0092_asked_notes.${way}.sql`, 'utf8'), sql, '0092 is what packages/db builds');
  assert.equal(readFileSync('packages/db/migrations/0083_rule_remind.up.sql', 'utf8'), `${ruleRemindSql()}\n${routineGrantsSql([...RULE_REMIND_ROUTINES, ...REMINDER_PRESS_ROUTINES])}`, '0083 is what packages/db builds');
  assert.equal(readFileSync('packages/db/migrations/0068_reminder_press.up.sql', 'utf8'), `${reminderPressSql()}\n${routineGrantsSql(REMINDER_PRESS_ROUTINES)}`, '0068 is what packages/db builds');
  assert.equal(readFileSync('packages/db/migrations/0057_one_account.up.sql', 'utf8'), `${accountsSql()}\n${routineGrantsSql(ACCOUNTS_ROUTINES)}`, '0057 is what packages/db builds');
  assert.equal(readFileSync('packages/db/migrations/0057_one_account.down.sql', 'utf8'), `${accountsUndoSql()}\n${routineGrantsSql(ACCOUNTS_ROUTINES.slice(4, 9))}`, 'and so is its undoing');
  assert.equal(readFileSync('packages/db/migrations/0064_hand_offs.up.sql', 'utf8'), handOffsSql(), '0064 is what packages/db builds');
  assert.equal(readFileSync('packages/db/migrations/0060_push.up.sql', 'utf8'), pushSql(), '0060 is what packages/db builds');
  assert.equal(readFileSync('packages/db/migrations/0055_page_messages.up.sql', 'utf8'), pageChatSql(), '0055 is what packages/db builds');
  for (const [way, sql] of [['up', pageFilesSql()], ['down', pageFilesUndoSql()]]) assert.equal(readFileSync(`packages/db/migrations/0061_page_files.${way}.sql`, 'utf8'), sql, `0061 ${way} is what packages/db builds`);
  assert.equal(readFileSync('packages/db/migrations/0053_check_ins.up.sql', 'utf8'), checkInsSql(), '0053 is what packages/db builds');
  assert.equal(readFileSync('packages/db/migrations/0052_bot_tools.up.sql', 'utf8'), `${botToolsSql({ tools: KEYLESS_52, itsApp: false })}\n${routineGrantsSql(BOT_TOOLS_ROUTINES)}`, '0052 is what packages/db builds');
  for (const [way, tools] of [['up', KEYLESS_76], ['down', KEYLESS_52]]) assert.equal(readFileSync(`packages/db/migrations/0076_web_pages.${way}.sql`, 'utf8'), `${readFileSync(`packages/db/migrations/0076_web_pages.${way}.sql`, 'utf8').match(/^(?:--.*\n)?ALTER TABLE runs .*\n/)[0]}${botToolsSql({ tools, replace: true, itsApp: false })}\n${routineGrantsSql(BOT_TOOLS_ROUTINES)}`, `0076 ${way} is what packages/db builds`);
  for (const [way, tools, forGood] of [['up', KEYLESS_81, true], ['down', KEYLESS_76, false]]) assert.equal(readFileSync(`packages/db/migrations/0081_platform_actions.${way}.sql`, 'utf8').replace(/^--.*\n/, ''), `${botToolsSql({ tools, replace: true, itsApp: false })}\n${mayStandSql({ forGood, replace: true })}\n${routineGrantsSql([...BOT_TOOLS_ROUTINES, ...MAY_STAND_ROUTINES])}`, `0081 ${way} is what packages/db builds`);
  for (const [way, sql] of [['up', `${ownAppHoldSql()}${botToolsSql({ tools: KEYLESS_81, replace: true })}${slackAttachSql()}\n${routineGrantsSql([...OWN_APP_ROUTINES, ...BOT_TOOLS_ROUTINES, ...SLACK_ATTACH_ROUTINES])}`],
    ['down', `${botToolsSql({ tools: KEYLESS_81, replace: true, itsApp: false })}${slackAttachSql({ before: true, replace: true })}\n${routineGrantsSql([...BOT_TOOLS_ROUTINES, ...SLACK_ATTACH_ROUTINES])}\nDROP FUNCTION bot_own_app_hold(uuid, uuid, text);\n`]]) assert.equal(readFileSync(`packages/db/migrations/0082_own_app_hold.${way}.sql`, 'utf8'), sql, `0082 ${way} is what packages/db builds`);
  assert.equal(readFileSync('packages/db/migrations/0075_talk_search.up.sql', 'utf8'), `${talkSearchSql()}\n${routineGrantsSql(TALK_SEARCH_ROUTINES)}`, '0075 is what packages/db builds');
  assert.equal(readFileSync('packages/db/migrations/0046_talk_page.up.sql', 'utf8'), `${talkPageSql()}\n${routineGrantsSql(TALK_PAGE_ROUTINES)}`, 'the routines and the rights of 0046 are the ones packages/db builds');
  assert.equal(readFileSync('packages/db/migrations/0045_guest_reminders.up.sql', 'utf8'), guestRemindersSql(), '0045 is what packages/db builds');
  for (const [way, sql] of [['up', askedPersonaSql()], ['down', askedPersonaUndoSql()]]) assert.equal(readFileSync(`packages/db/migrations/0044_asked_persona.${way}.sql`, 'utf8'), sql, `0044 ${way} is what packages/db builds`);
  const up43 = readFileSync('packages/db/migrations/0043_asked_settings.up.sql', 'utf8');
  assert.ok(up43.startsWith(`${askedSettingsSql()}\nDO $layout$`), 'the routine 0043 applies is the one packages/db builds');
  const file41 = readFileSync('packages/db/migrations/0041_asked_wakes.up.sql', 'utf8');
  assert.ok(file41.startsWith(`${askedWakesSql()}\nDO $layout$`), 'and so are the routines of 0041');
  const file = readFileSync('packages/db/migrations/0040_talk.up.sql', 'utf8');
  assert.ok(file.startsWith(`${talkSql()}\n`), 'and so is the routine of 0040');
  const file39 = readFileSync('packages/db/migrations/0039_guest_linear.up.sql', 'utf8');
  assert.ok(file39.startsWith(`${guestLinearSql()}\n`), 'and so is the routine of 0039');
  const file37 = readFileSync('packages/db/migrations/0037_why_quiet.up.sql', 'utf8');
  assert.ok(file37.startsWith(`${quietSql()}\n`), 'and so is the routine of 0037');
  const file36 = readFileSync('packages/db/migrations/0036_levels.up.sql', 'utf8');
  assert.ok(file36.startsWith(`${levelsSql()}\n`), 'and so are the routines of 0036');
  const file35 = readFileSync('packages/db/migrations/0035_slack_joins.up.sql', 'utf8');
  assert.ok(file35.startsWith(`${slackJoinsSql()}\n`), 'and so are the routines of 0035');
  const file34 = readFileSync('packages/db/migrations/0034_slack_guests.up.sql', 'utf8');
  assert.ok(file34.startsWith(`${slackGuestsSql()}\n`), 'and so are the routines of 0034');
  const file33 = readFileSync('packages/db/migrations/0033_slack_channels.up.sql', 'utf8');
  assert.ok(file33.startsWith(`${slackChannelsSql()}\n`), 'and so is the routine of 0033');
  const file32 = readFileSync('packages/db/migrations/0032_slack_apps.up.sql', 'utf8');
  assert.ok(file32.startsWith(`${slackAppTablesSql()}\n${slackAppRoutinesSql()}\n`), 'and so are the routines of 0032');
  const file31 = readFileSync('packages/db/migrations/0031_join_looks.up.sql', 'utf8');
  assert.ok(file31.includes(joinsSql()), 'and so are the routines of 0031');
  const file30 = readFileSync('packages/db/migrations/0030_guest_messages.up.sql', 'utf8');
  assert.ok(file30.includes(guestsSql()), 'and so are the routines of 0030');
  const file29 = readFileSync('packages/db/migrations/0029_people.up.sql', 'utf8');
  assert.ok(file29.includes(peopleSql()), 'and so are the routines of 0029');
  const file65 = (way) => readFileSync(`packages/db/migrations/0065_shared_folders.${way}.sql`, 'utf8');
  assert.ok(file65('up').endsWith(sharedDeletionSql()) && file65('down').endsWith(sharedDeletionSql({ before: true })), 'and so is the routine 0065 replaces');
  const file27 = readFileSync('packages/db/migrations/0027_account_deletion_authority.up.sql', 'utf8');
  assert.ok(file27.includes(accountDeletionGuardSql()), 'and so are the guards of 0027');
  const db = await openTestDb();
  try {
    await migrateUp(db);
    const guards = async () => (await db.query(`SELECT t.tgname, p.proname, p.proconfig::text AS path FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_class c ON c.oid = t.tgrelid
      WHERE c.relnamespace = current_schema()::regnamespace AND p.proname IN ('chores_guard', 'connection_secrets_guard', 'users_deletion_names') AND NOT t.tgisinternal ORDER BY 1`)).rows;
    const guarded = await guards();
    assert.deepEqual(guarded.map((g) => g.tgname), ['chores_guard_insert', 'chores_guard_update', 'connection_secrets_guard', 'users_deletion_names']);
    for (const g of guarded) assert.match(g.path, /search_path=pg_catalog, .*pg_temp/, g.proname);
    const later = (await listMigrations()).filter((m) => m.version >= '0027').length;
    const at103 = await routines(db);
    const rights103 = await rights(db);
    await migrateDown(db, { steps: 1 }); // 0103: longer texts in talk: no routine and no right of its own
    assert.deepEqual([await routines(db), await rights(db)], [at103, rights103]);
    await migrateUp(db);
    const at102 = at103;
    const rights102 = rights103;
    await db.exec(runtimeLayoutSql());
    assert.deepEqual([await routines(db), await rights(db)], [at102, rights102], 'the rights the migrations give are those of the whole layout');
    assert.equal(Object.keys(at102).length, Object.keys(RUNTIME_ROUTINES).filter((name) => !['users_deletion_names()', 'quiet_forget()', 'suggested_came()', 'suggested_forget()', 'rule_skip_add()', 'rule_skips_over()'].includes(name)).length, 'the trigger routines are with the guards');
    const MAY = 'people_may(text,boolean)';
    // 0077 is one more kind of trigger, with no right of its own; and Allow counts those again
    const PRESS = 'asked_changes_press(uuid,uuid,boolean,text,text,text,text,text)';
    const FIRE = 'rule_fire(uuid,text,integer,text,jsonb,text,boolean)';
    const SETS = ['bot_tools(uuid,uuid)', 'bot_tools_set(uuid,uuid,boolean,jsonb)'];
    await migrateDown(db, { steps: 2 }); // 0103, and 0102: suggestions: two tables and three routines
    const at101 = await routines(db);
    const rights101 = await rights(db);
    const SUGGESTS = ['suggestion_propose(uuid,uuid,uuid,text,jsonb,text,text)', 'suggestion_stop(uuid,uuid,text,text,text,text,text)', 'suggestions_set(uuid,boolean,text)'];
    assert.deepEqual(Object.keys(at102).filter((name) => !at101[name]).sort(), SUGGESTS);
    assert.deepEqual([{ ...at101, ...Object.fromEntries(SUGGESTS.map((name) => [name, at102[name]])) }, rights101], [at102, rights102.filter((r) => !/^suggest/.test(r.name))], 'undoing 0102 takes only what is its own');
    await migrateDown(db, { steps: 1 }); // 0101: where somebody is: one table for the page, and the form with a bot's tools knows "Near me"
    const at100 = await routines(db);
    const rights100 = await rights(db);
    for (const name of SETS) assert.ok(/nearby/.test(at101[name][0]) && !/nearby/.test(at100[name][0]), name);
    assert.deepEqual([{ ...at100, ...Object.fromEntries(SETS.map((name) => [name, [at101[name][0], ...at100[name].slice(1)]])) }, rights100], [at101, rights101.filter((r) => r.name !== 'where_i_am')], 'undoing 0101 takes its table and changes only those two');
    assert.deepEqual(rights101.filter((r) => r.name === 'where_i_am').map((r) => `${r.rolname} ${r.may}`), ['DELETE', 'INSERT', 'SELECT', 'UPDATE'].map((may) => `archie_web ${may}`));
    const at99 = at100; // 0100 has no routine of its own
    await migrateDown(db, { steps: 1 }); // 0100: the private chat as one session: a column, and the worker may add that chat's row
    const rights99 = await rights(db);
    const isNew = (r) => r.name === 'threads' && r.rolname === 'archie_worker' && r.may === 'INSERT';
    assert.deepEqual([await routines(db), rights99], [at99, rights100.filter((r) => !isNew(r))], 'undoing 0100 takes only that right');
    assert.equal(rights100.filter(isNew).length, 1);
    await migrateDown(db, { steps: 1 }); // 0099: a bot that works on its own: one table the page reads, and three new routines
    const at98 = await routines(db);
    const rights98 = await rights(db);
    const alone = Object.keys(at99).filter((name) => !Object.hasOwn(at98, name));
    assert.deepEqual(alone.map((name) => name.split('(')[0]).sort(), ['alone_goes', 'bot_alone_set', 'use_alone']);
    assert.deepEqual([{ ...at98, ...Object.fromEntries(alone.map((name) => [name, at99[name]])) }, rights98], [at99, rights99.filter((r) => r.name !== 'bot_alone')], 'undoing 0099 takes its table and its routines and changes no other');
    assert.deepEqual(rights99.filter((r) => r.name === 'bot_alone').map((r) => `${r.rolname} ${r.may}`), ['archie_web SELECT']);
    await migrateDown(db, { steps: 1 }); // 0098: channels a rule doesn't go in: one table for the page, and rule_fire, with the same rights, asks it
    const at97 = await routines(db);
    const rights97 = await rights(db);
    assert.ok(/rule_skips/.test(at98[FIRE][0]) && !/rule_skips/.test(at97[FIRE][0]) && at98[FIRE][1] === at97[FIRE][1]);
    assert.deepEqual([{ ...at97, [FIRE]: at98[FIRE] }, rights97], [at98, rights98.filter((r) => r.name !== 'rule_skips')], 'undoing 0098 takes its table and changes only that one');
    assert.deepEqual(rights98.filter((r) => r.name === 'rule_skips').map((r) => `${r.rolname} ${r.may}`), ['archie_web DELETE', 'archie_web INSERT', 'archie_web SELECT']);
    await migrateDown(db, { steps: 1 }); // 0097: channels where a bot does less for others: one table for the page, and one question for the worker
    const at95 = await routines(db);
    const rights93 = await rights(db); // 0094 and 0095 give no new ones
    const ONLY = 'only_there(jsonb)';
    const LIVE = 'guest_grant_live(uuid)'; // asks that too, in both ways with the same rights
    assert.ok(at97[ONLY] && !at95[ONLY] && at97[LIVE][0] !== at95[LIVE][0]);
    assert.deepEqual(at97[LIVE].slice(1), at95[LIVE].slice(1));
    assert.deepEqual([{ ...at95, [ONLY]: at97[ONLY], [LIVE]: at97[LIVE] }, rights93], [at97, rights97.filter((r) => r.name !== 'channel_limits')], 'undoing 0097 takes its table and that one, and gives back the one before');
    assert.deepEqual(rights97.filter((r) => r.name === 'channel_limits').map((r) => `${r.rolname} ${r.may}`), ['archie_web DELETE', 'archie_web INSERT', 'archie_web SELECT', 'archie_web UPDATE']);
    await migrateDown(db, { steps: 1 }); // 0096: a mark of bots, once: no routine and no right of its own
    assert.deepEqual([await routines(db), await rights(db)], [at95, rights93]);
    await migrateDown(db, { steps: 1 }); // 0095: a changed rule goes by what the one before it has done: rule_fire, with the same rights
    const at94 = await routines(db);
    assert.ok(/first_id/.test(at95[FIRE][0]) && !/first_id/.test(at94[FIRE][0]) && at95[FIRE][1] === at94[FIRE][1]);
    assert.deepEqual([{ ...at94, [FIRE]: at95[FIRE] }, await rights(db)], [at95, rights93], 'undoing 0095 changes only that one');
    await migrateDown(db, { steps: 1 }); // 0094: a tool's card in a channel ends with the app it was asked through, and where the bot was made silent since
    const at93 = await routines(db);
    const TOOL_NOTES = ['tool_note_open(uuid,uuid,text,text,text,text,integer)', 'tool_note_press(uuid,uuid,boolean,text,text,text,text,text,integer)'];
    const ASKED_OPEN = 'asked_note_open(uuid,uuid,text,text,text,text,integer)';
    assert.ok(TOOL_NOTES.every((name) => /quiet_there/.test(at94[name][0]) && !/quiet_there/.test(at93[name][0]) && at94[name][1] === at93[name][1]));
    assert.ok([TOOL_NOTES[0], ASKED_OPEN].every((name) => /people_may/.test(at94[name][0]) && !/people_may/.test(at93[name][0]) && at94[name][1] === at93[name][1]), 'what a card says is for who is on the list of people');
    assert.deepEqual([{ ...at93, ...Object.fromEntries([...TOOL_NOTES, ASKED_OPEN].map((name) => [name, at94[name]])) }, await rights(db)], [at94, rights93], 'undoing 0094 changes only those three');
    await migrateDown(db, { steps: 1 }); // 0093: also silent in new channels: one table for the page, and the one question looks at that too, with the same rights
    const at92 = await routines(db);
    const rights92 = await rights(db);
    const QUIET = 'quiet_there(jsonb)';
    assert.ok(/quiet_new/.test(at93[QUIET][0]) && !/quiet_new/.test(at92[QUIET][0]) && at93[QUIET][1] === at92[QUIET][1]);
    assert.deepEqual([{ ...at92, [QUIET]: at93[QUIET] }, rights92], [at93, rights93.filter((r) => r.name !== 'quiet_new')], 'undoing 0093 takes its table, and changes only that one');
    assert.deepEqual(rights93.filter((r) => r.name === 'quiet_new').map((r) => `${r.rolname} ${r.may}`), ['archie_web DELETE', 'archie_web INSERT', 'archie_web SELECT', 'archie_web UPDATE']);
    await migrateDown(db, { steps: 1 }); // 0092: the same card in the channel they asked in, for them alone, with two routines for the gateway
    const { 'asked_note_open(uuid,uuid,text,text,text,text,integer)': askedOpen, 'asked_note_press(uuid,uuid,boolean,text,text,text,text,text,integer)': askedPress, ...at91 } = at92;
    const rights91 = rights92.filter((r) => r.name !== 'asked_notes');
    for (const [, acl] of [askedOpen, askedPress]) assert.ok(/archie_gateway=X/.test(acl) && !/archie_(web|worker)|(^|\{|,)=/.test(acl), acl);
    assert.deepEqual([await routines(db), await rights(db)], [at91, rights91], 'undoing 0092 takes its table and its two routines, and nothing else');
    assert.deepEqual(rights92.filter((r) => r.name === 'asked_notes').map((r) => `${r.rolname} ${r.may}`), ['archie_worker DELETE', 'archie_worker INSERT', 'archie_worker SELECT', 'archie_worker UPDATE']);
    await migrateDown(db, { steps: 1 }); // 0091: the other cards for what an owner asked for in chat: Allow and Try it now look at those too, with the same rights
    const at90 = await routines(db);
    const rights90 = await rights(db);
    const { 'asked_card_here(uuid,uuid,text,text,text,text,text)': there, ...before91 } = at91;
    const ON_CARDS = [PRESS, 'asked_changes_practice(uuid,uuid,text,text,text,text,text)'];
    assert.ok(there && !/archie_|(^|\{|,)=/.test(there[1]), 'nobody calls it by itself');
    assert.ok(ON_CARDS.every((name) => /asked_card/.test(at91[name][0]) && !/asked_card/.test(at90[name][0]) && at91[name][1] === at90[name][1]));
    assert.deepEqual([{ ...at90, ...Object.fromEntries(ON_CARDS.map((name) => [name, at91[name]])) }, rights90], [before91, rights91.filter((r) => r.name !== 'asked_cards')], 'undoing 0091 takes its table and its routine, and changes only those two');
    assert.deepEqual(rights91.filter((r) => r.name === 'asked_cards').map((r) => `${r.rolname} ${r.may}`), ['archie_web SELECT', 'archie_worker DELETE', 'archie_worker INSERT', 'archie_worker SELECT', 'archie_worker UPDATE']);
    await migrateDown(db, { steps: 1 }); // 0090: the channels a bot is silent in, and the one question everybody may ask about them
    const { 'quiet_there(jsonb)': quiet, ...at88 } = at90;
    const rights88 = rights90.filter((r) => r.name !== 'quiet_channels');
    assert.ok(quiet);
    assert.deepEqual([await routines(db), await rights(db)], [at88, rights88], 'undoing 0090 takes its table and its routine, and nothing else');
    assert.deepEqual(rights90.filter((r) => r.name === 'quiet_channels').map((r) => `${r.rolname} ${r.may}`), ['archie_web DELETE', 'archie_web INSERT', 'archie_web SELECT'], 'the gateway and the worker have no right to it');
    await migrateDown(db, { steps: 1 }); // 0089: only when a run's news is dropped
    await migrateDown(db, { steps: 1 }); // 0088: the same card in Slack, through a bot's own app too: one routine looks at those, with the same rights
    const IN_ROOM = 'tool_note_press(uuid,uuid,boolean,text,text,text,text,text,integer)';
    const at87 = await routines(db);
    assert.ok(/bot_slack_apps/.test(at88[IN_ROOM][0]) && !/bot_slack_apps/.test(at87[IN_ROOM][0]) && at88[IN_ROOM][1] === at87[IN_ROOM][1]);
    assert.deepEqual([{ ...at87, [IN_ROOM]: at88[IN_ROOM] }, await rights(db)], [at88, rights88], 'undoing 0088 changes only that one');
    await migrateDown(db, { steps: 1 }); // 0087: the note in a channel for a waiting request, with two routines for the gateway alone
    const at86 = await routines(db);
    const { 'rule_pass(uuid,uuid,text,text)': pass, ...at85 } = at86;
    assert.ok(pass);
    const rights85 = await rights(db);
    const { 'tool_note_open(uuid,uuid,text,text,text,text,integer)': opens, 'tool_note_press(uuid,uuid,boolean,text,text,text,text,text,integer)': presses, ...before87 } = at87;
    for (const [, acl] of [opens, presses]) assert.deepEqual(acl.match(/archie_\w+/g).filter((role) => role !== 'archie_owner'), ['archie_gateway'], acl);
    assert.deepEqual([at86, rights85], [before87, rights88.filter((r) => r.name !== 'tool_notes')], 'undoing 0087 takes its table and its routines, and nothing else');
    assert.deepEqual(rights88.filter((r) => r.name === 'tool_notes').map((r) => `${r.rolname} ${r.may}`), ['archie_worker DELETE', 'archie_worker INSERT', 'archie_worker SELECT', 'archie_worker UPDATE'], 'the key of a private card is for the worker alone');
    await migrateDown(db, { steps: 1 }); // 0086: a rule that passes a message on to another bot, one routine
    assert.deepEqual([await routines(db), await rights(db)], [at85, rights85], 'undoing 0086 takes its routine, and changes nothing else');
    await migrateDown(db, { steps: 1 }); // 0085: a request's other cards, and the four routines that answer one look at those too
    const at83 = await routines(db);
    const rights76 = await rights(db);
    const { 'tool_card_here(uuid,uuid,text,text,text,text,text)': here, ...before85 } = at85;
    const ANSWERS = ['tool_approval_press(uuid, uuid, boolean, text, text, text, text, text)', ...EDIT_APPROVALS_ROUTINES, MAY_STAND_ROUTINES.find((name) => name.startsWith('tool_approval_always'))].map((name) => name.replaceAll(', ', ','));
    assert.ok(here && !/archie_|(^|\{|,)=/.test(here[1]), 'nobody calls it by itself');
    assert.ok(ANSWERS.length === 4 && ANSWERS.every((name) => /tool_card/.test(at85[name][0]) && !/tool_card/.test(at83[name][0]) && at85[name][1] === at83[name][1]));
    assert.deepEqual([{ ...at83, ...Object.fromEntries(ANSWERS.map((name) => [name, at85[name]])) }, rights76], [before85, rights85.filter((r) => !['tool_cards', 'folder_bots_ever'].includes(r.name))], 'undoing 0085 takes its tables and its routine, and changes only those four');
    assert.deepEqual(rights85.filter((r) => r.name === 'tool_cards').map((r) => `${r.rolname} ${r.may}`), ['archie_web SELECT', 'archie_worker DELETE', 'archie_worker INSERT', 'archie_worker SELECT', 'archie_worker UPDATE']);
    assert.deepEqual(rights85.filter((r) => r.name === 'folder_bots_ever').map((r) => `${r.rolname} ${r.may}`), ['archie_web INSERT', 'archie_web SELECT', 'archie_worker SELECT']);
    await migrateDown(db, { steps: 1 }); // 0084: what a rule's messages are about: rule_fire sets those apart, with no right of its own
    assert.deepEqual([await routines(db), await rights(db)], [at83, rights76], 'undoing 0084 leaves the routines and the rights');
    await migrateDown(db, { steps: 1 }); // 0083: a rule that reminds, one routine, and a reminder's buttons keep where a message is
    const at82 = await routines(db);
    const { 'rule_remind(uuid,uuid,text)': remind, ...before83 } = at83;
    const PRESSED = 'reminder_press(text,text,text,uuid,text)';
    assert.ok(remind);
    assert.notDeepEqual(at82[PRESSED], at83[PRESSED]);
    assert.deepEqual([at82, await rights(db)], [{ ...before83, [PRESSED]: at82[PRESSED] }, rights76], 'undoing 0083 takes its routine, and changes nothing else');
    await migrateDown(db, { steps: 1 }); // 0082: what a bot does with its own app is turned on only while that works
    const { 'bot_own_app_hold(uuid,uuid,text)': hold, ...before82 } = at82;
    const SET = 'bot_tools_set(uuid,uuid,boolean,jsonb)';
    const at81 = await routines(db);
    assert.ok(hold && at82[SET][0].includes('bot_own_app_hold') && !at81[SET][0].includes('bot_own_app_hold') && at82[SET][1] === at81[SET][1]);
    const ATTACH = 'slack_app_attach(uuid,uuid,text,text,text,text,integer)';
    assert.ok(at82[ATTACH][0].includes('bot_slack_apps a WHERE a.bot_id = p_bot AND a.user_id = p_user FOR UPDATE') && at82[ATTACH][0] !== at81[ATTACH][0] && at82[ATTACH][1] === at81[ATTACH][1]);
    assert.deepEqual([{ ...at81, [SET]: at82[SET], [ATTACH]: at82[ATTACH] }, await rights(db)], [before82, rights76], 'undoing 0082 takes its routine, and changes only those two');
    await migrateDown(db, { steps: 1 }); // 0081: two more tools that need no key, and what can't be undone asks each time
    const at80 = await routines(db);
    const FOUR = [...BOT_TOOLS_ROUTINES, ...MAY_STAND_ROUTINES].map((name) => name.replaceAll(', ', ','));
    assert.ok(FOUR.every((name) => /discord\.archie-look-up|act_for_good/.test(at81[name][0]) && !/discord\.archie-look-up|act_for_good/.test(at80[name][0]) && at81[name][1] === at80[name][1]));
    assert.deepEqual([{ ...at80, ...Object.fromEntries(FOUR.map((name) => [name, at81[name]])) }, await rights(db)], [at81, rights76], 'undoing 0081 changes only those four routines');
    await migrateDown(db, { steps: 1 }); // 0080: whose bots have no limit, one routine
    const at79 = await routines(db);
    const { 'bots_unlimited(uuid)': unlimited, ...before80 } = at80;
    assert.ok(unlimited);
    assert.deepEqual([at79, await rights(db)], [before80, rights76], 'undoing 0080 takes its routine, and changes nothing else');
    await migrateDown(db, { steps: 1 }); // 0079: rules, one routine, and Allow counts those again as well
    const at77 = await routines(db);
    const { 'rule_fire(uuid,text,integer,text,jsonb,text,boolean)': fire, ...before79 } = at79;
    assert.ok(fire);
    assert.deepEqual([{ ...before79, [PRESS]: at77[PRESS] }, await rights(db)], [at77, rights76], 'undoing 0079 takes its routine, and changes only the press');
    assert.deepEqual([at79[PRESS][0].replace(/ {6}ok := ok AND \(NOT a\.changes->'add' @> '\[\{"kind": "rule"[^]*?'rule'\)\);\n/, ''), at79[PRESS][1]], at77[PRESS], 'which only counts again');
    assert.notEqual(at79[PRESS][0], at77[PRESS][0]);
    await migrateDown(db, { steps: 1 }); // 0078: whether a bot searches the web, a column under the rights there are
    assert.deepEqual([await routines(db), await rights(db)], [at77, rights76], 'undoing 0078 changes no routine and no right');
    await migrateDown(db, { steps: 1 });
    const with76 = await routines(db);
    assert.deepEqual([{ ...at77, [PRESS]: with76[PRESS] }, await rights(db)], [with76, rights76], 'undoing 0077 changes only the press');
    assert.deepEqual([at77[PRESS][0].replace(/ {6}-- The count was right when the card was made[^]*?'event'\)\);\n/, ''), at77[PRESS][1]], with76[PRESS], 'which only counts again');
    assert.notEqual(at77[PRESS][0], with76[PRESS][0]);
    await migrateDown(db, { steps: 1 }); // 0076: web pages are one more tool that needs no key
    const at75 = await routines(db);
    const rights74 = await rights(db);
    const TOOLS = BOT_TOOLS_ROUTINES.map((name) => name.replaceAll(', ', ','));
    assert.ok(TOOLS.every((name) => with76[name][0].includes('pages.archie-look-up') && !at75[name][0].includes('pages.archie-look-up') && with76[name][1] === at75[name][1]));
    assert.deepEqual([{ ...at75, ...Object.fromEntries(TOOLS.map((name) => [name, with76[name]])) }, await rights(db)], [with76, rights76], 'undoing 0076 changes only the two routines of the tools');
    await migrateDown(db, { steps: 1 }); // 0075: searching what was said
    const { 'bot_talk_search(uuid,text[])': searching, ...at74 } = at75;
    assert.ok(searching);
    assert.deepEqual([await routines(db), await rights(db)], [at74, rights74], 'undoing 0075 takes only its routine');
    await migrateDown(db, { steps: 1 }); // 0074: what a bot may do without asking, its five routines and rights
    const { 'standing_shape(jsonb,text[])': shape, 'tool_approval_always(uuid,uuid,text,text,text,text,integer)': always, 'use_standing_approval(uuid,uuid,uuid,uuid,uuid,text,text,text,text)': use,
      'standing_goes(uuid,uuid,uuid,uuid,uuid,uuid,text,timestamp with time zone,timestamp with time zone)': goes, 'sweep_standing_approvals()': sweeps, ...at73 } = at74;
    const rights72 = await rights(db);
    assert.ok(shape && always && use && goes && sweeps);
    assert.deepEqual([await routines(db), rights72], [at73, rights74.filter((r) => !r.name.startsWith('standing_approvals'))], 'undoing 0074 takes only what it gave');
    assert.ok(rights74.length > rights72.length);
    await migrateDown(db, { steps: 1 }); // 0073: trying a schedule once
    const { 'asked_changes_practice(uuid,uuid,text,text,text,text,text)': practice, ...rest73 } = at73;
    assert.ok(practice);
    const press72 = (await routines(db))[PRESS];
    assert.deepEqual([at73[PRESS][0].replace(/ {2}-- The owner first and then the card[^]*?FOR NO KEY UPDATE;\n/, ''), at73[PRESS][1]], press72, 'the press of 0073 only locks the owner first');
    assert.notEqual(at73[PRESS][0], press72[0]);
    const at68 = { ...rest73, [PRESS]: press72 };
    assert.deepEqual([await routines(db), await rights(db)], [at68, rights72], 'undoing 0073 takes its routine and that lock, and nothing else');
    await migrateDown(db, { steps: 1 }); // 0072: the links of bots, which only web may read
    const rights71 = rights72.filter((r) => r.name !== 'hooks');
    assert.ok(rights71.length < rights72.length);
    assert.deepEqual([await routines(db), await rights(db)], [at68, rights71], 'undoing 0072 takes only what it gave');
    await migrateDown(db, { steps: 1 }); // 0071 is a column of users, which the gateway may read
    const rights70 = rights71.filter((r) => r.name !== 'users.paused_at');
    assert.equal(rights70.length, rights71.length - 1);
    assert.deepEqual([await routines(db), await rights(db)], [at68, rights70], 'undoing 0071 takes only that');
    await migrateDown(db, { steps: 1 }); // 0070 is three columns of triggers: no routine and no right of its own
    assert.deepEqual([await routines(db), await rights(db)], [at68, rights70], 'undoing 0070 leaves both');
    const rights68 = rights70.filter((r) => !/^digest/.test(r.name));
    await migrateDown(db, { steps: 1 }); // 0069: the digest's three tables and their rights
    assert.ok(rights70.length > rights68.length);
    assert.deepEqual([await routines(db), await rights(db)], [at68, rights68], 'undoing 0069 takes only what it gave');
    await migrateDown(db, { steps: 1 }); // 0068: a table and a routine
    const { 'reminder_press(text,text,text,uuid,text)': reminded, ...newest } = at68;
    assert.ok(reminded);
    const rights65 = rights68.filter((r) => !r.name.startsWith('reminder_cards'));
    assert.deepEqual([await routines(db), await rights(db)], [newest, rights65], 'undoing 0068 takes only what it gave');
    assert.ok(rights68.length > rights65.length);
    await migrateDown(db, { steps: 1 }); // 0067 is a column of page_messages, and the routine that takes its text away
    const { 'page_texts_sweep()': texts, ...at65 } = newest;
    assert.ok(texts);
    assert.deepEqual([await routines(db), await rights(db)], [at65, rights65], 'undoing 0067 takes only that');
    await migrateDown(db, { steps: 1 }); // 0066 is one column of runs
    assert.deepEqual([await routines(db), await rights(db)], [at65, rights65], 'undoing 0066 leaves both');
    await migrateDown(db, { steps: 1 }); // 0065: the shared folders: two tables, a column of users, and the end of a deletion looks at that too
    const rights63 = await rights(db);
    const at64 = await routines(db);
    const FINISH = 'account_deletion_finish(uuid,uuid,uuid)';
    assert.ok(at65[FINISH][0].includes('shared_disk_id') && !at64[FINISH][0].includes('shared_disk_id'));
    assert.equal(at64[FINISH][1], at65[FINISH][1]);
    assert.deepEqual([{ ...at64, [FINISH]: null }, rights63], [{ ...at65, [FINISH]: null }, rights65.filter((r) => !/^shared_folder|^users\.shared_disk_id/.test(r.name))], 'undoing 0065 takes only what it gave');
    assert.ok(rights65.length > rights63.length);
    await migrateDown(db, { steps: 1 }); // 0064: columns of bots and runs, and one routine
    const { 'bot_hand_off(uuid,uuid,uuid,jsonb,integer)': handOff, ...at63 } = at64;
    assert.ok(handOff);
    assert.deepEqual([await routines(db), await rights(db)], [at63, rights63], 'undoing 0064 takes only its routine');
    await migrateDown(db, { steps: 1 }); // 0063 is two columns of usage_events: no routine and no right of its own
    assert.deepEqual([await routines(db), await rights(db)], [at63, rights63], 'undoing 0063 leaves both');
    await migrateDown(db, { steps: 1 });
    const { 'tool_approval_open(uuid,uuid,text,text,text,text,text)': editing, 'tool_approval_change(uuid,uuid,text,text,text,text,jsonb)': edited, ...at61 } = at63;
    assert.ok(editing && edited);
    assert.deepEqual([await routines(db), await rights(db)], [at61, rights63], 'undoing 0062 takes only its two routines');
    await migrateDown(db, { steps: 1 });
    const [at60, rights60] = [await routines(db), await rights(db)];
    const { 'page_files_sweep()': fileSweep, 'page_files_size()': fileSize, 'page_inbox_take()': take61, 'page_messages_sweep()': sweep61, ...others } = at61;
    assert.ok(fileSweep && fileSize && take61[0].includes('m.files') && !at60['page_inbox_take()'][0].includes('files') && sweep61[0].includes('runs') && !at60['page_messages_sweep()'][0].includes('runs'));
    assert.deepEqual([{ ...at60, 'page_inbox_take()': null, 'page_messages_sweep()': null }, at60['page_inbox_take()'][1], at60['page_messages_sweep()'][1]], [{ ...others, 'page_inbox_take()': null, 'page_messages_sweep()': null }, take61[1], sweep61[1]], 'undoing 0061 takes its sweep, and the files out of what the gateway takes in');
    assert.deepEqual(rights60, rights63.filter((r) => !r.name.startsWith('page_files')), 'and only its table\'s rights');
    await migrateDown(db, { steps: 1 }); // 0060: the phones, their two routines and rights
    const { 'push_targets(uuid)': targets, 'push_gone(uuid)': gone, ...at59 } = at60;
    const rights59 = await rights(db);
    assert.ok(targets && gone);
    assert.deepEqual([await routines(db), rights59], [at59, rights60.filter((r) => !/^push_/.test(r.name))], 'undoing 0060 takes only what it gave');
    assert.ok(rights60.length > rights59.length);
    await migrateDown(db, { steps: 1 }); // 0059 is a column of page_messages and its trigger: no routine a service calls and no right of its own
    assert.deepEqual([await routines(db), await rights(db)], [at59, rights59], 'undoing 0059 leaves both');
    await migrateDown(db, { steps: 1 }); // 0058 is a column of runs: no routine and no right of its own
    assert.deepEqual([await routines(db), await rights(db)], [at59, rights59], 'undoing 0058 leaves both');
    await migrateDown(db, { steps: 1 });
    const all = await routines(db);
    const changed = Object.keys(at59).filter((name) => JSON.stringify(at59[name]) !== JSON.stringify(all[name])).sort();
    assert.deepEqual(changed, ACCOUNTS_ROUTINES.map((name) => name.replaceAll(', ', ',')).sort(), 'undoing 0057 changes only its own routines');
    const file29now = await rights(db);
    assert.deepEqual(rights59.filter((r) => !file29now.some((x) => JSON.stringify(x) === JSON.stringify(r))), [], 'and takes no right on a table');
    await migrateDown(db, { steps: 1 }); // 0056 is three columns of bots: no routine and no right of its own
    assert.deepEqual(await routines(db), all);
    await migrateDown(db, { steps: 1 });
    const { 'page_inbox_take()': take, 'page_messages_sweep()': sweep, ...at54 } = all;
    assert.ok(take && sweep);
    assert.deepEqual(await routines(db), at54, 'undoing 0055 takes only its two routines');
    await migrateDown(db, { steps: 1 });
    const at53 = await routines(db);
    const may53 = at53[MAY];
    assert.ok(all[MAY][0].includes("= 'web'") && !may53[0].includes("= 'web'"), 'undoing 0054 takes archie\'s own page out');
    assert.deepEqual([{ ...at53, [MAY]: null }, may53[1]], [{ ...at54, [MAY]: null }, all[MAY][1]], 'and changes nothing else');
    await migrateUp(db);
    assert.deepEqual(await routines(db), at102);
    const { 'bot_tools(uuid,uuid)': tools, 'bot_tools_set(uuid,uuid,boolean,jsonb)': toolsSet, ...at51now } = at54;
    const at51 = { ...at51now, [MAY]: may53 };
    const { 'bot_switches(uuid,uuid)': shown, 'bot_switches_set(uuid,uuid,jsonb)': set, ...latest50 } = at51;
    const { 'people_owner(text)': owner50, ...latest } = latest50;
    assert.ok(tools && toolsSet && shown && set && owner50);
    const rebuild = async (sql) => { await db.exec(`DROP FUNCTION ${Object.keys(await routines(db)).join(', ')}`); await db.exec(sql); return routines(db); };
    const unlimitedSql = readFileSync(new URL('../../packages/db/migrations/0080_owner_bots.up.sql', import.meta.url), 'utf8');
    const quiet93 = readFileSync('packages/db/migrations/0093_quiet_new.up.sql', 'utf8');
    const quietThere = quiet93.slice(quiet93.indexOf('CREATE OR REPLACE FUNCTION quiet_there'), quiet93.indexOf('CREATE OR REPLACE FUNCTION quiet_forget'));
    const limits97 = readFileSync('packages/db/migrations/0097_channel_limits.up.sql', 'utf8');
    const onlyThere = limits97.slice(limits97.indexOf('CREATE FUNCTION only_there'), limits97.indexOf('-- As in 0039,'));
    const grantLive = limits97.slice(limits97.indexOf('CREATE OR REPLACE FUNCTION guest_grant_live'), limits97.indexOf('-- As in 0090.'));
    assert.deepEqual(await rebuild(`${runtimeRoutinesSql()}\n${quietThere}\n${onlyThere}\n${toolNotesSql().slice(toolNotesSql().indexOf('-- What the private card says'))}\n${slackNotesSql().slice(slackNotesSql().indexOf('-- The answer on that'))}\n${askedNotesSql().slice(askedNotesSql().indexOf('-- What the private card says'))}\n${stillNotesSql()}\n${toolApprovalPressSql()}\n${peopleSql().slice(peopleSql().indexOf('CREATE FUNCTION'))}\n${guestsSql().slice(guestsSql().indexOf('-- p_gen: the installation'))}\n${joinsSql().slice(joinsSql().indexOf('-- p_on: joining in'))}\n${slackAppRoutinesSql()}\n${slackChannelsSql().slice(slackChannelsSql().indexOf('-- p_on: answering'))}\n${slackGuestsSql().slice(slackGuestsSql().indexOf('-- p_gen: the installation'))}\n${slackJoinsSql().slice(slackJoinsSql().indexOf('-- p_on: joining in'))}\n${levelsSql().slice(levelsSql().indexOf('-- p_permission'))}\n${quietSql().slice(quietSql().indexOf('CREATE FUNCTION'))}\n${guestLinearSql().slice(guestLinearSql().indexOf('CREATE FUNCTION guest_grant_live'))}\n${talkSql().slice(talkSql().indexOf('CREATE FUNCTION'))}\n${talkPageSql()}\n${talkSearchSql()}\n${askedWakesSql().slice(askedWakesSql().indexOf('-- Put changes on record'))}\n${askedSettingsSql()}\n${askedPersonaSql()}\n${guestRemindersSql().slice(guestRemindersSql().indexOf('CREATE FUNCTION guest_reminder_set'), guestRemindersSql().indexOf('-- The rights'))}\n${peopleOwnerSql()}\n${botSwitchesSql()}\n${ownAppHoldSql()}\n${botToolsSql()}\n${placesSql().slice(placesSql().indexOf('-- May this person'))}\n${pageChatSql().slice(pageChatSql().indexOf('CREATE FUNCTION'), pageChatSql().indexOf('DO $grants$'))}\n${pageFilesSql().slice(pageFilesSql().indexOf('DROP FUNCTION'), pageFilesSql().indexOf('DO $grants$'))}\n${sentPagesSql().slice(sentPagesSql().indexOf('CREATE FUNCTION'), sentPagesSql().indexOf('DO $grants$'))}\n${accountsSql().slice(accountsSql().indexOf('-- Is this session'))}\n${editApprovalsSql().slice(editApprovalsSql().indexOf('-- What a request that still waits'))}\n${pushSql().slice(pushSql().indexOf('-- Where to send'), pushSql().indexOf('DO $grants$'))}\n${handOffsSql().slice(handOffsSql().indexOf('-- Queues a job'), handOffsSql().indexOf('DO $grants$'))}\n${reminderPressSql().slice(reminderPressSql().indexOf('-- A press'))}\n${standingSql().slice(standingSql().indexOf('-- What a call says'))}\n${mayStandSql({ replace: true })}\n${toolCardsSql().slice(toolCardsSql().indexOf('-- Makes the card'))}\n${askedPracticeSql().slice(askedPracticeSql().indexOf('-- That press'))}\n${rulesSql().slice(rulesSql().indexOf('-- A message fits a rule'))}\n${ruleAboutSql().slice(ruleAboutSql().indexOf('CREATE OR REPLACE'))}\n${ruleRemindSql().slice(ruleRemindSql().indexOf('-- The run p_run'))}\n${rulePassSql().slice(rulePassSql().indexOf('CREATE OR REPLACE FUNCTION rule_fire'))}\n${ruleFirstSql().slice(ruleFirstSql().indexOf('CREATE OR REPLACE'))}\n${ruleSkipsSql().slice(ruleSkipsSql().indexOf('CREATE OR REPLACE FUNCTION rule_fire'), ruleSkipsSql().lastIndexOf('DO $grants$'))}\n${worksAloneSql().slice(worksAloneSql().indexOf('CREATE FUNCTION'), worksAloneSql().lastIndexOf('DO $grants$'))}\n${suggestionsSql().slice(suggestionsSql().indexOf('-- The switch. Saving'), suggestionsSql().lastIndexOf('DO $grants$'))}\n${unlimitedSql}\n${slackAttachSql()}\n${askedCardsSql().slice(askedCardsSql().indexOf('-- Makes the card'))}\n${grantLive}\n${runtimeLayoutSql()}\n${sharedDeletionSql()}`), at102);
    await migrateDown(db, { steps: 47 });
    assert.deepEqual(await routines(db), all);
    const latestRights = await rights(db);
    await migrateDown(db, { steps: 1 });
    assert.deepEqual([await routines(db), await rights(db)], [all, latestRights], 'undoing 0056 leaves both');
    await migrateDown(db, { steps: 1 });
    const rights54 = latestRights.filter((r) => !/^page_(messages|inbox)\b|^page_(messages|inbox)_id_seq\b/.test(r.name));
    assert.ok(latestRights.length > rights54.length);
    assert.deepEqual([await routines(db), await rights(db)], [at54, rights54], 'undoing 0055 takes only what it gave');
    await migrateDown(db, { steps: 1 });
    assert.deepEqual([await routines(db), await rights(db)], [at53, rights54], 'undoing 0054 leaves the rights');
    await migrateDown(db, { steps: 1 });
    const rights52 = rights54.filter((r) => r.name.split('.')[0] !== 'bot_check_ins');
    assert.deepEqual([await routines(db), await rights(db)], [at53, rights52], 'undoing 0053 takes only its table');
    await migrateDown(db, { steps: 1 });
    assert.deepEqual([await routines(db), await rights(db)], [at51, rights52], 'undoing 0052 takes only its two routines');
    await migrateDown(db, { steps: 1 });
    assert.deepEqual([await routines(db), await rights(db)], [latest50, rights52], 'undoing 0051 takes only its two routines');
    await migrateDown(db, { steps: 1 });
    assert.deepEqual([await routines(db), await rights(db)], [latest, rights52], 'undoing 0050 takes only its routine');
    await migrateDown(db, { steps: 1 });
    const rights48 = await rights(db);
    const only = rights52.filter((r) => !rights48.some((x) => JSON.stringify(x) === JSON.stringify(r)));
    assert.deepEqual([await routines(db), rights52.length - rights48.length, only.length], [latest, 2, 2], 'undoing 0049 takes two rights');
    assert.ok(only.every((r) => /personality|greeting/.test(JSON.stringify(r)) && /archie_gateway/.test(JSON.stringify(r)) && /SELECT/.test(JSON.stringify(r))), JSON.stringify(only));
    await migrateDown(db, { steps: 1 });
    assert.deepEqual([await routines(db), await rights(db)], [latest, rights48], 'undoing 0048 takes only its column');
    await migrateDown(db, { steps: 1 });
    const rights46 = await rights(db);
    assert.deepEqual([await routines(db), rights46], [latest, rights48.filter((r) => r.name !== 'guest_days')], 'undoing 0047 takes only its table');
    await migrateDown(db, { steps: 1 });
    const { 'bot_talk_list(uuid,uuid)': list, 'bot_talk_remove(uuid,uuid,text,bigint)': remove, ...at45 } = latest;
    assert.ok(list && remove);
    assert.deepEqual([await routines(db), await rights(db)], [at45, rights46], 'undoing 0046 takes only its routines');
    await migrateDown(db, { steps: 1 });
    const [migratedTo, migratedRights] = [await routines(db), await rights(db)];
    assert.ok(!Object.keys(migratedTo).some((name) => name.includes('reminder')) && !migratedRights.some((r) => r.name.includes('reminder')), 'nothing of 0045 is left');
    await migrateDown(db, { steps: 1 });
    const at43 = await routines(db);
    assert.ok(migratedTo[Object.keys(at43).find((name) => name.startsWith('asked_changes_press('))][0].includes('display_name'), 'the press of 0044 saves a name');
    assert.ok(!Object.values(at43).some(([def]) => def.includes("'others'")), 'undoing it takes that out');
    await db.exec(up43);
    assert.deepEqual([await routines(db), await rights(db)], [at43, migratedRights], 'and leaves the routines and the rights of 0043');
    await migrateDown(db, { steps: 1 });
    const at42 = await routines(db);
    const press = Object.keys(at42).find((name) => name.startsWith('asked_changes_press('));
    assert.ok(migratedTo[press][0].includes('slack_app_joins') && !at42[press][0].includes('slack_app_joins'), 'undoing 0043 takes the settings out of the press');
    assert.deepEqual([{ ...at42, [press]: null }, at42[press][1], await rights(db)], [{ ...migratedTo, [press]: null }, migratedTo[press][1], migratedRights], 'and changes nothing else');
    await migrateDown(db, { steps: 1 }); // 0042 is a column of bots: no routine and no right of its own
    assert.deepEqual([await routines(db), await rights(db)], [at42, migratedRights], 'undoing 0042 changes neither');
    await migrateDown(db, { steps: 1 });
    const [at40, rights40] = [await routines(db), await rights(db)];
    assert.ok(!Object.keys(at40).some((name) => name.includes('asked_')) && !(await db.query("SELECT 1 FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relname LIKE 'asked%'")).rows.length, 'nothing of 0041 is left');
    await db.exec(file.slice(file.indexOf('DO $layout$')));
    assert.deepEqual([await routines(db), await rights(db)], [at40, rights40], 'undoing 0041 leaves the rights of 0040');
    await migrateDown(db, { steps: 1 });
    const [at39, rights39] = [await routines(db), await rights(db)];
    assert.ok(!Object.keys(at39).some((name) => name.includes('talk')) && !(await db.query("SELECT 1 FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relname LIKE 'talk%'")).rows.length, 'nothing of 0040 is left');
    await db.exec(file39.slice(file39.indexOf('DO $layout$')));
    assert.deepEqual([await routines(db), await rights(db)], [at39, rights39], 'undoing 0040 leaves the rights of 0039');
    await migrateDown(db, { steps: 1 });
    const [at38, rights38] = [await routines(db), await rights(db)];
    assert.ok(!Object.keys(at38).some((name) => name.includes('guest_grant')) && !(await db.query("SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND column_name = 'guest_id'")).rows.length, 'nothing of 0039 is left');
    await db.exec(file37.slice(file37.indexOf('DO $layout$')));
    assert.deepEqual([await routines(db), await rights(db)], [at38, rights38], 'undoing 0039 leaves the rights of 0037');
    await migrateDown(db, { steps: 1 }); // 0038 is a column of bots: no routine and no right of its own
    assert.deepEqual([await routines(db), await rights(db)], [at38, rights38], 'undoing 0038 changes neither');
    await migrateDown(db, { steps: 1 });
    const [at36, rights36] = [await routines(db), await rights(db)];
    assert.ok(!Object.keys(at36).some((name) => name.includes('quiet')) && !(await db.query("SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND column_name = 'why'")).rows.length, 'nothing of 0037 is left');
    await db.exec(file36.slice(file36.indexOf('DO $layout$')));
    assert.deepEqual([await routines(db), await rights(db)], [at36, rights36], 'undoing 0037 leaves the rights of 0036');
    await migrateDown(db, { steps: 1 });
    const [at35, rights35] = [await routines(db), await rights(db)];
    assert.ok(!Object.keys(at35).some((name) => name.includes('level')) && !(await db.query("SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND column_name LIKE '%\\_level'")).rows.length, 'nothing of 0036 is left');
    for (const sql of [joinsSql(), slackJoinsSql(), guestsSql(), slackGuestsSql()]) await db.exec(sql.slice(sql.lastIndexOf('CREATE FUNCTION')).replace('CREATE', 'CREATE OR REPLACE'));
    await db.exec(file35.slice(file35.indexOf('DO $layout$')));
    assert.deepEqual([await routines(db), await rights(db)], [at35, rights35], 'undoing 0036 leaves the ways in and the rights of 0035');
    await migrateDown(db, { steps: 1 });
    const [at34, rights34] = [await routines(db), await rights(db)];
    assert.ok(!Object.keys(at34).some((name) => /slack.*join/.test(name)) && !rights34.some((r) => r.name.includes('bot_slack_apps.joins')), 'nothing of 0035 is left');
    await db.exec(file34.slice(file34.indexOf('DO $layout$')));
    assert.deepEqual([await routines(db), await rights(db)], [at34, rights34], 'undoing 0035 leaves the rights of 0034');
    await migrateDown(db, { steps: 1 });
    const [at33, rights33] = [await routines(db), await rights(db)];
    assert.ok(!Object.keys(at33).some((name) => /slack.*guest/.test(name)) && !rights33.some((r) => r.name.includes('bot_slack_apps.guests')), 'nothing of 0034 is left');
    await db.exec(file33.slice(file33.indexOf('DO $layout$')));
    assert.deepEqual([await routines(db), await rights(db)], [at33, rights33], 'undoing 0034 leaves the rights of 0033');
    await migrateDown(db, { steps: 1 });
    const [at32, rights32] = [await routines(db), await rights(db)];
    assert.ok(!Object.keys(at32).some((name) => name.includes('channels')) && !rights32.some((r) => r.name.includes('bot_slack_apps.channels')), 'nothing of 0033 is left');
    await db.exec(file32.slice(file32.indexOf('DO $layout$')));
    assert.deepEqual([await routines(db), await rights(db)], [at32, rights32], 'undoing 0033 leaves the rights of 0032');
    await migrateDown(db, { steps: 1 });
    const [at31, rights31] = [await routines(db), await rights(db)];
    assert.ok(!Object.keys(at31).some((name) => name.includes('slack')) && !rights31.some((r) => r.name.includes('slack_apps') || r.name === 'slack_unlinks'), 'nothing of 0032 is left');
    assert.ok(!Object.values(at31).some(([def]) => def.includes('slack_apps') || def.includes('slack/')), 'nor in the routines it replaced');
    await db.exec(file31.slice(file31.indexOf('DO $layout$')));
    assert.deepEqual([await routines(db), await rights(db)], [at31, rights31], 'undoing 0032 leaves the rights of 0031');
    await migrateDown(db, { steps: 1 });
    const [at30, rights30] = [await routines(db), await rights(db)];
    assert.ok(!Object.keys(at30).some((name) => name.includes('join')) && !rights30.some((r) => r.name.includes('join')), 'nothing of 0031 is left');
    await db.exec(file30.slice(file30.indexOf('DO $layout$')));
    assert.deepEqual([await routines(db), await rights(db)], [at30, rights30], 'undoing 0031 leaves the rights of 0030');
    await migrateDown(db, { steps: 1 });
    const [at29, rights29] = [await routines(db), await rights(db)];
    assert.ok(!Object.keys(at29).some((name) => name.includes('guest')) && !rights29.some((r) => r.name.includes('guest')), 'nothing of 0030 is left');
    await db.exec(file29.slice(file29.indexOf('DO $layout$')));
    assert.deepEqual([await routines(db), await rights(db)], [at29, rights29], 'undoing 0030 leaves the rights of 0029');
    await migrateDown(db, { steps: later - 75 });
    const [at27, rights27] = [await routines(db), await rights(db)];
    assert.ok(rights27.some((r) => r.rolname === RUNTIME_ROLES.gateway && r.name === 'relay_grants' && r.may === 'SELECT'), 'the image before gets back the reads it had');
    await db.exec(file27.slice(file27.indexOf('DO $layout$')));
    assert.deepEqual([await routines(db), await rights(db)], [at27, rights27], 'undoing 0028 leaves the rights of 0027');
    await migrateDown(db, { steps: 1 });
    assert.deepEqual(await guards(), [], 'the old image writes the chores itself again');
    const [at26, rights26] = [await routines(db), await rights(db)];
    assert.ok(rights26.some((r) => r.rolname === RUNTIME_ROLES.worker && r.name === 'users' && r.may === 'DELETE'), 'the old image gets back what it had');
    const layout26 = readFileSync('packages/db/migrations/0026_discord_unlink_fence.up.sql', 'utf8');
    await db.exec(layout26.slice(layout26.indexOf('DO $layout$')));
    assert.deepEqual([await routines(db), await rights(db)], [at26, rights26], 'undoing 0027 leaves the rights of 0026');
    await migrateDown(db, { steps: 1 });
    const undone = await routines(db);
    const before = readFileSync('packages/db/migrations/0025_runtime_roles.up.sql', 'utf8');
    assert.deepEqual(await rebuild(before.slice(before.indexOf('CREATE FUNCTION'))), undone);
    await migrateUp(db);
    assert.deepEqual(await routines(db), at102);
    assert.deepEqual(await rights(db), rights102);
    assert.deepEqual(await guards(), guarded);
  } finally { await db.close(); }
});

/** table -> the columns of it a role can really read, however it got the right (its own, PUBLIC's, a column's or the table's). */
const readable = async (db, role) => {
  const { rows } = await db.query(`SELECT c.relname AS t, array_agg(a.attname::text ORDER BY a.attname) FILTER (WHERE has_column_privilege($1, c.oid, a.attnum, 'SELECT')) AS cols, count(*)::int AS n
    FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f') GROUP BY 1`, [role]);
  return Object.fromEntries(rows.filter((r) => r.cols).map((r) => [r.t, r.cols.length === r.n ? '*' : r.cols]));
};
// '*' above when it can read every column there is.
const named = async (db) => Object.fromEntries(await Promise.all(Object.entries(GATEWAY_READS).map(async ([t, cols]) => {
  const { rows } = await db.query('SELECT attname::text AS c FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped', [t]);
  return [t, cols.length === rows.length ? '*' : [...cols].sort()];
})));

test('the gateway reads the tables and columns on its list and nothing else; a new table or column is not readable, whatever new tables would be given', async () => {
  const db = await migrated();
  const role = RUNTIME_ROLES.gateway;
  try {
    assert.deepEqual(await readable(db, role), await named(db));
    // Said here, not read from the list under test.
    for (const table of ['tool_approvals', 'relay_grants', 'connections', 'bot_connections', 'connection_secrets', 'discord_secrets', 'discord_unlinks', 'gateway_copy_ack', 'web_sessions', 'oauth_states', 'usage_events', 'chores', 'schema_migrations',
      ...(await db.query("SELECT relname FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relkind = 'r' AND relname LIKE 'slack\\_managed\\_%'")).rows.map((r) => r.relname)]) {
      await denied(as(db, 'gateway', (tx) => tx.query(`SELECT count(*) FROM ${table}`)));
    }
    for (const [table, column] of [['connect_links', 'token_hash'], ['connect_links', 'external_user_id'], ['runs', 'event'], ['runs', 'error'], ['users', 'display_name'], ['users', 'profile_disk_id'], ['bot_discord_apps', 'app_name'], ['bots', 'home_channel']]) {
      await db.query(`SELECT ${column} FROM ${table}`); // it exists
      await denied(as(db, 'gateway', (tx) => tx.query(`SELECT ${column} FROM ${table}`)));
    }
    await db.exec("CREATE TABLE brand_new (id int, secret text); INSERT INTO brand_new VALUES (1, 'x')");
    for (const table of Object.keys(GATEWAY_READS)) { // a column that comes later, on every table of the list
      await db.exec(`ALTER TABLE ${table} ADD COLUMN brand_new text`);
      await denied(as(db, 'gateway', (tx) => tx.query(`SELECT brand_new FROM ${table}`)), table);
      await denied(as(db, 'gateway', (tx) => tx.query(`SELECT * FROM ${table}`)), table);
    }
    // Schedules are still made and changed, by a routine that names its columns.
    const { user, bot } = await owner(db);
    const store = createTriggerStore(asService(db, 'gateway'));
    const made = await store.create(user, bot, 'schedule', { when: 'every 3h', prompt: 'look' });
    assert.equal((await store.pause(user, 'schedule', made.id)).enabled, false);
    assert.equal((await store.resume(user, 'schedule', made.id)).enabled, true);
    assert.equal(await store.remove(user, 'schedule', made.id), true);
    await denied(as(db, 'gateway', (tx) => tx.query('SELECT id FROM brand_new')));
    // Stop marks a run, and says no more than whether there was one.
    await db.query("INSERT INTO runs (user_id, bot_id, trigger_kind, event, reply_to) VALUES ($1, $2, 'message', '{}', '{\"surface\":\"slack\",\"workspaceId\":\"T1\",\"channelId\":\"D1\"}')", [user, bot]);
    for (const service of ['gateway', 'web']) {
      assert.equal(await askStop(asService(db, service), { userId: user, botId: bot, at: { surface: 'slack', workspaceId: 'T1', channelId: 'D2' } }), false);
      assert.equal(await askStop(asService(db, service), { userId: user, botId: bot, at: { surface: 'slack', workspaceId: 'T1', channelId: 'D1' } }), true);
    }
    await denied(as(db, 'gateway', (tx) => tx.query('SELECT stop_asked_at FROM runs')));

    // A database where everything was open: the wide reads of before, a right of PUBLIC, one on a column, and defaults for tables to come.
    await db.exec(`GRANT SELECT ON ALL TABLES IN SCHEMA ${db.schema} TO ${role}; GRANT SELECT ON brand_new TO PUBLIC; GRANT SELECT (token_hash) ON connect_links TO ${role};
      ALTER DEFAULT PRIVILEGES IN SCHEMA ${db.schema} GRANT SELECT ON TABLES TO ${role}, PUBLIC`);
    await db.exec('CREATE TABLE opened (id int)');
    await as(db, 'gateway', (tx) => tx.query('SELECT id FROM opened'));
    await applyRuntimeLayout(db);
    await db.exec('CREATE TABLE newer (id int)');
    assert.deepEqual(await readable(db, role), await named(db));
  } finally { await db.close(); }
});

test('undoing 0028 gives the gateway its earlier reads back, and doing it again ends them', async () => {
  const db = await migrated();
  const role = RUNTIME_ROLES.gateway;
  try {
    const wakes = async () => (await db.query("SELECT prosrc FROM pg_proc WHERE proname = 'change_wake_trigger' AND pronamespace = current_schema()::regnamespace")).rows[0].prosrc;
    const first = readFileSync(new URL('../../packages/db/migrations/0006_wakes.up.sql', import.meta.url), 'utf8');
    const [now, routine] = [await readable(db, role), await wakes()];
    assert.doesNotMatch(routine, /\.\*|RETURNING \*|ROWTYPE/);
    await migrateDown(db, { steps: (await listMigrations()).filter((m) => m.version >= '0028').length });
    const before = await readable(db, role);
    assert.equal(before.tool_approvals, '*');
    assert.equal(before.web_sessions, undefined);
    assert.ok(first.includes(await wakes()), 'the wake routine is the one of 0006 again');
    await migrateUp(db);
    assert.equal(await wakes(), routine);
    assert.deepEqual(await readable(db, role), now);
  } finally { await db.close(); }
});

test('the gateway decides an approval only by the owner\'s press on its card, and can neither read nor write one', async () => {
  const db = await migrated();
  try {
    const { user, bot } = await owner(db);
    const one = async (sql, params) => (await db.query(sql, params)).rows[0];
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', 'U1')", [user]);
    const dm = await one("INSERT INTO owner_dms (user_id, surface, workspace_id, external_user_id, channel_id, app) VALUES ($1, 'slack', 'T1', 'U1', 'D1', 'A1') RETURNING verif", [user]);
    const run = await one("INSERT INTO runs (user_id, bot_id, trigger_kind, event) VALUES ($1, $2, 'message', '{}') RETURNING id", [user, bot]);
    const conn = await one("INSERT INTO connections (user_id, provider, secret_ref, url, name, host, auth) VALUES ($1, 'mcp:x', 'r', 'https://x.example', 'x', 'x.example', 'none') RETURNING id", [user]);
    const asked = await one(`INSERT INTO tool_approvals (user_id, bot_id, run_id, connection_id, tool, args_json, digest, expires_at, card_surface, card_workspace, card_actor, card_dm, card_ref)
      VALUES ($1, $2, $3, $4, 't', '{"private":1}', 'd', now() + interval '1 hour', 'slack', 'T1', 'U1', $5, '{"channelId":"D1","messageId":"M1"}') RETURNING id`, [user, bot, run.id, conn.id, dm.verif]);
    const approvals = createApprovals({ db: asService(db, 'gateway') });
    const press = { userId: user, id: asked.id, yes: true, message: { channelId: 'D1', messageId: 'M1' }, surface: 'slack', workspaceId: 'T1', actor: 'U1' };
    for (const wrong of [{ userId: crypto.randomUUID() }, { actor: 'U2' }, { workspaceId: 'T2' }, { surface: 'discord' }, { message: { channelId: 'D1', messageId: 'M2' } }, { message: { channelId: 'D2', messageId: 'M1' } }, { message: null }]) {
      assert.equal(await approvals.decide({ ...press, ...wrong }), null, JSON.stringify(wrong));
    }
    const status = async () => (await one('SELECT status FROM tool_approvals WHERE id = $1', [asked.id])).status;
    await db.query('UPDATE owner_dms SET verif = gen_random_uuid()');
    assert.equal(await approvals.decide(press), 'over', 'the direct message is not the one the card went to any more');
    assert.equal(await status(), 'pending');
    await db.query('UPDATE owner_dms SET verif = $1', [dm.verif]);
    for (const sql of ["UPDATE tool_approvals SET status = 'approved'", 'UPDATE relay_grants SET revoked_at = now()', 'SELECT args_json FROM tool_approvals', 'SELECT id FROM relay_grants']) await denied(as(db, 'gateway', (tx) => tx.query(sql)));
    assert.equal(await approvals.decide(press), 'approved');
    assert.equal(await approvals.decide({ ...press, yes: false }), 'approved', 'the first answer counts');
    assert.equal(await status(), 'approved');
    for (const service of ['web', 'worker']) await denied(createApprovals({ db: asService(db, service) }).decide(press));
  } finally { await db.close(); }
});

test('only its owner, on the card that waits, says not to ask again; the rule covers what the database works out, and a call goes by it only as it was made', async () => {
  const db = await migrated();
  try {
    const { user, bot } = await owner(db);
    const one = async (sql, params) => (await db.query(sql, params)).rows[0];
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', 'U1')", [user]);
    const dm = await one("INSERT INTO owner_dms (user_id, surface, workspace_id, external_user_id, channel_id, app) VALUES ($1, 'slack', 'T1', 'U1', 'D1', 'A1') RETURNING verif", [user]);
    const conn = await one("INSERT INTO connections (user_id, provider, secret_ref, url, name, host, auth) VALUES ($1, 'mcp:x', 'r', 'https://mcp.linear.app/mcp', 'x', 'mcp.linear.app', 'none') RETURNING id, conn_gen", [user]);
    const access = await one('INSERT INTO bot_connections (bot_id, connection_id, user_id) VALUES ($1, $2, $3) RETURNING access_gen', [bot, conn.id, user]);
    const TO = { surface: 'slack', workspaceId: 'T1', channelId: 'D1', private: true };
    await db.query('DROP INDEX runs_one_running_per_bot_idx'); // here several go on side by side
    const newRun = async (to = TO, kind = 'message') => {
      const run = await one("INSERT INTO runs (user_id, bot_id, trigger_kind, event, reply_to, status, claim_id, lease_until) VALUES ($1, $2, $3, '{}', $4, 'running', gen_random_uuid(), now() + interval '1 hour') RETURNING id, claim_id", [user, bot, kind, JSON.stringify(to)]);
      const grant = await one(`INSERT INTO relay_grants (user_id, bot_id, run_id, connection_id, token_hash, url, access_gen, conn_gen, expires_at, secret_ref, claim_id) VALUES ($1, $2, $3, $4, $5, 'https://mcp.linear.app/mcp', $6, $7, now() + interval '1 hour', 'r', $8) RETURNING id`,
        [user, bot, run.id, conn.id, crypto.randomUUID(), access.access_gen, conn.conn_gen, run.claim_id]);
      return { run: run.id, grant: grant.id };
    };
    const args = { title: 'Old', team: 'T', description: 'x' };
    const shown = { name: 'x', host: 'mcp.linear.app', url: 'https://mcp.linear.app/mcp' };
    const card = async (at, more = args, tool = 'save_issue', on = shown) => (await one(`INSERT INTO tool_approvals (user_id, bot_id, run_id, connection_id, grant_id, tool, args_json, digest, expires_at, card_surface, card_workspace, card_actor, card_dm, card_ref, shown)
      VALUES ($1, $2, $3, $4, $5, $8, $6, 'd', now() + interval '1 hour', 'slack', 'T1', 'U1', $7, '{"channelId":"D1","messageId":"M1"}', $9) RETURNING id`, [user, bot, at.run, conn.id, at.grant, JSON.stringify(more), dm.verif, tool, JSON.stringify(on)])).id;
    const web = asService(db, 'web');
    const gateway = asService(db, 'gateway');
    const use = async (at, more, { service = web, tool = 'save_issue' } = {}) => (await service.query('SELECT use_standing_approval($1, $2, $3, $4, $5, $6, $7, $8, $9) AS id', [user, bot, at.run, conn.id, at.grant, tool, JSON.stringify(more), 'd', JSON.stringify(shown)])).rows[0].id;
    const status = async (id) => (await one('SELECT status FROM tool_approvals WHERE id = $1', [id])).status;
    const rules = async () => (await db.query('SELECT * FROM standing_approvals ORDER BY created_at')).rows;

    const at = await newRun();
    const id = await card(at);
    const who = { userId: user, id, surface: 'slack', workspaceId: 'T1', actor: 'U1' };
    const yes = { covers: 'words', forDays: '30' };
    assert.equal(await use(at, args), null, 'nothing is on by itself');
    assert.equal((await openStanding(gateway, { ...who, message: { channelId: 'D1', messageId: 'M1' } })).covers, 'words');
    assert.equal(await openStanding(gateway, { ...who, message: { channelId: 'D1', messageId: 'M2' } }), null);
    for (const wrong of [{ userId: crypto.randomUUID() }, { id: crypto.randomUUID() }, { actor: 'U2' }, { workspaceId: 'T2' }, { surface: 'discord' }]) assert.equal(await standFor(gateway, { ...who, ...wrong }, yes), null, JSON.stringify(wrong));
    for (const wrong of [{ covers: 'reading' }, { covers: 'same' }, { forDays: '31' }, { forDays: '365' }, { forDays: '0' }]) assert.equal(await standFor(gateway, who, { ...yes, ...wrong }), null, JSON.stringify(wrong));
    for (const [what, to, kind] of [['a channel', { ...TO, private: false, externalUserId: 'U1' }], ['a reminder in a channel', { ...TO, private: undefined, externalUserId: 'U1' }, 'schedule'], ['another kind of run', TO, 'guest'], ['nowhere', {}]]) {
      const there = await newRun(to, kind).catch((err) => { assert.equal(err.code, '23514', what); return null; }); // a kind that isn't there at all
      if (there) assert.equal(await standFor(gateway, { ...who, id: await card(there) }, yes), null, what);
    }
    await denied(standFor(asService(db, 'worker'), who, yes));
    // The card still waits, but what it is for is over: the relay would not send it, so no rule comes of it either.
    const OVER = { 'the grant ran out': ['UPDATE relay_grants SET expires_at = $2 WHERE id = $1', 'grant'], 'the lease ran out': ['UPDATE runs SET lease_until = $2 WHERE id = $1', 'run'],
      'another worker took the run': ['UPDATE runs SET claim_id = gen_random_uuid(), lease_until = $2 WHERE id = $1', 'run', 1], 'the run is over': ["UPDATE runs SET status = 'succeeded', finished_at = $2 WHERE id = $1", 'run'],
      'the grant was taken back': ['UPDATE relay_grants SET revoked_at = $2 WHERE id = $1', 'grant'], 'another sign-in': ["UPDATE relay_grants SET secret_ref = 'other', expires_at = $2 WHERE id = $1", 'grant', 1] };
    for (const [what, [sql, which, hours = 0]] of Object.entries(OVER)) {
      const gone = await newRun();
      const waits = await card(gone);
      await db.query(sql, [gone[which], new Date(Date.now() + (hours ? 3600_000 : -1000))]);
      assert.equal(await standFor(gateway, { ...who, id: waits }, yes), null, what);
      assert.equal(await status(waits), 'pending', what);
    }
    assert.deepEqual([await rules(), await status(id)], [[], 'pending']);

    assert.equal(await standFor(gateway, who, yes), 'made');
    assert.equal(await status(id), 'approved', 'the one that waits is allowed with it');
    assert.equal(await standFor(gateway, who, yes), null, 'one card, one answer');
    const [rule] = await rules();
    assert.deepEqual([rule.tool, rule.covers, rule.args, rule.used_total], ['save_issue', 'words', { title: null, team: 'T', description: null }, 0]);
    assert.ok(Math.abs(rule.expires_at - Date.now() - 30 * 86400_000) < 60_000);

    // Nobody but the routines writes one.
    const insert = 'INSERT INTO standing_approvals (user_id, bot_id, connection_id, access_gen, conn_gen, url, tool, covers, expires_at) SELECT user_id, bot_id, connection_id, access_gen, conn_gen, url, tool, covers, expires_at FROM standing_approvals';
    for (const service of ['gateway', 'web', 'worker']) {
      await denied(asService(db, service).query(insert));
      await denied(asService(db, service).query("UPDATE standing_approvals SET expires_at = now() + interval '9 years'"));
    }
    for (const service of ['gateway', 'worker']) {
      await denied(asService(db, service).query('SELECT id FROM standing_approvals'));
      await denied(asService(db, service).query('DELETE FROM standing_approvals'));
      await denied(use(at, args, { service: asService(db, service) }));
    }

    for (const [what, bad] of Object.entries({
      'another team': { ...args, team: 'U' }, 'one value more': { ...args, n: 1 }, 'one less': { title: 'Old', team: 'T' }, 'no text in a text field': { ...args, title: { a: 1 } }, 'nothing in it': { ...args, title: null }, 'a list': [args],
    })) assert.equal(await use(at, bad), null, what);
    assert.equal(await use(at, args, { tool: 'save_comment' }), null, 'another call');
    const other = await newRun({ ...TO, private: false });
    assert.equal(await use(other, args), null, 'others can read the answer');
    assert.equal(await use({ run: other.run, grant: at.grant }, args), null, 'the grant of another run');
    assert.equal((await rules())[0].used_total, 0, 'and none of these counts');

    await clearOfMidnight(db);
    const went = await use(at, { ...args, title: 'New', description: 'other' });
    const row = await one('SELECT * FROM tool_approvals WHERE id = $1', [went]);
    assert.deepEqual([row.status, row.rule_id, row.card_ref, JSON.parse(row.args_json).title], ['approved', rule.id, null, 'New']);
    for (let i = 1; i < STANDING.day; i += 1) assert.ok(await use(at, args));
    assert.equal(await use(at, args), null, 'often enough for a day');
    // The same rule again lasts longer, and does not start the day over.
    assert.equal(await standFor(gateway, { ...who, id: await card(at) }, { ...yes, forDays: '7' }), 'made');
    assert.equal((await rules()).length, 1);
    assert.equal(await use(at, args), null);
    await db.query('UPDATE standing_approvals SET used_on = used_on - 1');
    assert.ok(await use(at, args), 'the next day');
    assert.deepEqual((await rules()).map((r) => [r.used_today, r.used_total]), [[1, STANDING.day + 1]]);

    // The day is the clock's once the locks are held, not the day the transaction began; and the count never goes back a day.
    await db.query('BEGIN');
    const { began } = await one('SELECT now() AS began, pg_sleep(0.1)');
    const waited = await one('SELECT use_standing_approval($1, $2, $3, $4, $5, $6, $7, $8, $9) AS id', [user, bot, at.run, conn.id, at.grant, 'save_issue', JSON.stringify(args), 'd', JSON.stringify(shown)]);
    const counted = await one('SELECT a.created_at, a.created_at = s.last_used_at AS same FROM tool_approvals a JOIN standing_approvals s ON s.id = a.rule_id WHERE a.id = $1', [waited.id]);
    await db.query('COMMIT');
    assert.ok(counted.created_at - began >= 90, 'the time after the wait');
    assert.equal(counted.same, true, 'one time for the count and the row');
    await db.query('UPDATE standing_approvals SET used_on = used_on + 1');
    const ahead = await rules();
    assert.equal(await use(at, args), null, 'counted on a later day already');
    assert.deepEqual(await rules(), ahead);
    await db.query('UPDATE standing_approvals SET used_on = used_on - 1');

    // It ends by itself.
    await db.query("UPDATE standing_approvals SET expires_at = now() - interval '1 second'");
    assert.equal(await use(at, args), null, 'its days are over');
    // The worker clears those away as itself, and only those; it is what the tool cards step runs.
    const kept = await rules();
    await db.query("INSERT INTO standing_approvals (user_id, bot_id, connection_id, access_gen, conn_gen, url, tool, covers, args, expires_at) SELECT user_id, bot_id, connection_id, access_gen, conn_gen, url, 'other', 'same', '{}', now() + interval '1 day' FROM standing_approvals");
    for (const service of ['web', 'gateway']) await denied(asService(db, service).query('SELECT sweep_standing_approvals()'));
    await createApprovals({ db: asService(db, 'worker') }).sweep();
    assert.deepEqual((await rules()).map((r) => r.tool), ['other']);
    await db.query('DELETE FROM standing_approvals');
    await db.query('INSERT INTO standing_approvals SELECT * FROM jsonb_populate_record(NULL::standing_approvals, $1)', [JSON.stringify(kept[0])]);
    await db.query("UPDATE standing_approvals SET expires_at = now() + interval '1 day'");
    await db.exec('ALTER TABLE connections DISABLE TRIGGER connections_gen'); // each on its own
    for (const [what, set] of [['signed in to again', 'conn_gen = conn_gen + 1'], ['another address', "url = 'https://mcp.linear.app/other'"], ['taken off', 'taken_off_at = now()']]) {
      const was = await one('SELECT conn_gen, url FROM connections WHERE id = $1', [conn.id]);
      await db.query(`UPDATE connections SET ${set} WHERE id = $1`, [conn.id]);
      assert.equal(await use(await newRun(), args), null, what);
      await db.query('UPDATE connections SET conn_gen = $2, url = $3, taken_off_at = NULL WHERE id = $1', [conn.id, was.conn_gen, was.url]);
    }
    assert.ok(await use(await newRun(), args), 'as it was');
    await db.exec('ALTER TABLE connections ENABLE TRIGGER connections_gen');
    await db.query('DELETE FROM bot_connections WHERE bot_id = $1', [bot]);
    const again = await one('INSERT INTO bot_connections (bot_id, connection_id, user_id) VALUES ($1, $2, $3) RETURNING access_gen', [bot, conn.id, user]);
    assert.notEqual(String(again.access_gen), String(access.access_gen));
    access.access_gen = again.access_gen;
    assert.equal(await use(await newRun(), args), null, 'taken from the bot and given back');

    // What only reads, whatever it asks for; and a tool nobody listed the fields of: only the same call.
    await db.query("UPDATE connections SET url = 'https://mcp.linear.app/other' WHERE id = $1", [conn.id]);
    conn.conn_gen = (await one("UPDATE connections SET url = 'https://mcp.linear.app/mcp' WHERE id = $1 RETURNING conn_gen", [conn.id])).conn_gen;
    await db.query('UPDATE standing_approvals SET access_gen = $1', [access.access_gen]);
    assert.equal(await use(await newRun(), args), null, 'moved, and moved back');
    const fresh = await newRun();
    assert.equal(await standFor(gateway, { ...who, id: await card(fresh, { q: 1, w: 'a' }, 'do_it') }, { covers: 'same', forDays: '1' }), 'made');
    assert.ok(await use(fresh, { w: 'a', q: 1 }, { tool: 'do_it' }));
    assert.equal(await use(fresh, { q: 1, w: 'b' }, { tool: 'do_it' }), null);
    await db.query("UPDATE connections SET host = 'mcp.notion.com' WHERE id = $1", [conn.id]);
    assert.equal((await one('SELECT conn_gen FROM connections WHERE id = $1', [conn.id])).conn_gen, conn.conn_gen);
    assert.equal(await standFor(gateway, { ...who, id: await card(fresh, { query: 'a' }, 'notion-search') }, { covers: 'reading', forDays: '1' }), 'made');
    assert.ok(await use(fresh, { query: 'b', more: [1] }, { tool: 'notion-search' }));
    // Not more of them than fit on a page.
    await db.query("INSERT INTO standing_approvals (user_id, bot_id, connection_id, access_gen, conn_gen, url, tool, covers, args, expires_at) SELECT user_id, bot_id, connection_id, access_gen, conn_gen, url, 't' || n, 'same', '{}', expires_at FROM standing_approvals, generate_series(1, $1) n WHERE tool = 'do_it'", [STANDING.bot]);
    const late = await card(fresh, { q: 2 }, 'do_it');
    assert.equal(await standFor(gateway, { ...who, id: late }, { covers: 'same', forDays: '1' }), 'many');
    assert.equal(await status(late), 'pending');
  } finally { await db.close(); }
});

test('the text of a request is changed only by its owner, where its card is, while it waits; it ends, and what comes in its place differs in nothing else', async () => {
  const db = await migrated();
  try {
    const { user, bot } = await owner(db);
    const one = async (sql, params) => (await db.query(sql, params)).rows[0];
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', 'U1')", [user]);
    const dm = await one("INSERT INTO owner_dms (user_id, surface, workspace_id, external_user_id, channel_id, app) VALUES ($1, 'slack', 'T1', 'U1', 'D1', 'A1') RETURNING verif", [user]);
    const run = await one("INSERT INTO runs (user_id, bot_id, trigger_kind, event) VALUES ($1, $2, 'message', '{}') RETURNING id", [user, bot]);
    const conn = await one("INSERT INTO connections (user_id, provider, secret_ref, url, name, host, auth) VALUES ($1, 'mcp:x', 'r', 'https://mcp.linear.app/mcp', 'x', 'mcp.linear.app', 'none') RETURNING id", [user]);
    const args = { title: 'Old', n: 1, description: 5, to: [{ name: 'Sam' }], cc: 'Sam' };
    const asked = await one(`INSERT INTO tool_approvals (user_id, bot_id, run_id, connection_id, tool, args_json, digest, expires_at, card_surface, card_workspace, card_actor, card_dm, card_ref, shown)
      VALUES ($1, $2, $3, $4, 'save_issue', $6, 'd', now() + interval '1 hour', 'slack', 'T1', 'U1', $5, '{"channelId":"D1","messageId":"M1"}', '{"name":"x","host":"mcp.linear.app","url":"https://mcp.linear.app/mcp"}') RETURNING id`, [user, bot, run.id, conn.id, dm.verif, JSON.stringify(args)]);
    const who = { userId: user, id: asked.id, surface: 'slack', workspaceId: 'T1', actor: 'U1' };
    const message = { channelId: 'D1', messageId: 'M1' };
    const others = [{ userId: crypto.randomUUID() }, { id: crypto.randomUUID() }, { actor: 'U2' }, { workspaceId: 'T2' }, { surface: 'discord' }];
    const gateway = asService(db, 'gateway');
    for (const wrong of [...others, { message: { channelId: 'D1', messageId: 'M2' } }, { message: { channelId: 'D2', messageId: 'M1' } }, { message: null }]) assert.equal(await openCall(gateway, { ...who, message, ...wrong }), null, JSON.stringify(wrong));
    for (const service of ['gateway', 'web']) assert.deepEqual((await openCall(asService(db, service), { ...who, message })).args, args);
    const to = (path, value, whole) => ({ changes: [{ path, value }], args: whole });
    const good = to(['title'], 'New', { ...args, title: 'New' });
    for (const wrong of others) assert.equal(await changeCall(gateway, { ...who, ...wrong }, good), false, JSON.stringify(wrong));
    for (const [what, bad] of Object.entries({
      'more than it says': to(['title'], 'New', { ...args, title: 'New', n: 2 }),
      'nothing': to(['title'], 'Old', args),
      'no text there': to(['description'], '2', { ...args, description: '2' }),
      'a new name': to(['body'], 'Kim', { ...args, body: 'Kim' }),
      'whom it is for': to(['cc'], 'Kim', { ...args, cc: 'Kim' }),
      'further in': to(['to', '0', 'name'], 'Kim', { ...args, to: [{ name: 'Kim' }] }),
      'a whole part': to(['to'], 'Kim', { ...args, to: 'Kim' }),
      'no text put there': to(['title'], { a: 1 }, { ...args, title: { a: 1 } }),
      'the whole request': to([], 'Kim', 'Kim'),
    })) assert.equal(await changeCall(gateway, who, bad), false, what);
    const at = (url) => db.query("UPDATE connections SET url = $2, provider = CASE WHEN $2::text IS NULL THEN 'x' ELSE 'mcp:x' END WHERE id = $1", [conn.id, url]);
    for (const url of ['https://x.example/mcp', 'https://mcp.linear.app/other', 'https://mcp.linear.app/mcp/', 'https://mcp.linear.app:8443/mcp', '', null]) {
      await at(url);
      assert.equal(await changeCall(gateway, who, good), false, `${url}: the database goes by the whole address the call would go to`);
    }
    await at('https://mcp.linear.app/mcp');
    await db.query('UPDATE owner_dms SET verif = gen_random_uuid()');
    assert.deepEqual([await openCall(gateway, who), await changeCall(gateway, who, good)], [null, false], 'the direct message is not the one the card went to any more');
    await db.query('UPDATE owner_dms SET verif = $1', [dm.verif]);
    await db.query('UPDATE users SET deleting_at = now()');
    assert.deepEqual([await openCall(gateway, who), await changeCall(gateway, who, good)], [null, false], 'an account that is being deleted');
    await db.query('UPDATE users SET deleting_at = NULL');
    await denied(changeCall(asService(db, 'worker'), who, good));
    await denied(openCall(asService(db, 'worker'), who));
    const row = (id) => one('SELECT * FROM tool_approvals WHERE id = $1', [id]);
    const before = await row(asked.id);
    assert.equal(before.status, 'pending');
    assert.equal(await changeCall(asService(db, 'web'), who, good), true);
    const old = await row(asked.id);
    assert.deepEqual([old.status, old.args_json], ['cancelled', '']);
    const next = await row(old.changed_to);
    assert.equal(next.args_json, JSON.stringify(good.args));
    assert.equal(next.digest, createHash('sha256').update(`save_issue\n${next.args_json}`).digest('hex'), 'as the relay counts it');
    assert.deepEqual([next.status, next.card_ref, next.card_surface, next.decided_at, next.changed_to], ['pending', null, null, null, null], 'it needs a card and a yes of its own');
    for (const k of ['user_id', 'bot_id', 'run_id', 'guest_id', 'connection_id', 'grant_id', 'tool', 'expires_at', 'shown']) assert.deepEqual(next[k], before[k], k);
    assert.equal(await createApprovals({ db: gateway }).decide({ ...who, yes: true, message }), 'over', 'the old card allows nothing');
    assert.deepEqual([await openCall(gateway, who), await changeCall(gateway, who, good)], [null, false], 'and it is changed once');
    await db.query('DELETE FROM tool_approvals WHERE id = $1', [next.id]);
    await db.query("UPDATE tool_approvals SET status = 'pending', args_json = $2, expires_at = now() - interval '1 second' WHERE id = $1", [asked.id, before.args_json]);
    assert.deepEqual([await openCall(gateway, who), await changeCall(gateway, who, good)], [null, false], 'too late');
  } finally { await db.close(); }
});

test('every declared write is a real grant, and every grant is declared', async () => {
  const db = await migrated();
  try {
    for (const [service, tables] of Object.entries(RUNTIME_WRITES)) {
      const { rows } = await db.query(`SELECT c.relname FROM pg_class c WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r'
        AND (has_table_privilege($1, c.oid, 'INSERT') OR has_table_privilege($1, c.oid, 'DELETE') OR has_any_column_privilege($1, c.oid, 'UPDATE')) ORDER BY 1`, [RUNTIME_ROLES[service]]);
      assert.deepEqual(rows.map((r) => r.relname), [...tables].sort(), `${service}: the writes it has are the writes it declares`);
    }
  } finally { await db.close(); }
});

test('the programs have no right on the Discord own-app tables to write, nor its generation sequence; the routines do the writing', async () => {
  const db = await migrated();
  try {
    for (const service of Object.keys(RUNTIME_ROLES)) {
      for (const privilege of ['USAGE', 'UPDATE']) assert.equal((await db.query("SELECT has_sequence_privilege($1, 'discord_app_generation', $2) AS ok", [RUNTIME_ROLES[service], privilege])).rows[0].ok, false, `${service} ${privilege} discord_app_generation`);
      for (const table of ['bot_discord_apps', 'discord_secrets', 'discord_unlinks']) {
        for (const privilege of ['INSERT', 'DELETE']) assert.equal((await db.query('SELECT has_table_privilege($1, $2::regclass, $3) AS ok', [RUNTIME_ROLES[service], table, privilege])).rows[0].ok, false, `${service} ${privilege} ${table}`);
        assert.equal((await db.query("SELECT has_any_column_privilege($1, $2::regclass, 'UPDATE') AS ok", [RUNTIME_ROLES[service], table])).rows[0].ok, false, `${service} UPDATE ${table}`);
      }
    }
    for (const [signature, services] of Object.entries(RUNTIME_ROUTINES)) {
      for (const service of Object.keys(RUNTIME_ROLES)) {
        const { rows } = await db.query('SELECT has_function_privilege($1, $2::regprocedure, \'EXECUTE\') AS ok', [RUNTIME_ROLES[service], signature]);
        assert.equal(rows[0].ok, services.includes(service), `${service} execute ${signature}`);
      }
      const { rows } = await db.query("SELECT has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS pub, p.prosecdef, p.proconfig FROM pg_proc p WHERE p.oid = $1::regprocedure", [signature]);
      assert.equal(rows[0].pub, false, `PUBLIC cannot execute ${signature}`);
      assert.equal(rows[0].prosecdef, true);
      assert.ok(rows[0].proconfig?.some((c) => /^search_path=pg_catalog, .*pg_temp$/.test(c)), `${signature} pins its search path`);
    }
  } finally { await db.close(); }
});

/** Run fn with every statement under one program's role, as that program would. */
const as = (db, service, fn) => db.transaction(async (tx) => { await tx.query(`SET LOCAL ROLE ${RUNTIME_ROLES[service]}`); return fn(tx); });
/** Until another connection waits for a lock in this routine. */
async function blocked(db, routine) {
  for (let i = 0; i < 100; i += 1) {
    if ((await db.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1 AND pid <> pg_backend_pid()", [`%${routine}%`])).rows.length) return;
    await new Promise((done) => { setTimeout(done, 50); });
  }
  assert.fail(`${routine} did not wait`);
}
const denied = (promise) => assert.rejects(promise, { code: '42501' });

async function owner(db, name = 'u') {
  const user = crypto.randomUUID(); const bot = crypto.randomUUID();
  await db.query('INSERT INTO users (id, display_name) VALUES ($1, $2)', [user, name]);
  await db.query('INSERT INTO bots (id, user_id, name) VALUES ($1, $2, $3)', [bot, user, 'b']);
  return { user, bot };
}
const discord = (db) => ({
  // unlinks: the count the save read when it began (now, unless given)
  reserve: async (o, app = '111', unlinks = null) => {
    const began = unlinks ?? (await db.query('SELECT n FROM discord_unlinks WHERE bot_id = $1', [o.bot])).rows[0]?.n ?? 0;
    return (await as(db, 'web', (tx) => tx.query('SELECT gen, ref FROM discord_secret_reserve($1, $2, $3, $4)', [o.user, o.bot, app, began]))).rows[0];
  },
  attach: (o, gen, app = '111') => as(db, 'web', (tx) => tx.query("SELECT discord_app_attach($1, $2, $3, $4, 'App', false, $5) AS n", [o.bot, o.user, app, `9${app}`, gen])).then((r) => r.rows[0].n),
  state: async (ref) => (await db.query('SELECT state FROM discord_secrets WHERE ref = $1', [ref])).rows[0]?.state,
});

test('the Discord routines, as the web program: reserve, attach, rotate, drop, sweep', async () => {
  const db = await migrated();
  try {
    const o = await owner(db); const { reserve, attach, state } = discord(db);
    const one = await reserve(o);
    assert.equal(one.ref, tokenName({ userId: o.user, botId: o.bot, appId: '111', gen: one.gen }), 'the name the database builds is the name the vault uses');
    assert.equal(await attach(o, one.gen), 1, 'first attach');
    assert.equal(await state(one.ref), 'active');
    const two = await reserve(o);
    assert.ok(two.gen > one.gen);
    assert.equal(await attach(o, two.gen), 1, 'rotation');
    assert.equal(await attach(o, two.gen), 0, 'a reservation is used once');
    assert.equal(await state(one.ref), 'retired'); assert.equal(await state(two.ref), 'active');
    await as(db, 'web', (tx) => tx.query('SELECT discord_bot_unlink($1, $2)', [o.user, o.bot]));
    const { rows: [app] } = await db.query('SELECT status, version FROM bot_discord_apps WHERE bot_id = $1', [o.bot]);
    assert.equal(app.status, 'disabled'); assert.ok(app.version > two.gen);
    const { rows: closed } = await as(db, 'web', (tx) => tx.query('SELECT ref FROM discord_secrets_close($1, 0)', [o.user]));
    assert.deepEqual(closed.map((r) => r.ref).sort(), [one.ref, two.ref].sort());
    await as(db, 'web', (tx) => tx.query('SELECT discord_secrets_finish($1, $2::text[])', [o.user, closed.map((r) => r.ref)]));
    assert.equal(Number((await db.query('SELECT count(*) AS n FROM discord_secrets')).rows[0].n), 0);
    assert.equal(Number((await db.query('SELECT count(*) AS n FROM bot_discord_apps')).rows[0].n), 0);
  } finally { await db.close(); }
});

test('the Discord routines refuse anything that does not belong together: another owner, bot, app or generation', async () => {
  const db = await migrated();
  try {
    const a = await owner(db, 'a'); const b = await owner(db, 'b'); const { reserve, attach, state } = discord(db);
    assert.equal(await reserve({ user: a.user, bot: b.bot }), undefined, 'no reservation for another owner\'s bot');
    const mine = await reserve(a); const theirs = await reserve(b, '222');
    assert.equal(await attach(a, mine.gen + 1000), 0, 'a generation nobody reserved');
    assert.equal(await attach(a, mine.gen, '333'), 0, 'another app than the one reserved');
    assert.equal(await attach(a, theirs.gen, '222'), 0, 'another owner\'s reservation');
    assert.equal(await attach({ user: a.user, bot: b.bot }, theirs.gen, '222'), 0, 'another owner\'s bot');
    assert.equal(Number((await db.query('SELECT count(*) AS n FROM bot_discord_apps')).rows[0].n), 0);
    await as(db, 'web', (tx) => tx.query('SELECT discord_secret_abandon($1, $2)', [a.user, theirs.ref]));
    assert.equal(await state(theirs.ref), 'pending', 'one owner cannot abandon another\'s');
    assert.equal(await attach(b, theirs.gen, '222'), 1);
    await as(db, 'web', (tx) => tx.query('SELECT discord_secret_abandon($1, $2)', [b.user, theirs.ref]));
    assert.equal(await state(theirs.ref), 'active', 'a token in use cannot be abandoned');
    await as(db, 'web', (tx) => tx.query('SELECT discord_secrets_finish($1, $2::text[])', [b.user, [theirs.ref]]));
    assert.equal(await state(theirs.ref), 'active', 'nor deleted before it is closed');
    await db.query('UPDATE discord_secrets SET closed = true WHERE ref = $1', [theirs.ref]);
    await as(db, 'web', (tx) => tx.query('SELECT discord_secrets_finish($1, $2::text[])', [a.user, [theirs.ref]]));
    assert.equal(await state(theirs.ref), 'active', 'nor deleted in another owner\'s name');
    await db.query('UPDATE users SET deleting_at = now() WHERE id = $1', [a.user]);
    assert.equal(await reserve(a), undefined, 'no reservation for an account that is going');
    assert.equal(await attach(a, mine.gen), 0, 'nor an attach');
  } finally { await db.close(); }
});

test('a reservation replaces only the generation it was made for: the database remembers it, the caller has no say', async () => {
  const db = await migrated();
  try {
    const { reserve, attach, state } = discord(db);
    const version = async (o) => (await db.query('SELECT version, status FROM bot_discord_apps WHERE bot_id = $1', [o.bot])).rows[0];
    const a = await owner(db, 'a');
    const [first, second] = [await reserve(a), await reserve(a)]; // both saw no app
    assert.equal(await attach(a, first.gen), 1);
    assert.equal(await attach(a, second.gen), 0, 'the later first install lost: there is an app now');
    const [third, fourth] = [await reserve(a), await reserve(a)]; // both saw the first
    assert.equal(await attach(a, third.gen), 1);
    assert.equal(await attach(a, fourth.gen), 0, 'the later rotation lost: another token replaced the one it saw');
    assert.equal(await state(third.ref), 'active');
    assert.deepEqual(await version(a), { version: third.gen, status: 'ok' });
  } finally { await db.close(); }
});

test('the image before 0026 still works on the migrated database: its save, its unlink, and an unlink during its save', async () => {
  const db = await migrated();
  try {
    const o = await owner(db); const { attach } = discord(db);
    // What that image runs (apps/web/src/discord-apps.js at 6671e4c), as the web program.
    const reserve = async () => (await as(db, 'web', (tx) => tx.query('SELECT gen, ref FROM discord_secret_reserve($1, $2, $3)', [o.user, o.bot, '111']))).rows[0];
    const drop = () => as(db, 'web', (tx) => tx.query('SELECT discord_bot_unlink($1, $2)', [o.user, o.bot]));
    assert.equal(await attach(o, (await reserve()).gen), 1, 'first app');
    assert.equal(await attach(o, (await reserve()).gen), 1, 'a new token');
    await drop();
    assert.equal(await attach(o, (await reserve()).gen), 1, 'after an unlink');
    const late = await reserve();
    await drop();
    assert.equal(await attach(o, late.gen), 0, 'an unlink after the reservation ends the save');
    const other = await owner(db, 'other');
    assert.equal((await as(db, 'web', (tx) => tx.query('SELECT gen FROM discord_secret_reserve($1, $2, $3)', [o.user, other.bot, '111']))).rows.length, 0, 'another owner\'s bot');
    for (const service of ['web', 'worker', 'gateway']) {
      await denied(as(db, service, (tx) => tx.query('UPDATE discord_unlinks SET n = 0')));
      await denied(as(db, service, (tx) => tx.query('INSERT INTO discord_unlinks (bot_id, n) VALUES ($1, 5)', [other.bot])));
      await denied(as(db, service, (tx) => tx.query('DELETE FROM discord_unlinks')));
    }
  } finally { await db.close(); }
});

for (const [order, name] of [['clean-up first', 'the unlinked row is gone'], ['attach first', 'the unlinked row is still there']]) {
  test(`a save that reserves while an unlink is waiting for an attach does not come back after the unlink (${name})`, { skip: !process.env.TEST_DATABASE_URL && 'needs TEST_DATABASE_URL (a real server)', timeout: 30_000 }, async () => {
    const db = await migrated();
    try {
      const o = await owner(db); const { reserve, attach } = discord(db);
      const first = await reserve(o);
      let dropped; let second;
      await db.transaction(async (tx) => {
        assert.equal((await tx.query("SELECT discord_app_attach($1, $2, '111', '9111', 'App', false, $3) AS n", [o.bot, o.user, first.gen])).rows[0].n, 1);
        dropped = as(db, 'web', (other) => other.query('SELECT discord_bot_unlink($1, $2)', [o.user, o.bot])); dropped.catch(() => {});
        await blocked(db, 'discord_bot_unlink');
        second = await reserve(o);
        assert.ok(second, 'the unlink has not happened yet, so the reservation is given');
      });
      await dropped;
      const cleanUp = () => as(db, 'web', (tx) => tx.query('SELECT discord_secrets_finish($1, $2::text[])', [o.user, []]));
      if (order === 'clean-up first') await cleanUp();
      assert.equal(await attach(o, second.gen), 0);
      await cleanUp();
      assert.equal((await db.query('SELECT 1 FROM bot_discord_apps')).rows.length, 0, 'the unlink is done and no app is linked');
      const fresh = await reserve(o);
      assert.equal(await attach(o, fresh.gen), 1, 'a save that begins after the unlink works');
    } finally { await db.close(); }
  });
}

test('an attach that meets an unlink under way waits for it and then does nothing; an unlink that is undone changes nothing', { skip: !process.env.TEST_DATABASE_URL && 'needs TEST_DATABASE_URL (a real server)', timeout: 30_000 }, async () => {
  const db = await migrated();
  try {
    const { reserve, attach } = discord(db);
    for (const [undo, expected] of [[false, 0], [true, 1]]) {
      const o = await owner(db); const app = undo ? '222' : '111'; const slot = await reserve(o, app);
      let attached;
      const unlink = db.transaction(async (tx) => {
        await tx.query('SELECT discord_bot_unlink($1, $2)', [o.user, o.bot]);
        attached = attach(o, slot.gen, app); attached.catch(() => {});
        await blocked(db, 'discord_app_attach');
        if (undo) throw new Error('undone');
      });
      if (undo) await assert.rejects(unlink, /undone/); else await unlink;
      assert.equal(await attached, expected);
    }
  } finally { await db.close(); }
});

test('the gateway reports on an app only for the generation it runs, and cannot touch the owner\'s consent', async () => {
  const db = await migrated();
  try {
    const o = await owner(db); const { reserve, attach } = discord(db);
    const { gen } = await reserve(o); await attach(o, gen);
    const gateway = (sql, params) => as(db, 'gateway', (tx) => tx.query(sql, params)).then((r) => r.rows);
    const row = async () => (await db.query('SELECT status, told, synced_name, synced_avatar, sync_note FROM bot_discord_apps')).rows[0];
    const fresh = await row();
    for (const g of [gen - 1, gen + 1]) {
      assert.deepEqual(await gateway('SELECT discord_app_mark_broken($1, $2) AS user_id', [o.bot, g]), []);
      assert.deepEqual(await gateway('SELECT discord_app_mark_told($1, $2) AS user_id', [o.bot, g]), []);
      await gateway("SELECT discord_app_synced_name($1, $2, 'n')", [o.bot, g]);
      await gateway("SELECT discord_app_synced_avatar($1, $2, 'p')", [o.bot, g]);
      await gateway("SELECT discord_app_sync_note($1, $2, 'failed')", [o.bot, g]);
    }
    assert.deepEqual(await row(), fresh, 'another generation changes nothing');
    await gateway("SELECT discord_app_synced_name($1, $2, 'n')", [o.bot, gen]);
    await gateway("SELECT discord_app_synced_avatar($1, $2, 'p')", [o.bot, gen]);
    await gateway("SELECT discord_app_sync_note($1, $2, 'failed')", [o.bot, gen]);
    for (const routine of ['discord_app_mark_broken', 'discord_app_mark_told']) {
      assert.deepEqual(await gateway(`SELECT ${routine}($1, $2) AS user_id`, [o.bot, gen]), [{ user_id: o.user }]);
      assert.deepEqual(await gateway(`SELECT ${routine}($1, $2) AS user_id`, [o.bot, gen]), [], 'once');
    }
    assert.deepEqual(await row(), { status: 'broken', told: true, synced_name: 'n', synced_avatar: 'p', sync_note: 'failed' });
    for (const column of ['sync_profile', 'app_name', 'is_public', 'status', 'version']) await denied(gateway(`UPDATE bot_discord_apps SET ${column} = ${column}`));
    await denied(gateway('SELECT discord_app_sync_profile($1, $2, true)', [o.user, o.bot]));
  } finally { await db.close(); }
});

test('rights a program needs beyond its obvious writes: the owner lock, sign-in links, approvals pruning, bots from chat, revoked tools', async () => {
  const db = await migrated();
  try {
    const o = await owner(db);
    await as(db, 'gateway', async (tx) => {
      assert.equal((await tx.query('SELECT id FROM users WHERE id = $1 AND deleting_at IS NULL FOR NO KEY UPDATE', [o.user])).rows.length, 1);
      assert.match(await createConnectLink(tx, { origin: 'https://a.test', surface: 'discord', externalUserId: '1' }), /#connect=/);
    });
    for (const column of ['id', 'plan', 'deleting_at', 'sandbox_id']) await denied(as(db, 'gateway', (tx) => tx.query(`UPDATE users SET ${column} = ${column}`)));
    await as(db, 'worker', (tx) => tx.query("DELETE FROM tool_approvals WHERE created_at < now() - interval '7 days'"));
    // Found by running the programs' own tests with every statement tried under its role: the worker's sign-in links, bots made
    // from chat, and revoked tools cleared when a sandbox starts.
    await as(db, 'worker', async (tx) => {
      assert.match(await createConnectLink(tx, { origin: 'https://a.test', surface: 'discord', externalUserId: '2' }), /#connect=/);
      await tx.query("INSERT INTO bots (user_id, name) VALUES ($1, 'chatmade')", [o.user]);
      await tx.query("DELETE FROM connections WHERE user_id = $1 AND status = 'revoked'", [o.user]);
    });
  } finally { await db.close(); }
});

test('the login check, on real logins: only the issued login of the service, with its rights in effect and nothing of its own', { skip: !process.env.TEST_DATABASE_URL && 'needs TEST_DATABASE_URL (a real server)', timeout: 90_000 }, async () => {
  const db = await migrated();
  const url = new URL(process.env.TEST_DATABASE_URL);
  const names = [];
  const make = async (grant, more) => {
    const name = `rt_check_${crypto.randomUUID().slice(0, 8)}`; names.push(name);
    await db.query(`CREATE ROLE ${name} LOGIN PASSWORD 'x'`);
    await db.query(`GRANT ${RUNTIME_ROLES.web} TO ${name}${grant}`);
    if (more) await db.exec(more(name));
    return name;
  };
  const open = (name, login = name) => { url.username = name; url.password = 'x'; return connectRuntime(url.toString(), { service: 'web', login, max: 1, connectTimeoutMs: 10_000 }); };
  const no = { code: 'DB_RUNTIME_LOGIN' };
  try {
    const good = await make('');
    const c = await open(good);
    try {
      await requireRuntimeLogin(c, 'web', good);
      await assert.rejects(requireRuntimeLogin(c, 'web', `${good}x`), no);
      // A right gained while running is caught at the next new connection.
      await db.query(`GRANT SELECT ON ${db.schema}.users TO ${good}`);
      await db.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1', [good]);
      await assert.rejects(async () => { for (let i = 0; i < 20; i += 1) { await c.query('SELECT 1').catch((err) => { if (err.code === no.code) throw err; }); await new Promise((done) => { setTimeout(done, 250); }); } }, no);
    } finally { await c.close(); }
    await assert.rejects(open(await make(''), good), no, 'another login of the same service');
    await assert.rejects(open(await make(' WITH INHERIT FALSE')), no, 'a membership whose rights are not in effect');
    await assert.rejects(open(await make('', (n) => `GRANT ${RUNTIME_ROLES.worker} TO ${n}`)), no, 'a second role');
    await assert.rejects(open(await make('', (n) => `ALTER ROLE ${n} CREATEDB`)), no, 'an elevated attribute');
    await assert.rejects(open(await make('', (n) => `CREATE SCHEMA ${n} AUTHORIZATION ${n}`)), no, 'a schema of its own');
    await assert.rejects(open(await make('', (n) => `GRANT UPDATE (plan) ON ${db.schema}.users TO ${n}`)), no, 'a column right of its own');
    await assert.rejects(open(await make('', (n) => `GRANT EXECUTE ON FUNCTION ${db.schema}.discord_apps_drop(uuid, uuid) TO ${n}`)), no, 'a routine of its own');
  } finally {
    for (const name of names) { await db.query(`DROP OWNED BY ${name}`).catch(() => {}); await db.query(`DROP ROLE IF EXISTS ${name}`).catch(() => {}); }
    await db.close();
  }
});

test('the only routines with the owner\'s rights that a program can execute are those given to one, after the migrations and after a restore', async () => {
  const db = await migrated();
  try {
    const open = async () => (await db.query(`SELECT DISTINCT p.oid::regprocedure::text AS name FROM pg_proc p, unnest($1::text[]) r(role)
      WHERE p.pronamespace = current_schema()::regnamespace AND p.prosecdef AND has_function_privilege(r.role, p.oid, 'EXECUTE') ORDER BY 1`, [Object.values(RUNTIME_ROLES)])).rows.map((r) => r.name.replaceAll(' ', ''));
    const given = Object.entries(RUNTIME_ROUTINES).filter(([, services]) => services.length).map(([name]) => name.replaceAll(' ', '')).sort();
    assert.deepEqual((await open()).sort(), given);
    // A restore brings a routine back with the right every new one has: PUBLIC may execute it.
    const { rows: [{ s }] } = await db.query('SELECT quote_ident(current_schema()) AS s');
    const managed = async () => (await db.query("SELECT p.oid::regprocedure::text AS name, p.proacl::text AS acl FROM pg_proc p WHERE p.pronamespace = current_schema()::regnamespace AND p.proname LIKE 'slack\\_managed\\_%' ORDER BY 1")).rows;
    const before = await managed();
    await applyRuntimeLayout(db);
    assert.deepEqual(await managed(), before, 'without a restore the managed Slack routines keep the rights they have');
    await db.exec(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${s} TO PUBLIC`);
    for (const name of ['users_deletion_names()', 'slack_managed_begin(uuid)']) assert.ok((await open()).includes(name), `control: the restore opened ${name}`);
    await applyRuntimeLayout(db);
    assert.deepEqual((await open()).sort(), given);
    assert.deepEqual(await managed(), before, 'and the managed Slack roles keep theirs');
  } finally { await db.close(); }
});

test('a managed Slack routine that cannot be closed stops the start, instead of staying open behind a warning', async () => {
  const db = await migrated();
  const role = `rt_test_other_${Math.random().toString(16).slice(2, 8)}`;
  try {
    let sql; await applyRuntimeLayout({ exec: async (text) => { sql = text; } });
    const close = sql.slice(sql.indexOf('DO $managed$'));
    const { rows: [{ s }] } = await db.query('SELECT quote_ident(current_schema()) AS s');
    await db.exec(`CREATE ROLE ${role}; GRANT USAGE ON SCHEMA ${s} TO ${role}`);
    const run = () => db.transaction(async (tx) => { await tx.query(`SET LOCAL ROLE ${role}`); await tx.query(close); });
    await run(); // closed already: nothing to do, also for a login that does not own them
    await db.exec('GRANT EXECUTE ON FUNCTION slack_managed_begin(uuid) TO PUBLIC');
    await assert.rejects(run(), /stays open/);
  } finally { await db.exec(`DROP OWNED BY ${role}; DROP ROLE ${role}`).catch(() => {}); await db.close(); }
});

test('applyRuntimeLayout is safe to run twice and keeps the layout', async () => {
  const db = await migrated();
  try {
    await applyRuntimeLayout(db); await applyRuntimeLayout(db);
    const { rows } = await db.query('SELECT has_function_privilege($1, \'discord_bot_unlink(uuid, uuid)\'::regprocedure, \'EXECUTE\') AS ok', [RUNTIME_ROLES.web]);
    assert.equal(rows[0].ok, true);
    await assert.rejects(requireRuntimeLogin(db, 'web'), /isolated/);
    await assert.rejects(requireRuntimeLogin(db, 'nobody'), /unknown runtime service/);
  } finally { await db.close(); }
});
