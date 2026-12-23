// 正文节选缓存编排层：选取（白名单）→ 每日配额 → 增量抓取 → 提炼 →
// 按日分片落盘 + 索引 → 英文节选增量翻译 → 14 天修剪。
// 与主采集解耦：本步任何失败由调用方捕获，主 feed 照常下发（摘要先行）。
//
// 落盘格式（data/content/，与 feed.json 同目录下发）：
//   index.json            {version, generated_at, retention_days,
//                          shards:{日期:{file,count,bytes}},
//                          items:{id:{day,status,reason?,tries?,retry_after?}},
//                          quota:{day,used,limit}}
//   content-YYYY-MM-DD.json {version, date, generated_at,
//                          items:{id:{id,media,url,lang,fetched_at,basis,
//                            points,key_numbers,excerpt,excerpt_chars,
//                            verbatim_chars,body_chars,needs_translation,
//                            points_zh?,excerpt_zh?,translated_at?}}}
// 主 feed 只带 id->分片日映射（feed.content），前端点开阅读页才懒加载分片。
//
// 配额口径：150 为每日新增抓取尝试上限（北京时间计日，含失败与重试），
// 超额顺延次日；已缓存成功条目永不重抓、不占配额。先记账落盘再抓取，
// deadline 未派发退账。软约束声明：配额状态存 index.json，index 丢失
// 则当日从零重计；单采集器假设，并发双跑可超额（先记账压小窗口）。
import { readFile, writeFile, rename, mkdir, readdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  CACHE_VERSION, RETENTION_DAYS, EXCERPT_MAX_CHARS, emptyCache, pruneCache,
  selectForCache, planFetch, fetchBodies, recordResult,
} from './content-cache.mjs';
import { dayKeyBj, shiftDay } from './core.mjs';

export const CONTENT_DAILY_LIMIT = 150;
const MAX_TRANSLATE_ENTRIES_PER_RUN = 60;   // 单轮翻译条目封顶，余量下轮补
const MAX_TRANSLATION_TRIES = 5;            // 译文质量门反复不过则放弃，保留原文

export function shardFileName(day) { return `content-${day}.json`; }
export function contentDir(dataDir) { return join(dataDir, 'content'); }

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

// 读存量分片 + 索引并修剪过期。分片文件缺失/损坏时，其 ok 索引条目
// 一并撤销（否则前端按索引取分片必 404 且永不重抓），条目回到可抓池。
export async function loadContentCache(dir, { now = Date.now(), retentionDays = RETENTION_DAYS } = {}) {
  const cache = emptyCache();
  const today = dayKeyBj(now);
  const idx = await readJson(join(dir, 'index.json'), null);
  if (idx && idx.version === CACHE_VERSION) {
    cache.index = idx.items || {};
    cache.quota = idx.quota || null;
    for (const day of Object.keys(idx.shards || {})) {
      const shard = await readJson(join(dir, shardFileName(day)), null);
      if (shard?.items) cache.shards[day] = shard.items;
    }
  }
  for (const [id, e] of Object.entries(cache.index)) {
    if (e.status === 'ok' && !cache.shards[e.day]?.[id]) delete cache.index[id];
  }
  const beforeDays = new Set(Object.keys(cache.shards));
  pruneCache(cache, today, retentionDays);
  const expiredFiles = [];
  let files = [];
  try { files = await readdir(dir); } catch { files = []; }
  const keepFrom = shiftDay(today, -(retentionDays - 1));
  for (const f of files) {
    const m = f.match(/^content-(\d{4}-\d{2}-\d{2})\.json$/);
    if (m && m[1] < keepFrom) expiredFiles.push(f);
  }
  const prunedDays = [...beforeDays].filter(d => !(d in cache.shards));
  return { cache, expiredFiles, prunedDays };
}

// 只写脏分片（本轮新增/翻译更新的日期），删过期分片，索引每轮重写。
export async function saveContentCache(dir, cache, { now = Date.now(), retentionDays = RETENTION_DAYS, dirtyDays = new Set(), expiredFiles = [] } = {}) {
  await mkdir(dir, { recursive: true });
  const shardMeta = {};
  for (const [day, items] of Object.entries(cache.shards)) {
    const file = shardFileName(day);
    let bytes = null;
    if (dirtyDays.has(day)) {
      bytes = await writeJsonAtomic(join(dir, file), {
        version: CACHE_VERSION, date: day,
        generated_at: new Date(now).toISOString(), items,
      });
    }
    shardMeta[day] = { file, count: Object.keys(items).length, bytes };
  }
  // 未改动分片补齐 bytes（读文件大小口径以序列化长度近似即可，前端不用）
  for (const [day, meta] of Object.entries(shardMeta)) {
    if (meta.bytes == null) meta.bytes = Buffer.byteLength(JSON.stringify(cache.shards[day]));
  }
  for (const f of expiredFiles) await unlink(join(dir, f)).catch(() => {});
  await writeJsonAtomic(join(dir, 'index.json'), {
    version: CACHE_VERSION,
    generated_at: new Date(now).toISOString(),
    retention_days: retentionDays,
    shards: shardMeta,
    items: cache.index,
    quota: cache.quota,
  });
  return shardMeta;
}

// 主 feed 下发的索引：仅 ok 条目的 id->分片日 + 分片清单，不带正文。
export function buildFeedContentIndex(cache, { now = Date.now(), retentionDays = RETENTION_DAYS } = {}) {
  const items = {};
  for (const [id, e] of Object.entries(cache.index)) if (e.status === 'ok') items[id] = e.day;
  const shards = Object.entries(cache.shards)
    .map(([date, shardItems]) => ({ date, file: shardFileName(date), count: Object.keys(shardItems).length }))
    .sort((a, b) => (a.date < b.date ? 1 : -1));
  return {
    version: CACHE_VERSION,
    generated_at: new Date(now).toISOString(),
    retention_days: retentionDays,
    index: 'content/index.json',
    shards,
    items,
  };
}

// 英文节选增量翻译：扫分片中 needs_translation 且未译者（新分片优先），
// 要点+节选段落一次性送翻译管线；整条全段成功才落译文，失败计次、
// 达上限放弃（保留英文原文，前端可切换）。返回统计并标记脏分片。
async function translatePending(cache, translateTexts, { now, dirtyDays }) {
  const stats = { translated: 0, pending: 0, failed: 0, requests: 0 };
  if (!translateTexts) {
    for (const shard of Object.values(cache.shards))
      for (const e of Object.values(shard)) if (e.needs_translation && !e.excerpt_zh) stats.pending++;
    return stats;
  }
  const entries = [];
  for (const day of Object.keys(cache.shards).sort().reverse()) {
    for (const e of Object.values(cache.shards[day])) {
      if (e.needs_translation && !e.excerpt_zh && (e.translation_tries || 0) < MAX_TRANSLATION_TRIES)
        entries.push({ day, entry: e });
    }
  }
  stats.pending = entries.length;
  const todo = entries.slice(0, MAX_TRANSLATE_ENTRIES_PER_RUN);
  if (!todo.length) return stats;
  const segments = [];
  const spans = todo.map(({ entry }) => {
    const start = segments.length;
    for (const p of entry.points || []) segments.push(p.text);
    for (const t of entry.excerpt || []) segments.push(t);
    return { start, points: (entry.points || []).length, total: segments.length - start };
  });
  const { texts, stats: tStats } = await translateTexts(segments);
  stats.requests = tStats?.g_requests || 0;
  todo.forEach(({ day, entry }, i) => {
    const { start, points: nPoints, total } = spans[i];
    const zh = texts.slice(start, start + total);
    // 译文封顶：points_zh+excerpt_zh 总量 ≤600 字（与逐字预算同顶），
    // 超限整条作废保留原文——译文不得成为绕过封顶的后门。
    const zhChars = zh.reduce((a, x) => a + String(x || '').length, 0);
    if (total > 0 && zh.every(x => x) && zhChars <= EXCERPT_MAX_CHARS) {
      entry.points_zh = (entry.points || []).map((p, j) => ({ text: zh[j], source: p.source }));
      entry.excerpt_zh = zh.slice(nPoints);
      entry.needs_translation = false;
      entry.translated_at = new Date(now).toISOString();
      delete entry.translation_tries;
      stats.translated++;
    } else {
      entry.translation_tries = (entry.translation_tries || 0) + 1;
      stats.failed++;
    }
    dirtyDays.add(day);
  });
  stats.pending -= stats.translated;
  return stats;
}

export async function runContentCache({
  items, rights, dataDir, now = Date.now(),
  dailyLimit = CONTENT_DAILY_LIMIT, retentionDays = RETENTION_DAYS,
  translateTexts = null, fetchImpl = fetch,
  concurrency = 6, timeoutMs = 8000, deadlineMs = 120000, selectLimit = 400,
} = {}) {
  // 白名单缺失/损坏 fail-closed：宁可整步不抓，不可无定性抓正文。
  if (!rights || typeof rights !== 'object' || !rights.sources || !Object.keys(rights.sources).length) {
    return { skipped: 'no_rights_file', stats: null, feedContent: null };
  }
  // 配额上限硬钳 0–150：调用方传再大也不超（0=只下发存量索引不抓取）
  dailyLimit = Math.min(CONTENT_DAILY_LIMIT, Math.max(0, Math.floor(dailyLimit) || 0));
  const dir = contentDir(dataDir);
  const { cache, expiredFiles } = await loadContentCache(dir, { now, retentionDays });
  const today = dayKeyBj(now);
  if (!cache.quota || cache.quota.day !== today)
    cache.quota = { day: today, used: 0, limit: dailyLimit };
  cache.quota.limit = dailyLimit;
  const remaining = Math.max(0, dailyLimit - (cache.quota.used || 0));

  const picked = selectForCache(items, { limit: selectLimit, now, rights });
  const plan = planFetch(cache, picked, now).slice(0, remaining);
  // 先记账后抓取：配额先落盘再派发，进程中途崩溃也已计数（宁可少抓
  // 不可超额）；记账落盘失败则整步抛错不抓。deadline 未派发者事后退账。
  if (plan.length) {
    cache.quota.used = (cache.quota.used || 0) + plan.length;
    await saveContentCache(dir, cache, { now, retentionDays, dirtyDays: new Set(), expiredFiles: [] });
  }
  // deadline 按真实时钟起算（now 是逻辑时间，补跑/测试时可能已过去）
  const results = plan.length
    ? await fetchBodies(plan, { fetchImpl, concurrency, timeoutMs, deadlineAt: Date.now() + deadlineMs })
    : new Map();
  const byId = new Map(plan.map(p => [p.it.id, p.it]));
  const dirtyDays = new Set();
  let ok = 0, fail = 0;
  const failReasons = {};
  for (const [id, result] of results) {
    const item = byId.get(id);
    recordResult(cache, item, result, now);
    if (result.ok) { ok++; dirtyDays.add(item.date || today); }
    else { fail++; failReasons[result.reason] = (failReasons[result.reason] || 0) + 1; }
  }
  // 退账：deadline 未派发者不占配额、顺延下轮（已派发含失败照计）。
  cache.quota.used = Math.max(0, (cache.quota.used || 0) - (plan.length - results.size));

  const translation = await translatePending(cache, translateTexts, { now, dirtyDays });
  await saveContentCache(dir, cache, { now, retentionDays, dirtyDays, expiredFiles });

  const indexedOk = Object.values(cache.index).filter(e => e.status === 'ok').length;
  const stats = {
    picked: picked.length, planned: plan.length, attempted: results.size,
    ok, fail, fail_reasons: failReasons,
    quota_day: today, quota_used: cache.quota.used, quota_limit: dailyLimit,
    quota_remaining: Math.max(0, dailyLimit - cache.quota.used),
    translated: translation.translated, translation_pending: translation.pending,
    translation_failed: translation.failed, translation_requests: translation.requests,
    shards: Object.keys(cache.shards).length, indexed_ok: indexedOk,
  };
  return { skipped: null, stats, feedContent: buildFeedContentIndex(cache, { now, retentionDays }) };
}
