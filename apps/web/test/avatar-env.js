// Imported first by the web tests: their machine has no service limit to read, so point the picture memory check at a stand-in
// with a large limit and little in use (the real check is tested in avatar.test.js with its own readings).
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

if (!process.env.AVATAR_CGROUP_DIR) {
  const dir = mkdtempSync(path.join(tmpdir(), 'cgroup-'));
  writeFileSync(path.join(dir, 'memory.max'), String(16 * 1024 ** 3));
  writeFileSync(path.join(dir, 'memory.current'), String(100 * 1024 ** 2));
  process.env.AVATAR_CGROUP_DIR = dir;
}
