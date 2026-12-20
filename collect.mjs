#!/usr/bin/env node
import { readFile, writeFile, rename, mkdir, readdir, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSync, dayKeyBj, shiftDay, mergeDay, keepDates, buildIndex } from './core.mjs';
import { createTranslator } from './translate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };

const sourcesPath = resolve(opt('--sources', join(HERE, 'sources.json')));
const dataDir = resolve(opt('--data-dir', process.env.DATA_DIR || join(HERE, 'data')));
const noTranslate = args.includes('--no-translate');
const retention = Math.max(1, parseInt(process.env.ARCHIVE_DAYS || '14', 10) || 14);

async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch { return fallback; }
}
async function writeJsonAtomic(path, obj) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = path + '.tmp';
  const text = JSON.stringify(obj);
  await writeFile(tmp, text);
  await rename(tmp, path);
  return Buffer.byteLength(text);
}

const config = await readJson(sourcesPath, null);
if (!config?.sources?.length) { console.error('config unavailable'); process.exit(2); }
const state = await readJson(join(dataDir, 'state.json'), { sources: {} });
const cache = await readJson(join(dataDir, 'cache.json'), {});

const translateItems = noTranslate ? null : createTranslator({ env: process.env, cache });
const { feed } = await runSync({ sources: config.sources, state, translateItems });

const now = Date.now();
const today = dayKeyBj(now);
const yesterday = shiftDay(today, -1);
state.seen = state.seen || {};
state.archive_meta = state.archive_meta || {};
const archiveDir = join(dataDir, 'archive');
await mkdir(archiveDir, { recursive: true });

const fresh = feed.items.filter(it => !state.seen[it.id]);
for (const it of fresh) state.seen[it.id] = today;

for (const day of [yesterday, today]) {
  const path = join(archiveDir, day + '.json');
  const existing = await readJson(path, null);
  const incoming = day === today ? fresh : feed.items;
  if (!existing && day !== today) continue;
  if (!existing && !incoming.length && day === today && state.archive_meta[day]) continue;
  const merged = mergeDay(existing?.items || [], incoming);
  if (!merged.length && !existing) continue;
  const bytes = await writeJsonAtomic(path, { version: 1, date: day, updated_at: new Date(now).toISOString(), items: merged });
  state.archive_meta[day] = { count: merged.length, bytes, updated_at: new Date(now).toISOString() };
}

const keep = keepDates(today, retention);
let files = [];
try { files = await readdir(archiveDir); } catch { files = []; }
for (const f of files) {
  const m = f.match(/^(\d{4}-\d{2}-\d{2})\.json$/);
  if (m && !keep.has(m[1])) {
    await unlink(join(archiveDir, f)).catch(() => {});
    delete state.archive_meta[m[1]];
  } else if (m && !state.archive_meta[m[1]]) {
    const data = await readJson(join(archiveDir, f), null);
    if (data?.items) {
      state.archive_meta[m[1]] = {
        count: data.items.length,
        bytes: Buffer.byteLength(JSON.stringify(data)),
        updated_at: data.updated_at || null,
      };
    }
  }
}
for (const [id, day] of Object.entries(state.seen)) if (!keep.has(day)) delete state.seen[id];

await writeJsonAtomic(join(archiveDir, 'index.json'), buildIndex(state.archive_meta, retention, now));
await writeJsonAtomic(join(dataDir, 'feed.json'), feed);
await writeJsonAtomic(join(dataDir, 'state.json'), state);
await writeJsonAtomic(join(dataDir, 'cache.json'), cache);

const okCount = feed.sources_health.filter(h => h.ok).length;
console.log(`items=${feed.items.length} ok=${okCount}/${feed.sources_health.length}` +
  (feed.translate ? ` translate=${JSON.stringify(feed.translate)}` : ''));
for (const h of feed.sources_health) {
  console.log(`${h.ok ? 'ok  ' : 'fail'} ${h.id} count=${h.count} ms=${h.latency_ms}` +
    (h.reused ? ' reused' : '') + (h.error ? ` error=${h.error}` : ''));
}
process.exit(okCount === 0 ? 1 : 0);
