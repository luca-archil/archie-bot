// Makes src/actions/discord-fields.js and slack-fields.js again, from the services' own descriptions, downloaded before:
//   node packages/connectors/bin/build-actions.js <openapi.json of discord/discord-api-spec> <folder with https://docs.slack.dev/reference/methods/<name>.md of every method>
// What it finds that src/actions/discord.js or slack.js says nothing about is named, and has to be put there: read, changed or left out.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as discord from '../src/actions/discord.js';
import * as slack from '../src/actions/slack.js';

const [spec, pages] = process.argv.slice(2);
if (!spec || !pages) { console.error('Give the file with Discord\'s description and the folder with Slack\'s pages.'); process.exit(2); }
const out = (name, from, rows) => writeFileSync(new URL(`../src/actions/${name}-fields.js`, import.meta.url), `// Made by bin/build-actions.js from ${from}. Don't change it by hand.\nexport default Object.freeze({\n${rows.map(([k, v]) => `  '${k}': ${JSON.stringify(v)},`).join('\n')}\n});\n`);
const unsaid = [];

{
  const api = JSON.parse(readFileSync(spec, 'utf8'));
  const real = (s) => { while (s?.$ref) s = s.$ref.split('/').slice(1).reduce((o, k) => o[k], api); return s ?? {}; };
  const isId = (s) => s?.$ref?.endsWith('/SnowflakeType');
  const DEEP = 2;
  /** A type in few words, like TypeScript. */
  const words = (s, deep = 0) => {
    if (isId(s)) return 'id';
    const r = real(s);
    const kinds = r.oneOf ?? r.anyOf;
    if (kinds) {
      const values = kinds.map(real).filter((k) => 'const' in k);
      if (values.length === kinds.length) return values.length > 14 ? String(r.type ?? typeof values[0].const) : values.map((k) => (k.title && typeof k.const === 'number' ? `${k.const}=${k.title}` : String(k.const))).join('|');
      return [...new Set(kinds.map((k) => words(k, deep)))].filter((k) => k !== 'null').slice(0, 4).join(' or ') + (kinds.some((k) => real(k).type === 'null') ? ' or null' : '');
    }
    const types = [r.type ?? (r.properties ? 'object' : 'any')].flat();
    const one = types.find((t) => t !== 'null') ?? 'null';
    const nil = types.length > 1 && types.includes('null') ? ' or null' : '';
    if (one === 'array') return `[${words(r.items, deep)}]${nil}`;
    if (one !== 'object') return `${r.format === 'date-time' ? 'time like 2026-01-31T18:00:00Z' : one}${nil}`;
    const inside = Object.entries(r.properties ?? {}).filter(([k]) => !(k in discord.NOWHERE));
    if (!inside.length || deep >= DEEP) return `object${nil}`;
    return `{ ${inside.map(([k, v]) => `${k}${r.required?.includes(k) ? '' : '?'}: ${words(v, deep + 1)}`).join(', ')} }${nil}`;
  };
  /** Every field of a body, also when it is one of several kinds. */
  const fieldsOf = (s) => {
    const r = real(s);
    const kinds = (r.oneOf ?? r.anyOf ?? r.allOf ?? []).map(fieldsOf);
    const all = {};
    for (const kind of kinds) for (const [k, v] of Object.entries(kind)) all[k] ??= { ...v, required: Boolean(r.allOf ? v.required : kinds.every((o) => o[k]?.required)) };
    for (const [k, v] of Object.entries(r.properties ?? {})) all[k] = { is: words(v), required: Boolean(r.required?.includes(k)) };
    return all;
  };
  const short = (fields) => Object.fromEntries(Object.entries(fields).filter(([k]) => !(k in discord.NO_FIELDS)).map(([k, v]) => [`${k}${v.required ? '' : '?'}`, v.is.length > 700 ? `${v.is.slice(0, 700)}…` : v.is]));
  const rows = [];
  for (const [path, calls] of Object.entries(api.paths)) {
    if (Object.keys(discord.LEFT_OUT_PATHS).some((p) => path === p || path.startsWith(`${p}/`))) continue;
    for (const [method, o] of Object.entries(calls)) {
      if (method === 'parameters' || o.operationId in discord.LEFT_OUT) continue;
      const id = o.operationId;
      if (method !== 'get' && !(id in discord.CHANGES)) { unsaid.push(id); continue; }
      const params = [...(calls.parameters ?? []), ...(o.parameters ?? [])].map(real);
      const query = Object.fromEntries(params.filter((p) => p.in === 'query').map((p) => [p.name, { is: words(p.schema), required: Boolean(p.required) }]));
      const content = o.requestBody?.content ?? {};
      const schema = (content['application/json'] ?? Object.values(content)[0])?.schema;
      const whole = schema && real(schema).type === 'array';
      const body = !schema ? {} : whole ? { list: { is: words(schema), required: true } } : fieldsOf(schema);
      const inPath = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
      const names = [...inPath, ...Object.keys(query), ...Object.keys(body)];
      if (new Set(names).size !== names.length) throw new Error(`${id}: the same field twice`);
      rows.push([id, { method: method.toUpperCase(), path, ...(Object.keys(query).length && { query: short(query) }), ...(Object.keys(body).length && { body: short(body) }), ...(whole && { whole: true }) }]);
    }
  }
  out('discord', 'github.com/discord/discord-api-spec (MIT)', rows);
  console.log(`Discord: ${rows.length}`);
}
{
  const rows = [];
  for (const file of readdirSync(pages).filter((f) => f.endsWith('.md')).sort()) {
    const page = readFileSync(join(pages, file), 'utf8');
    const head = page.split('---')[1] ?? '';
    const id = /method_name: "([\w.]+)"/.exec(head)?.[1];
    const scopes = /^ {2}bot: \[(.*?)\]/m.exec(head)?.[1].match(/[\w.:-]+/g) ?? (slack.NO_SCOPE.includes(id) ? [] : null);
    if (!id || !scopes || Object.keys(slack.LEFT_OUT).some((p) => id.startsWith(p))) continue;
    if (!(id in slack.CHANGES) && !slack.READS.includes(id)) { unsaid.push(id); continue; }
    const [needed, more = ''] = (/^## Arguments[\s\S]*?(?=^## )/m.exec(page)?.[0] ?? '').split('### Optional');
    const fields = (text, mark) => [...text.matchAll(/^\*\*`(\w+)`\*\*(?:`(\w+)`)?/gm)].filter(([, k]) => k !== 'token' && !(k in slack.NO_FIELDS)).map(([, k, is]) => [`${k}${mark}`, slack.TYPES[k] ?? is ?? 'string']);
    rows.push([id, { scopes, body: Object.fromEntries([...fields(needed, ''), ...fields(more, '?')]) }]);
  }
  out('slack', "Slack's pages of its methods", rows);
  console.log(`Slack: ${rows.length}`);
}
if (unsaid.length) { console.error(`Nothing is said about: ${unsaid.join(', ')}`); process.exit(1); }
