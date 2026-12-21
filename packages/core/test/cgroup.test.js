import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cgroupFields } from '../src/cgroup.js';

const fake = (files) => ({ read: (p) => { if (p in files) return files[p]; throw new Error('ENOENT'); } });

test('cgroup line: path, memory and process numbers from the process\'s own cgroup', () => {
  const f = cgroupFields(fake({
    '/proc/self/cgroup': '0::/sandbox/run-group\n',
    '/sys/fs/cgroup/sandbox/run-group/memory.current': '123456\n',
    '/sys/fs/cgroup/sandbox/run-group/memory.max': 'max\n',
    '/sys/fs/cgroup/sandbox/run-group/pids.current': '7\n',
    '/sys/fs/cgroup/sandbox/run-group/pids.max': '512\n',
  }));
  assert.deepEqual(f, { cgroup: '/sandbox/run-group', memory_current: '123456', memory_max: 'max', pids_current: '7', pids_max: '512' });
});

test('cgroup line: missing files or no cgroup v2 say unknown and never throw; odd paths and values are not echoed', () => {
  assert.deepEqual(cgroupFields(fake({})), { cgroup: 'unknown', memory_current: 'unknown', memory_max: 'unknown', pids_current: 'unknown', pids_max: 'unknown' });
  assert.equal(cgroupFields(fake({ '/proc/self/cgroup': '1:name=x:/a\n' })).cgroup, 'unknown');
  const odd = cgroupFields(fake({ '/proc/self/cgroup': '0::/a b;rm\n' }));
  assert.equal(odd.cgroup, 'unknown');
  const bad = cgroupFields(fake({ '/proc/self/cgroup': '0::/x\n', '/sys/fs/cgroup/x/memory.current': 'SECRET=abc\n' }));
  assert.equal(bad.memory_current, 'unknown');
  assert.equal(cgroupFields(fake({ '/proc/self/cgroup': '0::/\n', '/sys/fs/cgroup/memory.current': '5' })).memory_current, '5');
});

test('cgroup line: the real one on this machine returns only the five fields, none of them throwing', () => {
  const f = cgroupFields();
  assert.deepEqual(Object.keys(f), ['cgroup', 'memory_current', 'memory_max', 'pids_current', 'pids_max']);
  for (const v of Object.values(f)) assert.match(v, /^[\w./@:-]+$/);
});
