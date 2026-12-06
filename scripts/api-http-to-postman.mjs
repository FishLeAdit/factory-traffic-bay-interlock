// Generates docs/postman_collection.json from docs/api.http, so the two collections never drift.
// docs/api.http (VS Code REST Client) is the source of truth.
//
// Usage: npm run docs:postman
//
// Format handled (the subset api.http uses):
//   @name = value                     -> collection variable
//   # Section title                   -> Postman folder
//   ### Title line(s)                 -> request name (first line) + description (the rest)
//   METHOD URL / Header: value / blank line / body
//   {{$datetime iso8601}}             -> {{$isoTimestamp}} (Postman's dynamic variable)
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const source = readFileSync(`${root}docs/api.http`, 'utf8').replace(/\r\n/g, '\n');
const toPostman = (s) => s.replaceAll('{{$datetime iso8601}}', '{{$isoTimestamp}}');

const variables = [];
const folders = [];
let folder = { name: 'General', item: [] };
folders.push(folder);

const lines = source.split('\n');
let i = 0;
while (i < lines.length) {
  const line = lines[i];
  const variable = /^@(\w+)\s*=\s*(.*)$/.exec(line);
  if (variable) {
    variables.push({ key: variable[1], value: variable[2].trim() });
    i++;
    continue;
  }
  const section = /^# (?!#)(.+)$/.exec(line);
  if (section) {
    folder = { name: section[1].trim(), item: [] };
    folders.push(folder);
    i++;
    continue;
  }
  if (!line.startsWith('###')) {
    i++;
    continue;
  }

  // A request block: one or more ### lines, then METHOD URL, headers, blank, body.
  const titles = [];
  while (i < lines.length && lines[i].startsWith('###')) titles.push(lines[i++].replace(/^###\s?/, '').trim());
  const request = /^(GET|POST|PUT|PATCH|DELETE) (\S+)/.exec(lines[i] ?? '');
  if (!request) continue; // a comment block, not a request
  i++;
  const header = [];
  while (i < lines.length && lines[i].trim() !== '' && !lines[i].startsWith('###')) {
    const h = /^([\w-]+):\s*(.*)$/.exec(lines[i++]);
    if (h) header.push({ key: h[1], value: h[2] });
  }
  const bodyLines = [];
  while (i < lines.length && !lines[i].startsWith('###') && !/^#{4,}/.test(lines[i])) bodyLines.push(lines[i++]);
  const body = bodyLines.join('\n').trim();

  folder.item.push({
    name: titles[0] || `${request[1]} ${request[2]}`,
    ...(titles.length > 1 ? { description: titles.slice(1).join('\n') } : {}),
    request: {
      method: request[1],
      header,
      url: toPostman(request[2]),
      ...(body ? { body: { mode: 'raw', raw: toPostman(body), options: { raw: { language: 'json' } } } } : {}),
    },
  });
}

const collection = {
  info: {
    name: 'Factory Traffic & Bay Interlock API',
    description:
      'Generated from docs/api.http by scripts/api-http-to-postman.mjs. Start the backend with `npm run dev` (API on :3001). ' +
      'Bump the `run` variable to replay the requests on the same database.',
    schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
  },
  variable: variables,
  item: folders.filter((f) => f.item.length > 0),
};

writeFileSync(`${root}docs/postman_collection.json`, `${JSON.stringify(collection, null, 2)}\n`);
const count = collection.item.reduce((n, f) => n + f.item.length, 0);
console.log(`docs/postman_collection.json: ${count} requests in ${collection.item.length} folders`);
