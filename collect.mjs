#!/usr/bin/env node
import { readFile, writeFile, rename, mkdir, readdir, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSync, dayKeyBj, shiftDay, mergeDay, keepDates, buildIndex } from './core.mjs';
import { createTranslator, createTextTranslator, createTranslateBudget } from './translate.mjs';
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
// 2026-12-26 下线暂停：正文节选抓取/大图/翻译全停（省额度与抓取），
// 仅保留基础采集。恢复上线时改回 false 并先测通路再部署站点。
const COLLECT_PAUSED = true;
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
// 同机并发互斥：已有新鲜锁说明另一轮在跑，本轮直接退出不抢写；
// 跨 runner 并发靠 workflow concurrency 组（锁文件跨机无效）。
const releaseLock = await acquireRunLock(dataDir);
if (!releaseLock) { console.error('another collect run holds the lock; exiting'); process.exit(3); }
// 锁必须 try/finally 释放：main 内任何异常/提前返回都走 finally，
// 不靠 30 分钟陈旧接管兜底（异常轮次后下一轮不被残留锁挡住）。
// process.exit 不执行 finally，故 main 只返回退出码、此处统一退出；
// main 抛错时 finally 先放锁，异常照常上抛（退出码非 0、堆栈可见）。
let exitCode;
try { exitCode = await main(); } finally { await releaseLock(); }
process.exit(exitCode ?? 0);

async function main() {
const config = await readJson(sourcesPath, null);
if (!config?.sources?.length) { console.error('config unavailable'); return 2; }
const state = await readJson(join(dataDir, 'state.json'), { sources: {} });
const cache = await readJson(join(dataDir, 'cache.json'), {});

// 标题/繁简/正文翻译共享同一配额+截止预算，整轮 Gemini 请求有硬顶。
const translateBudget = createTranslateBudget(process.env);
const translateItems = noTranslate ? null : createTranslator({ env: process.env, cache, budget: translateBudget });
// points 原型未接：默认关。聚类供数（事件级输入）就绪前不得开启；
// 双重开关防误开——仅设 POINTS_TOP_N 不生效，还须显式 POINTS_PROTOTYPE=1
// 确认这是原型挑句版（标题/摘要逐字短句，非自有表述，见 points.mjs）。
let pointsTopN = Math.max(0, parseInt(process.env.POINTS_TOP_N || '0', 10) || 0);
if (pointsTopN > 0 && process.env.POINTS_PROTOTYPE !== '1') {
  console.error('POINTS_TOP_N ignored: points prototype not connected (set POINTS_PROTOTYPE=1 only for local prototype runs)');
  pointsTopN = 0;
}
const { feed } = await runSync({ sources: config.sources, state, translateItems, pointsTopN });

const now = Date.now();
const today = dayKeyBj(now);
const yesterday = shiftDay(today, -1);
// 契约字段（CONTRACT.md）：seq 单调递增、重启不回退。state 损坏/
// 丢失时从已发布的 feed-meta/feed 恢复（三源取最大 +1），不从 1 重来。
// 三源恒读、取最大：meta 的 seq 是垃圾值（字符串/超封顶/负数）或
// 滞后于 feed 时，只读 meta 会让 seq 回退/被毒化值带偏；feed 多读
// 一次的代价远小于整轮采集。sanitizeSeq 负责丢弃域外垃圾值。
const prevMeta = await readJson(join(dataDir, 'feed-meta.json'), null);
const prevFeed = await readJson(join(dataDir, 'feed.json'), null);
state.seq = nextSeq({ stateSeq: state.seq, metaSeq: prevMeta?.seq, feedSeq: prevFeed?.seq });
feed.seq = state.seq;
// 白名单每轮都读：paywall 盖章要用；缺失时静态集兜底（正文抓取另行 fail-closed）。
const rights = await readJson(resolve(process.env.CONTENT_RIGHTS_PATH || join(HERE, 'content-rights.json')), null);
// 正文节选缓存：默认关。开启方式 CONTENT_CACHE=1（可选
// CONTENT_DAILY_LIMIT，默认 150/日，合法域 0–150，0=不抓只下发存量索引）。
// 白名单缺失/损坏 fail-closed 整步跳过；本步失败不阻塞主 feed——
// 回落到存量分片索引，阅读页降级摘要。英文节选走同一翻译缓存
// （cache.json），故须在 cache 落盘前运行。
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
// 条目盖章：paywall 恒下发、cs 与 feed.content.items 同源、primary_links 规则产出。
stampItemFields(feed.items, { rights, contentItems: feed.content?.items || null });
// 首页大图：默认关。HERO_IMAGE=1 才产（需 sharp，缺失跳过不阻塞 feed）；
// 选图排除付费/权利排除/视频，变体落 data/img/，条目盖 hero 字段。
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
// 热榜归档（原型，未接）：默认关。事件必须来自聚类供数，不得以时效
// 排序的单条新闻冒充事件。开启方式：HISTORY=1 且 HISTORY_EVENTS_PATH
// 指向聚类供数文件（JSON 数组或 {events:[...]}，每项含稳定 key、title、
// media_count、item_count、coverage）；缺供数文件时跳过并告警，
// 不生成 history.json/hot.json。聚类供数就绪前生产环境不得设置这两项。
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
// 差分产出（CONTRACT.md §5）：窗口基线哈希存 state.delta_base；窗口外
// 或建议全量时本轮发布后基线重置到当前轮。meta/delta 与 feed 同轮下发。
{
  const base = state.delta_base;
  const inWindow = base && Number.isFinite(base.seq) &&
    feed.seq - base.seq <= DELTA_WINDOW_ROUNDS && base.seq < feed.seq;
  const delta = inWindow ? makeDelta(base, feed)
    : makeDelta(deltaBaseOf(feed), feed); // 基线=当前：from=to，旧端走全量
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
