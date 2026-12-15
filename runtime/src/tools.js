// File tools for the agent loop. Every file and folder is opened through the scope (scope.js):
// pinned handles, no links followed, regular files only. Tool inputs come from the model: validate
// every field before using it. Every read and walk is bounded in size and checks the run deadline.
import { ScopeError, BOT_ROOT, USER_ROOT } from './scope.js';

export const LIMITS = Object.freeze({
  readBytes: 100_000, // per read_file call
  writeBytes: 1_000_000, // per write_file call
  listEntries: 500,
  searchMatches: 200,
  searchFileBytes: 1_000_000, // larger files are skipped by search
  searchFiles: 5_000,
  searchTotalBytes: 20_000_000,
  searchEntries: 20_000, // folder entries looked at, of any kind
  searchDepth: 32,
});

export class ToolInputError extends Error {}

const str = (input, key, { optional = false } = {}) => {
  const v = input?.[key];
  if (v === undefined && optional) return undefined;
  if (typeof v !== 'string') throw new ToolInputError(`"${key}" must be a string`);
  return v;
};
const int = (input, key, min) => {
  const v = input?.[key];
  if (v === undefined) return undefined;
  if (!Number.isSafeInteger(v) || v < min) throw new ToolInputError(`"${key}" must be an integer >= ${min}`);
  return v;
};

const PATH_HELP = `Absolute path under ${BOT_ROOT} (this bot's disk) or ${USER_ROOT} (the user's shared profile, read-only).`;

/** Neutral tool definitions (see Provider in @archie/core). Order is fixed so prompt caching holds. */
export const TOOL_DEFS = Object.freeze([
  {
    name: 'read_file',
    description: `Read a UTF-8 text file. Returns at most ${LIMITS.readBytes} bytes starting at byte "offset"; the reply says where to continue.`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: PATH_HELP },
        offset: { type: 'integer', minimum: 0, description: 'Byte offset to start from (default 0).' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'write_file',
    description: `Create or replace a text file on this bot's disk (parent folders are created). mode "append" adds to the end instead. At most ${LIMITS.writeBytes} bytes per call. ${BOT_ROOT}/runs/ is written by the system and can't be changed.`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: `Absolute path under ${BOT_ROOT}.` },
        content: { type: 'string' },
        mode: { type: 'string', enum: ['overwrite', 'append'], description: 'Default "overwrite".' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_dir',
    description: `List a folder. Folders end with "/", links end with "@" (links are never followed). At most ${LIMITS.listEntries} entries; a longer folder is cut off (not all names shown).`,
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: PATH_HELP } },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'search',
    description: `Find lines containing a literal text (not a regex) in files under a folder, recursively. Returns "path:line: text", at most ${LIMITS.searchMatches} matches.`,
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Literal text to find.' },
        path: { type: 'string', description: PATH_HELP },
        ignore_case: { type: 'boolean', description: 'Default true.' },
      },
      required: ['text', 'path'],
      additionalProperties: false,
    },
  },
]);

// Filesystem errors the model can cause and recover from. Messages never include host paths.
const FS_ERRORS = {
  ENOENT: 'no such file or folder',
  ENOTDIR: 'a part of that path is not a folder',
  EISDIR: 'that is a folder; use list_dir',
  ELOOP: 'that path goes through a link; links are not followed',
  ENAMETOOLONG: 'a name in that path is too long',
  EEXIST: 'that already exists',
  EACCES: 'permission denied',
  EPERM: 'permission denied',
  ENOSPC: 'the disk is full',
  EFBIG: 'the file is too large',
};

/**
 * Run one tool call. Returns { content, isError }; never throws for problems the model caused
 * (bad input, path outside scope, missing file), so the loop can report them back to the model.
 * @param {object} scope   from createScope()
 * @param {string} name
 * @param {object} input
 * @param {{ deadline?: number }} [ctx]  epoch ms after which long tools stop early
 */
export async function runTool(scope, name, input, { deadline = Infinity } = {}) {
  try {
    switch (name) {
      case 'read_file':
        return ok(await readTool(scope, input));
      case 'write_file':
        return ok(await writeTool(scope, input));
      case 'list_dir':
        return ok(await listTool(scope, input, deadline));
      case 'search':
        return ok(await searchTool(scope, input, deadline));
      default:
        return fail(`unknown tool "${name}"`);
    }
  } catch (err) {
    if (err instanceof ScopeError || err instanceof ToolInputError) return fail(err.message);
    if (FS_ERRORS[err?.code]) return fail(FS_ERRORS[err.code]);
    throw err; // unexpected: let the run fail loudly (logged on the bot disk, not shown to the model)
  }
}

const ok = (content) => ({ content, isError: false });
const fail = (content) => ({ content, isError: true });

/**
 * Read at most `max` bytes from an open file at `offset`, cut back to a whole UTF-8 character.
 * @returns {Promise<{ text: string, next: number | null, size: number }>}  next = offset to continue from
 */
export async function readSlice(handle, offset, max) {
  const { size } = await handle.stat();
  const want = Math.max(0, Math.min(max, size - offset));
  const buf = Buffer.alloc(want);
  let got = 0;
  while (got < want) {
    const { bytesRead } = await handle.read(buf, got, want - got, offset + got);
    if (!bytesRead) break;
    got += bytesRead;
  }
  let end = got;
  if (offset + got < size) end = utf8Boundary(buf, got);
  const next = offset + end < size ? offset + end : null;
  return { text: buf.subarray(0, end).toString('utf8'), next, size };
}

// Largest length <= len that doesn't split a UTF-8 character.
function utf8Boundary(buf, len) {
  for (let i = len - 1, seen = 0; i >= 0 && seen < 4; i--, seen++) {
    const b = buf[i];
    if ((b & 0xc0) === 0x80) continue; // continuation byte
    const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    return i + need <= len ? len : i;
  }
  return len;
}

async function readTool(scope, input) {
  const p = str(input, 'path');
  const offset = int(input, 'offset', 0) ?? 0;
  const handle = await scope.openFile(p);
  try {
    const { text, next, size } = await readSlice(handle, offset, LIMITS.readBytes);
    if (offset > size) throw new ToolInputError(`offset is past the end of the file (${size} bytes)`);
    return next === null ? text : `${text}\n[... ${size - next} more bytes; read again with offset ${next}]`;
  } finally {
    await handle.close();
  }
}

async function writeTool(scope, input) {
  const p = str(input, 'path');
  const content = str(input, 'content');
  const mode = str(input, 'mode', { optional: true }) ?? 'overwrite';
  if (mode !== 'overwrite' && mode !== 'append') throw new ToolInputError('"mode" must be "overwrite" or "append"');
  const bytes = Buffer.byteLength(content);
  if (bytes > LIMITS.writeBytes) throw new ToolInputError(`content is over ${LIMITS.writeBytes} bytes`);
  const handle = await scope.openFile(p, { write: true, append: mode === 'append' });
  try {
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }
  return `${mode === 'append' ? 'appended' : 'wrote'} ${bytes} bytes to ${scope.parse(p).virtual}`;
}

function entryName(e) {
  if (e.isDirectory()) return `${e.name}/`;
  if (e.isSymbolicLink()) return `${e.name}@`;
  return e.name;
}

async function listTool(scope, input, deadline) {
  const p = str(input, 'path');
  const dir = await scope.openDir(p);
  const names = [];
  let cut = null;
  try {
    // Read incrementally and stop at the cap: a huge folder is never loaded whole.
    for await (const e of await scope.entries(dir)) {
      if (names.length >= LIMITS.listEntries) {
        cut = `more than ${LIMITS.listEntries} entries`;
        break;
      }
      if (Date.now() > deadline) {
        cut = 'out of time';
        break;
      }
      names.push(entryName(e));
    }
  } finally {
    await dir.close();
  }
  if (!names.length) return cut ? `[stopped: ${cut}]` : `${scope.parse(p).virtual} is empty`;
  names.sort();
  return names.join('\n') + (cut ? `\n[... stopped: ${cut}; not all names are shown]` : '');
}

async function searchTool(scope, input, deadline) {
  const needle = str(input, 'text');
  if (!needle) throw new ToolInputError('"text" must not be empty');
  const ignoreCase = input?.ignore_case ?? true;
  if (typeof ignoreCase !== 'boolean') throw new ToolInputError('"ignore_case" must be a boolean');
  const start = scope.parse(str(input, 'path'));
  const want = ignoreCase ? needle.toLowerCase() : needle;

  const matches = [];
  const seen = { entries: 0, files: 0, bytes: 0 };
  let stopped = null; // why the search ended early
  const outOfTime = () => {
    if (Date.now() > deadline) stopped = 'out of time';
    return Boolean(stopped);
  };

  const scanFile = async (handle, vpath) => {
    if (outOfTime()) return;
    if (++seen.files > LIMITS.searchFiles) return void (stopped = 'too many files');
    const { size } = await handle.stat();
    if (size > LIMITS.searchFileBytes) return;
    if (seen.bytes + size > LIMITS.searchTotalBytes) return void (stopped = 'too much data');
    seen.bytes += size;
    const { text } = await readSlice(handle, 0, size);
    if (text.slice(0, 512).includes('\0')) return; // binary
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = ignoreCase ? lines[i].toLowerCase() : lines[i];
      if (!line.includes(want)) continue;
      matches.push(`${vpath}:${i + 1}: ${lines[i].slice(0, 300)}`);
      if (matches.length >= LIMITS.searchMatches) return void (stopped = 'too many matches');
    }
  };

  // Depth-first, one open folder handle per level, entries read incrementally (a few at a time).
  // Every entry looked at counts toward the cap and is checked against the deadline. Links and
  // special files are skipped. Results come in folder order.
  const walk = async (dir, vpath, depth) => {
    for await (const e of await scope.entries(dir)) {
      if (outOfTime()) return;
      if (++seen.entries > LIMITS.searchEntries) return void (stopped = 'too many entries');
      const child = `${vpath}/${e.name}`;
      if (e.isDirectory()) {
        if (depth >= LIMITS.searchDepth) continue;
        const sub = await scope.openDirAt(dir, e.name).catch(skipIfGone);
        if (!sub) continue;
        try {
          await walk(sub, child, depth + 1);
        } finally {
          await sub.close();
        }
      } else if (e.isFile()) {
        const fh = await scope.openFileAt(dir, e.name).catch(skipIfGone);
        if (!fh) continue;
        try {
          await scanFile(fh, child);
        } finally {
          await fh.close();
        }
      }
      if (stopped) return;
    }
  };

  // The start can be a folder or one file.
  const startPath = start.virtual;
  if (!outOfTime()) {
    let dir = null;
    try {
      dir = await scope.openDir(startPath);
    } catch (err) {
      if (!(err instanceof ScopeError) || !start.parts.length) throw err;
      const fh = await scope.openFile(startPath); // throws a clear error if it isn't a regular file either
      try {
        await scanFile(fh, startPath);
      } finally {
        await fh.close();
      }
    }
    if (dir) {
      try {
        await walk(dir, startPath, 0);
      } finally {
        await dir.close();
      }
    }
  }

  if (!matches.length) return stopped ? `no matches in the files searched (stopped early: ${stopped})` : 'no matches';
  return matches.join('\n') + (stopped ? `\n[... stopped early: ${stopped}; narrow the folder or text]` : '');
}

// An entry that changed type, vanished, or is multi-linked / on another filesystem is skipped.
function skipIfGone(err) {
  if (err instanceof ScopeError || ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(err?.code)) return null;
  throw err;
}
