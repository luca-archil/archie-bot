// Imported first by the web tests: their machine has no service limit to read, so point the picture memory check at a stand-in
// with a large limit and little in use (the real check is tested in avatar.test.js with its own readings).
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

if (!process.env.AVATAR_FILES_ROOT) {
  const root = mkdtempSync(path.join(tmpdir(), 'cgroup-'));
  mkdirSync(path.join(root, 'proc/self'), { recursive: true });
  mkdirSync(path.join(root, 'sys/fs/cgroup'), { recursive: true });
  writeFileSync(path.join(root, 'proc/self/cgroup'), '0::/\n');
  writeFileSync(path.join(root, 'proc/self/mountinfo'), '29 24 0:25 / /sys/fs/cgroup rw - cgroup2 cgroup2 rw\n');
  writeFileSync(path.join(root, 'sys/fs/cgroup/memory.max'), String(16 * 1024 ** 3));
  writeFileSync(path.join(root, 'sys/fs/cgroup/memory.current'), String(100 * 1024 ** 2));
  process.env.AVATAR_FILES_ROOT = root;
}
