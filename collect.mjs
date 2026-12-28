#!/usr/bin/env node
import { readFile, writeFile, rename, mkdir, readdir, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSync, dayKeyBj, shiftDay, mergeDay, keepDates, buildIndex } from './core.mjs';
import { createTranslateBudget } from './translate.mjs';
import { createTranslator, createTextTranslator } from './free-translate.mjs';
import { nextSeq, acquireRunLock } from './run-guard.mjs';
import { emptyHistory, recordDay, pruneHistory, queryHistory } from './history.mjs';
import { runContentCache, loadContentCache, buildFeedContentIndex, contentDir, CONTENT_DAILY_LIMIT } from './content-orchestrate.mjs';
import { stampItemFields } from './item-fields.mjs';
import { makeDelta, deltaBaseOf, DELTA_WINDOW_ROUNDS } from './delta.mjs';
import { runHeroImages } from './hero.mjs';
const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const sourcesPath = resolve(opt('--sources', join(HERE, 'sources.json')));
const dataDir = resolve(opt('--data-dir', process.env.DATA_DIR || join(HERE, 'data')));
const COLLECT_PAUSED = false;
const noTranslate = COLLECT_PAUSED || args.includes('--no-translate');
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
await mkdir(dataDir, { recursive: true });
const releaseLock = await acquireRunLock(dataDir);
if (!releaseLock) { console.error('another collect run holds the lock; exiting'); process.exit(3); }
let exitCode;
try { exitCode = await main(); } finally { await releaseLock(); }
process.exit(exitCode ?? 0);
async function main() {
const config = await readJson(sourcesPath, null);
if (!config?.sources?.length) { console.error('config unavailable'); return 2; }
const state = await readJson(join(dataDir, 'state.json'), { sources: {} });
const cache = await readJson(join(dataDir, 'cache.json'), {});
const translateBudget = createTranslateBudget(process.env);
const translateItems = noTranslate ? null : createTranslator({ env: process.env, cache, budget: translateBudget });
let pointsTopN = Math.max(0, parseInt(process.env.POINTS_TOP_N || '0', 10) || 0);
if (pointsTopN > 0 && process.env.POINTS_PROTOTYPE !== '1') {
  console.error('POINTS_TOP_N ignored: points prototype not connected (set POINTS_PROTOTYPE=1 only for local prototype runs)');
  pointsTopN = 0;
}
const { feed } = await runSync({ sources: config.sources, state, translateItems, pointsTopN });
const now = Date.now();
const today = dayKeyBj(now);
const yesterday = shiftDay(today, -1);
const prevMeta = await readJson(join(dataDir, 'feed-meta.json'), null);
const prevFeed = await readJson(join(dataDir, 'feed.json'), null);
state.seq = nextSeq({ stateSeq: state.seq, metaSeq: prevMeta?.seq, feedSeq: prevFeed?.seq });
feed.seq = state.seq;
const rights = await readJson(resolve(process.env.CONTENT_RIGHTS_PATH || join(HERE, 'content-rights.json')), null);
if (!COLLECT_PAUSED && process.env.CONTENT_CACHE === '1') {
  try {
    const rawLimit = parseInt(process.env.CONTENT_DAILY_LIMIT ?? '', 10);
    const dailyLimit = Number.isFinite(rawLimit)
      ? Math.min(CONTENT_DAILY_LIMIT, Math.max(0, rawLimit))
      : CONTENT_DAILY_LIMIT;
    const translateTexts = noTranslate ? null : createTextTranslator({ env: process.env, cache, budget: translateBudget });
    const { skipped, stats, feedContent } = await runContentCache({
      items: feed.items, rights, dataDir, now, dailyLimit, retentionDays: retention, translateTexts,
    });
    if (skipped) {
      console.error(`CONTENT_CACHE skipped: ${skipped}`);
    } else {
      feed.content = feedContent;
      feed.content_stats = stats;
      console.log(`content planned=${stats.planned} attempted=${stats.attempted} ok=${stats.ok} fail=${stats.fail} ` +
        `quota=${stats.quota_used}/${stats.quota_limit} pacing_allowed=${stats.quota_pacing_allowed} ` +
        `pacing_remaining=${stats.quota_pacing_remaining} burst=${stats.planned_burst} ` +
        `translated=${stats.translated} pending=${stats.translation_pending} ` +
        `abandoned=${stats.translation_abandoned} indexed=${stats.indexed_ok}`);
    }
  } catch (e) {
    console.error(`CONTENT_CACHE failed, feed continues without new excerpts: ${String(e.message || e).slice(0, 200)}`);
    try {
      const { cache: existing } = await loadContentCache(contentDir(dataDir), { now, retentionDays: retention });
      if (Object.keys(existing.shards).length)
        feed.content = buildFeedContentIndex(existing, { now, retentionDays: retention });
    } catch { /* 存量索引也读不了则不带 content 字段，前端降级摘要 */ }
  }
}
stampItemFields(feed.items, { rights, contentItems: feed.content?.items || null });
if (!COLLECT_PAUSED && process.env.HERO_IMAGE === '1') {
  try {
    const heroStats = await runHeroImages(feed.items, { dataDir, day: today });
    console.log(`hero selected=${heroStats.selected} produced=${heroStats.produced} ` +
      `failed=${heroStats.failed}${heroStats.skipped ? ' skipped=' + heroStats.skipped : ''}`);
  } catch (e) {
    console.error(`HERO_IMAGE failed, feed continues without hero: ${String(e.message || e).slice(0, 200)}`);
  }
}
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
if (process.env.HISTORY === '1') {
  const eventsPath = process.env.HISTORY_EVENTS_PATH || '';
  const supplied = eventsPath ? await readJson(resolve(eventsPath), null) : null;
  const events = Array.isArray(supplied) ? supplied : supplied?.events;
  if (!Array.isArray(events) || !events.length || events.some(e => !e?.key)) {
    console.error('HISTORY ignored: no cluster events supplied via HISTORY_EVENTS_PATH (hot list prototype not connected)');
  } else {
  const histPath = join(dataDir, 'history.json');
  const history = await readJson(histPath, emptyHistory());
  recordDay(history, events, now);
  pruneHistory(history, retention, now);
  await writeJsonAtomic(histPath, history);
  await writeJsonAtomic(join(dataDir, 'hot.json'), {
    version: 1, generated_at: new Date(now).toISOString(),
    today: queryHistory(history, 'today', now),
    yesterday: queryHistory(history, 'yesterday', now),
    week: queryHistory(history, 'week', now),
  });
  }
}
{
  const base = state.delta_base;
  const inWindow = base && Number.isFinite(base.seq) &&
    feed.seq - base.seq <= DELTA_WINDOW_ROUNDS && base.seq < feed.seq;
  const delta = inWindow ? makeDelta(base, feed)
    : makeDelta(deltaBaseOf(feed), feed);
  const feedBytes = Buffer.byteLength(JSON.stringify(feed));
  const deltaBytes = await writeJsonAtomic(join(dataDir, 'feed-delta.json'), delta);
  await writeJsonAtomic(join(dataDir, 'feed-meta.json'), {
    version: 1, seq: feed.seq, generated_at: feed.generated_at,
    delta_from_seq: delta.from_seq, full_bytes: feedBytes, delta_bytes: deltaBytes,
  });
  if (!inWindow || delta.recommend_full) state.delta_base = deltaBaseOf(feed);
}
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
return okCount === 0 ? 1 : 0;
}
