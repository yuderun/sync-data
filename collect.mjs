#!/usr/bin/env node
// Candidate pool collector (shadow mode).
// Reuses the existing source list and fetch/parse core, writes only
// pool.json / pool-status.json / pool-state.json into the data dir.
// All pre-existing files in the data dir are left untouched.
// No translation, no body fetch, no image pipeline in this mode.
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSync, titleFingerprint } from './core.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const sourcesPath = resolve(opt('--sources', join(HERE, 'sources.json')));
const configPath = resolve(opt('--config', join(HERE, 'pool-config.json')));
const dataDir = resolve(opt('--data-dir', process.env.DATA_DIR || join(HERE, 'data')));
const force = args.includes('--force');

async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch { return fallback; }
}
async function writeJsonAtomic(path, obj) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = path + '.tmp';
  await writeFile(tmp, JSON.stringify(obj));
  await rename(tmp, path);
}
const bjTime = (ts) => new Date(ts + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' +08:00';

async function main() {
  const started = Date.now();
  const config = await readJson(configPath, {});
  const minIntervalMs = Math.max(0, (config.min_interval_minutes ?? 50)) * 60 * 1000;
  const windowMs = Math.max(1, (config.window_hours ?? 36)) * 3600 * 1000;
  const maxItems = Math.max(1, config.max_items ?? 800);

  await mkdir(dataDir, { recursive: true });
  // Throttle: if the last successful pool is younger than the configured
  // interval, exit quickly without touching any file. This keeps a
  // frequent external trigger from spinning the collector.
  if (!force && minIntervalMs > 0) {
    const prev = await readJson(join(dataDir, 'pool-status.json'), null);
    const prevAt = prev?.generated_at ? Date.parse(prev.generated_at) : 0;
    if (prevAt && started - prevAt < minIntervalMs) {
      console.log(`skip: last pool ${Math.round((started - prevAt) / 60000)}m ago < ${config.min_interval_minutes ?? 50}m interval`);
      return 0;
    }
  }

  const srcConfig = await readJson(sourcesPath, null);
  if (!srcConfig?.sources?.length) { console.error('sources unavailable'); return 2; }
  const state = await readJson(join(dataDir, 'pool-state.json'), { sources: {} });

  const { feed } = await runSync({
    sources: srcConfig.sources, state, translateItems: null, pointsTopN: 0,
  });
  const okCount = feed.sources_health.filter(h => h.ok).length;
  const now = Date.now();

  if (okCount === 0) {
    // Never overwrite a good pool with an empty one.
    await writeJsonAtomic(join(dataDir, 'pool-status.json'), {
      version: 1, mode: 'shadow', ok: false,
      generated_at: new Date(now).toISOString(), generated_at_bj: bjTime(now),
      error: 'all sources failed', sources_ok: 0,
      sources_total: feed.sources_health.length,
      elapsed_ms: now - started,
    });
    console.error('all sources failed; previous pool kept');
    return 1;
  }

  // Window filter + global dedup by link and by normalized title.
  // runSync already dedups links globally and titles within a source;
  // here identical titles across sources collapse into one entry that
  // records the other sources that carried it.
  const weightOf = new Map(srcConfig.sources.map(s => [s.id, s.weight || 0]));
  const inWindow = feed.items.filter(it => !it.ts || now - it.ts <= windowMs);
  const byUrl = new Map(), byTitle = new Map(), kept = [];
  let dedupRemoved = 0;
  const sorted = [...inWindow].sort((a, b) =>
    ((weightOf.get(b.source) || 0) - (weightOf.get(a.source) || 0)) || ((b.ts || 0) - (a.ts || 0)));
  for (const it of sorted) {
    const fp = titleFingerprint(it.title || '');
    const dup = byUrl.get(it.url) || (fp.length >= 12 ? byTitle.get(fp) : null);
    if (dup) {
      dedupRemoved++;
      if (dup.source_id !== it.source && !dup.also_from.includes(it.media)) dup.also_from.push(it.media);
      continue;
    }
    const entry = {
      id: it.id,
      title: it.title,
      source_id: it.source,
      media: it.media,
      lang: it.lang,
      cat: it.cat ?? null,
      country: it.country ?? null,
      region: it.region ?? null,
      published_at: it.published_at ?? null,
      url: it.url,
      summary: it.summary || '',
      image: it.image ?? null,
      also_from: [],
    };
    byUrl.set(it.url, entry);
    if (fp.length >= 12) byTitle.set(fp, entry);
    kept.push(entry);
  }
  kept.sort((a, b) => (Date.parse(b.published_at) || 0) - (Date.parse(a.published_at) || 0));
  const items = kept.slice(0, maxItems);

  const pool = {
    version: 1,
    mode: 'shadow',
    generated_at: new Date(now).toISOString(),
    generated_at_bj: bjTime(now),
    window_hours: config.window_hours ?? 36,
    sources_ok: okCount,
    sources_total: feed.sources_health.length,
    items_count: items.length,
    dedup_removed: dedupRemoved,
    sources_health: feed.sources_health.map(h => ({
      id: h.id, media: h.media, lang: h.lang, cat: h.cat,
      ok: h.ok, status: h.status, count: h.count,
      latest_at: h.latest_at, freshness_min: h.freshness_min,
      latency_ms: h.latency_ms, error: h.error,
    })),
    items,
  };
  await writeJsonAtomic(join(dataDir, 'pool.json'), pool);
  await writeJsonAtomic(join(dataDir, 'pool-state.json'), state);
  await writeJsonAtomic(join(dataDir, 'pool-status.json'), {
    version: 1, mode: 'shadow', ok: true,
    generated_at: pool.generated_at, generated_at_bj: pool.generated_at_bj,
    sources_ok: okCount, sources_total: feed.sources_health.length,
    items_count: items.length, dedup_removed: dedupRemoved,
    elapsed_ms: now - started,
  });
  console.log(`pool items=${items.length} sources_ok=${okCount}/${feed.sources_health.length} dedup_removed=${dedupRemoved} elapsed_ms=${now - started}`);
  for (const h of feed.sources_health) {
    console.log(`${h.ok ? 'ok  ' : 'fail'} ${h.id} ${h.media} count=${h.count} ms=${h.latency_ms}` + (h.error ? ` error=${h.error}` : ''));
  }
  return 0;
}

process.exit(await main());
