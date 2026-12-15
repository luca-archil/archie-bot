// Step 2's done criterion: a fact remembered in run 1 is used in run 2. Each run gets a brand-new
// provider, so the only way the fact can get from run 1 to run 2 is the bot's disk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runBot, createScriptedProvider } from '@archie/runtime';
import { say, call, calls } from '../src/providers/scripted.js';
import { makeDisks, lastToolResults } from './helpers.js';

test('a fact remembered in run 1 is used in run 2', async () => {
  const { botDir, userDir } = await makeDisks();

  // Run 1: the user says something worth remembering; the model saves it the way the prompt asks.
  const run1Provider = createScriptedProvider([
    (input) => {
      assert.match(input.system, /nothing remembered yet/);
      assert.match(input.messages[0].content[0].text, /I'm vegetarian/);
      return calls(
        call('write_file', { path: '/mnt/archil/bot/memory/facts/diet.md', content: '---\nsource: chat\n---\nThe user is vegetarian.\n' }),
        call('write_file', { path: '/mnt/archil/bot/memory/index.md', content: '- diet: the user is vegetarian\n', mode: 'append' }),
      );
    },
    (input) => {
      assert.ok(lastToolResults(input).every((r) => !r.isError), 'both writes succeed');
      return say("Got it, I'll keep meals vegetarian.");
    },
  ]);
  const run1 = await runBot({ allowSharedFilesystem: true, botDir, userDir, provider: run1Provider, event: { kind: 'message', text: "I'm vegetarian, remember that." } });
  assert.equal(run1.status, 'succeeded');
  assert.equal(await readFile(path.join(botDir, 'memory', 'index.md'), 'utf8'), '- diet: the user is vegetarian\n');

  // Run 2: a new provider with no shared state. The index is in the system prompt from the start;
  // the model reads the fact file and uses it.
  const run2Provider = createScriptedProvider([
    (input) => {
      assert.match(input.system, /- diet: the user is vegetarian/, 'memory index is loaded into run 2');
      assert.equal(input.messages.length, 1, 'run 2 starts with only its own event');
      return calls(call('read_file', { path: '/mnt/archil/bot/memory/facts/diet.md' }));
    },
    (input) => {
      const [fact] = lastToolResults(input);
      assert.match(fact.content, /The user is vegetarian/);
      return say('How about a chickpea curry? (No meat, since you are vegetarian.)');
    },
  ]);
  const run2 = await runBot({ allowSharedFilesystem: true, botDir, userDir, provider: run2Provider, event: { kind: 'message', text: 'What should I cook tonight?' } });
  assert.equal(run2.status, 'succeeded');
  assert.match(run2.reply, /vegetarian/);
  assert.notEqual(run1.runId, run2.runId);
});

test('the shared user profile index is loaded, but the bot cannot write to it', async () => {
  const { botDir, userDir } = await makeDisks({ profile: '- name: Ada\n- timezone: Europe/Rome\n' });
  const provider = createScriptedProvider([
    (input) => {
      assert.match(input.system, /timezone: Europe\/Rome/);
      return calls(call('write_file', { path: '/mnt/archil/user/profile/index.md', content: 'hijacked' }));
    },
    (input) => {
      const [r] = lastToolResults(input);
      assert.equal(r.isError, true);
      assert.match(r.content, /read-only/);
      return say('ok');
    },
  ]);
  const result = await runBot({ allowSharedFilesystem: true, botDir, userDir, provider, event: { kind: 'message', text: 'hi' } });
  assert.equal(result.status, 'succeeded');
  assert.equal(await readFile(path.join(userDir, 'profile', 'index.md'), 'utf8'), '- name: Ada\n- timezone: Europe/Rome\n');
});
