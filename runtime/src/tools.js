// File tools for the agent loop, all confined to the bot's scope (see scope.js).
// Tool inputs come from the model: validate every field before using it.
import { readFile, writeFile, appendFile, mkdir, readdir, stat, open } from 'node:fs/promises';
import path from 'node:path';
import { ScopeError, BOT_ROOT, USER_ROOT } from './scope.js';

export const LIMITS = Object.freeze({
  readChars: 100_000, // per read_file call
  writeBytes: 1_000_000, // per write_file call
  listEntries: 500,
  searchMatches: 200,
  searchFileBytes: 1_000_000, // larger files are skipped by search
  searchFiles: 5_000,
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
  if (!Number.isInteger(v) || v < min) throw new ToolInputError(`"${key}" must be an integer >= ${min}`);
  return v;
};

const PATH_HELP = `Absolute path under ${BOT_ROOT} (this bot's disk) or ${USER_ROOT} (the user's shared profile, read-only).`;

/** Neutral tool definitions (see Provider in @archie/core). Order is fixed so prompt caching holds. */
export const TOOL_DEFS = Object.freeze([
  {
    name: 'read_file',
    description: `Read a UTF-8 text file. Returns at most ${LIMITS.readChars} characters starting at "offset".`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: PATH_HELP },
        offset: { type: 'integer', minimum: 0, description: 'Character offset to start from (default 0).' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'write_file',
    description: `Create or replace a text file on this bot's disk (parent folders are created). mode "append" adds to the end instead. At most ${LIMITS.writeBytes} bytes per call.`,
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
    description: `List a folder. Folders end with "/". At most ${LIMITS.listEntries} entries.`,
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

/**
 * Run one tool call. Returns { content, isError }; never throws for problems the model caused
 * (bad input, path outside scope, missing file), so the loop can report them back to the model.
 * @param {ReturnType<typeof import('./scope.js').createScope> extends Promise<infer S> ? S : never} scope
 */
export async function runTool(scope, name, input) {
  try {
    switch (name) {
      case 'read_file':
        return ok(await readTool(scope, input));
      case 'write_file':
        return ok(await writeTool(scope, input));
      case 'list_dir':
        return ok(await listTool(scope, input));
      case 'search':
        return ok(await searchTool(scope, input));
      default:
        return fail(`unknown tool "${name}"`);
    }
  } catch (err) {
    if (err instanceof ScopeError || err instanceof ToolInputError) return fail(err.message);
    if (err.code === 'ENOENT') return fail('no such file or folder');
    if (err.code === 'EISDIR') return fail('that is a folder; use list_dir');
    if (err.code === 'ENOTDIR') return fail('a part of that path is not a folder');
    throw err; // unexpected: let the run fail loudly
  }
}

const ok = (content) => ({ content, isError: false });
const fail = (content) => ({ content, isError: true });

async function readTool(scope, input) {
  const { real } = await scope.resolve(str(input, 'path'));
  const offset = int(input, 'offset', 0) ?? 0;
  const text = await readFile(real, 'utf8');
  const slice = text.slice(offset, offset + LIMITS.readChars);
  const rest = text.length - offset - slice.length;
  return rest > 0 ? `${slice}\n[... ${rest} more characters; read again with offset ${offset + slice.length}]` : slice;
}

async function writeTool(scope, input) {
  const content = str(input, 'content');
  const mode = str(input, 'mode', { optional: true }) ?? 'overwrite';
  if (mode !== 'overwrite' && mode !== 'append') throw new ToolInputError('"mode" must be "overwrite" or "append"');
  if (Buffer.byteLength(content) > LIMITS.writeBytes) throw new ToolInputError(`content is over ${LIMITS.writeBytes} bytes`);
  const { real, virtual, root } = await scope.resolve(str(input, 'path'), { write: true });
  if (real === root.real) throw new ToolInputError('cannot write to the disk root');
  await mkdir(path.dirname(real), { recursive: true });
  // The parent now exists: re-check in case a folder on the way is a link out of the disk.
  await scope.resolve(virtual, { write: true });
  await (mode === 'append' ? appendFile(real, content) : writeFile(real, content));
  return `${mode === 'append' ? 'appended' : 'wrote'} ${Buffer.byteLength(content)} bytes to ${virtual}`;
}

async function listTool(scope, input) {
  const { real, virtual } = await scope.resolve(str(input, 'path'));
  const entries = (await readdir(real, { withFileTypes: true }))
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    .sort();
  if (!entries.length) return `${virtual} is empty`;
  const shown = entries.slice(0, LIMITS.listEntries);
  const more = entries.length - shown.length;
  return shown.join('\n') + (more ? `\n[... ${more} more entries]` : '');
}

async function searchTool(scope, input) {
  const needle = str(input, 'text');
  if (!needle) throw new ToolInputError('"text" must not be empty');
  const ignoreCase = input?.ignore_case ?? true;
  if (typeof ignoreCase !== 'boolean') throw new ToolInputError('"ignore_case" must be a boolean');
  const { real, root } = await scope.resolve(str(input, 'path'));
  const want = ignoreCase ? needle.toLowerCase() : needle;

  const matches = [];
  let filesSeen = 0;
  let truncated = false;
  // Iterative walk. Symlinks are not followed (lstat-based Dirent types), so search can't leave the disk.
  const stack = [real];
  while (stack.length && !truncated) {
    const current = stack.pop();
    const info = await stat(current);
    if (!info.isDirectory()) {
      await scanFile(current);
      continue;
    }
    const entries = (await readdir(current, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
    const subdirs = [];
    for (const e of entries) {
      const full = path.join(current, e.name);
      if (e.isDirectory()) subdirs.push(full);
      else if (e.isFile()) await scanFile(full);
      if (truncated) break;
    }
    stack.push(...subdirs.reverse()); // pop in name order
  }

  async function scanFile(file) {
    if (++filesSeen > LIMITS.searchFiles) {
      truncated = true;
      return;
    }
    const { size } = await stat(file);
    if (size > LIMITS.searchFileBytes || !(await looksLikeText(file))) return;
    const lines = (await readFile(file, 'utf8')).split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = ignoreCase ? lines[i].toLowerCase() : lines[i];
      if (!line.includes(want)) continue;
      matches.push(`${scope.toVirtual(root, file)}:${i + 1}: ${lines[i].slice(0, 300)}`);
      if (matches.length >= LIMITS.searchMatches) {
        truncated = true;
        return;
      }
    }
  }

  if (!matches.length) return truncated ? 'no matches in the files searched (search stopped early: too many files)' : 'no matches';
  return matches.join('\n') + (truncated ? '\n[... stopped early; narrow the folder or text]' : '');
}

async function looksLikeText(file) {
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(512);
    const { bytesRead } = await fh.read(buf, 0, 512, 0);
    return !buf.subarray(0, bytesRead).includes(0);
  } finally {
    await fh.close();
  }
}
