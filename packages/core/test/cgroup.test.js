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

import { memoryView } from '../src/cgroup.js';

const none = { limit: () => 0, available: () => undefined, total: () => 4096 };

test('memory view: v2 layout with a root that has no limit files', () => {
  const v = memoryView({ ...fake({ '/proc/self/cgroup': '0::/\n', '/sys/fs/cgroup/cgroup.controllers': 'cpu memory pids\n', '/proc/meminfo': 'MemAvailable:    1234 kB\n' }), node: none });
  assert.deepEqual(v, {
    v2_line: 'yes', v1_controllers: 'none', v2_root_controllers: 'cpu+memory+pids', root_memory_max: 'no', root_memory_current: 'no',
    own_memory_max: 'no', own_memory_current: 'no', v1_limit: 'no', v1_usage: 'no', node_limit: '0', node_available: 'unknown', total_memory: '4096', meminfo_available_kb: '1234',
  });
});

test('memory view: v1 layout, readable files say yes and never show their content; odd names are dropped', () => {
  const v = memoryView({ ...fake({
    '/proc/self/cgroup': '4:memory:/x\n3:cpu,cpuacct:/x\n2:ev il;:/x\n1:name=secret-label:/x\n',
    '/sys/fs/cgroup/memory/memory.limit_in_bytes': 'SECRET=abc\n', '/sys/fs/cgroup/memory/memory.usage_in_bytes': '5\n',
  }), node: { ...none, limit: () => 2048 } });
  assert.equal(v.v2_line, 'no');
  assert.equal(v.v1_controllers, 'memory+cpu,cpuacct');
  assert.ok(!JSON.stringify(v).includes('secret-label'), 'a custom hierarchy name is not printed');
  assert.equal(v.v1_limit, 'yes');
  assert.equal(v.v1_usage, 'yes');
  assert.equal(v.node_limit, '2048');
  assert.ok(!JSON.stringify(v).includes('SECRET'));
});

test('memory view: nothing readable never throws; the real one returns only the same keys', () => {
  const v = memoryView({ ...fake({}), node: { limit: () => { throw new Error('x'); }, available: () => NaN, total: () => 1 } });
  assert.equal(v.node_limit, 'unknown');
  assert.equal(v.node_available, 'unknown');
  assert.equal(v.v2_root_controllers, 'unknown');
  assert.deepEqual(Object.keys(memoryView()), Object.keys(v));
  for (const x of Object.values(memoryView())) assert.match(x, /^[\w+,=.-]+$/);
});
