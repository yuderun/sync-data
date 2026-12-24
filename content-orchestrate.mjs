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
// 配额口径：150 为每日新增抓取尝试上限（北京时间计日），超额顺延次日；
// 已缓存成功条目永不重抓、不占配额。先记账落盘再抓取，deadline 未派发
// 退账。软约束声明：配额状态存 index.json，index 丢失则当日从零重计；
// 单采集器假设，并发双跑可超额（先记账压小窗口）。
//
// 节奏（3.4，整合外部候选 P2-04 quotaPacingAllowance 思路）：旧机制
// 无节奏，北京时间 00:00 第一轮就把全天 150 次派发烧光，白天新条目
// planned 恒 0（2026-12-24 实证）。现按北京时间线性释放：通用池 80%
// + 突发池 20%（只供 1 小时内新条目/3 小时内外媒看中国），每轮封顶
// 8 次。确定性失败（paywall/403/域名不符/非 HTML/无正文/过短）记账
// 打五折——防滥抓靠失败退避 6h→24h 与 tries 上限 3，不靠烧配额；
// 退账有日封顶，防失败循环套利。记账以半次为单位（used2），
// quota.used 保持尝试数口径（可为 x.5）。
import { readFile, writeFile, rename, mkdir, readdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  CACHE_VERSION, RETENTION_DAYS, EXCERPT_MAX_CHARS, emptyCache, pruneCache,
  selectForCache, planFetch, fetchBodies, recordResult,
} from './content-cache.mjs';
import { dayKeyBj, shiftDay } from './core.mjs';

export const CONTENT_DAILY_LIMIT = 150;
export const CONTENT_MAX_PER_RUN = 8;       // 每轮派发封顶，额度摊到全天
// 一次性补偿额度（2026-12-24）：当日额度在节奏机制上线前已被旧机制
// 于午夜耗尽，白天新条目无额度可用；当日 16:00 后补发 80 次尝试
// （通用池口径），16:00–24:00 线性释放、每轮封顶不变。日期门控，
// 次日起自动失效，恢复 150/日正常节奏，不构成永久提额。
const ONE_OFF_BONUS = { day: '2026-12-24', attempts: 80, releaseStartMin: 16 * 60 };
export function oneOffBonus(now = Date.now()) {
  if (dayKeyBj(now) !== ONE_OFF_BONUS.day) return { attempts: 0, general_released: 0 };
  const dayStart = Date.parse(`${ONE_OFF_BONUS.day}T00:00:00+08:00`);
  const elapsed = (now - dayStart) / 60000;
  if (elapsed < ONE_OFF_BONUS.releaseStartMin) return { attempts: 0, general_released: 0 };
  const frac = Math.min(1, (elapsed - ONE_OFF_BONUS.releaseStartMin) /
    (1440 - ONE_OFF_BONUS.releaseStartMin));
  return {
    attempts: ONE_OFF_BONUS.attempts,
    // 已耗额度全记在通用池，释放曲线以当日基础额度为起点累加，
    // 否则通用池放行线要到傍晚才追上已耗量、补偿落不了地。
    general_released: CONTENT_DAILY_LIMIT + Math.floor(ONE_OFF_BONUS.attempts * frac),
  };
}
const BURST_SHARE = 0.2;                    // 突发活口占日额度比例
const MAX_REFUND2_PER_DAY = 60;             // 失败打折退账日封顶（半次单位，=30 次）
const DETERMINISTIC_FAIL = new Set(['paywall', 'http_403', 'host_mismatch', 'content_type', 'no_body', 'too_short']);
const MAX_TRANSLATE_ENTRIES_PER_RUN = 60;   // 单轮翻译条目封顶，余量下轮补
const MAX_TRANSLATION_TRIES = 5;            // 译文质量门反复不过则放弃，保留原文
const MAX_ABANDONED_REVIVE_PER_RUN = 5;     // 已放弃译文每轮复活尝试封顶

// 北京时间线性释放：通用池首轮 8 次启动突发，突发池首轮 2 次，
// 其后随当日已过分钟线性放行，封顶各自池上限（合计不超日额度）。
export function quotaPacingAllowance(now = Date.now(), dailyLimit = CONTENT_DAILY_LIMIT) {
  const limit = Math.max(0, Math.floor(Number(dailyLimit) || 0));
  const burstLimit = Math.round(limit * BURST_SHARE);
  const generalLimit = limit - burstLimit;
  if (!limit) return { elapsed_minutes: 0, allowed: 0, general_allowed: 0, burst_allowed: 0, general_limit: 0, burst_limit: 0 };
  const today = dayKeyBj(now);
  const dayStart = Date.parse(`${today}T00:00:00+08:00`);
  const elapsed = Math.max(0, Math.min(1440, (now - dayStart) / 60000));
  const generalAllowed = Math.min(generalLimit, 8 + Math.floor(generalLimit * elapsed / 1440));
  const burstAllowed = Math.min(burstLimit, 2 + Math.floor(burstLimit * elapsed / 1440));
  return {
    elapsed_minutes: Math.floor(elapsed),
    allowed: generalAllowed + burstAllowed,
    general_allowed: generalAllowed, burst_allowed: burstAllowed,
    general_limit: generalLimit, burst_limit: burstLimit,
  };
}

// 突发池资格：1 小时内新条目，或 3 小时内的外媒看中国（头条候选）。
export function burstEligible(it, now = Date.now()) {
  if (!it.ts) return false;
  const age = now - it.ts;
  return age < 3600 * 1000 || (!!it.china_watch && age < 3 * 3600 * 1000);
}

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
  const stats = { translated: 0, pending: 0, failed: 0, requests: 0, abandoned: 0 };
  if (!translateTexts) {
    for (const shard of Object.values(cache.shards))
      for (const e of Object.values(shard)) if (e.needs_translation && !e.excerpt_zh) {
        if ((e.translation_tries || 0) >= MAX_TRANSLATION_TRIES) stats.abandoned++;
        else stats.pending++;
      }
    return stats;
  }
  const entries = [];
  const abandoned = [];
  for (const day of Object.keys(cache.shards).sort().reverse()) {
    for (const e of Object.values(cache.shards[day])) {
      if (!e.needs_translation || e.excerpt_zh) continue;
      if ((e.translation_tries || 0) < MAX_TRANSLATION_TRIES) entries.push({ day, entry: e });
      else abandoned.push({ day, entry: e });
    }
  }
  stats.abandoned = abandoned.length;
  stats.pending = entries.length;
  // 已放弃者每轮限量复活尝试：旧逻辑译文超 600 字整条作废，19 条被
  // 静默吞掉（pending 显示 0）；截断修复后这类条目应能救回。复活
  // 排在正常队列之后、每轮封顶，真质量失败者不会饿死新条目。
  entries.push(...abandoned.slice(0, MAX_ABANDONED_REVIVE_PER_RUN));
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
    if (total > 0 && zh.every(x => x)) {
      // 译文封顶：points_zh+excerpt_zh 总量 ≤600 字（与逐字预算同顶），
      // 译文不得成为绕过封顶的后门。超限截断节选（要点优先保留），
      // 不再整条作废——旧逻辑整条作废使 19 条英文节选永无译文。
      let pointsZh = (entry.points || []).map((p, j) => ({ text: zh[j], source: p.source }));
      let excerptZh = zh.slice(nPoints);
      let used = pointsZh.reduce((a, p) => a + p.text.length, 0);
      if (used > EXCERPT_MAX_CHARS) {
        const kept = [];
        let u = 0;
        for (const p of pointsZh) {
          const room = EXCERPT_MAX_CHARS - u;
          if (room < 20) break;
          const text = p.text.length <= room ? p.text : p.text.slice(0, room - 1) + '…';
          kept.push({ ...p, text }); u += text.length;
        }
        pointsZh = kept; used = u;
      }
      const keptExcerpt = [];
      for (const para of excerptZh) {
        const room = EXCERPT_MAX_CHARS - used;
        if (room < 20) break;
        const text = para.length <= room ? para : para.slice(0, room - 1) + '…';
        keptExcerpt.push(text); used += text.length;
        if (text !== para) break;
      }
      excerptZh = keptExcerpt;
      entry.points_zh = pointsZh;
      entry.excerpt_zh = excerptZh;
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
  stats.pending = Math.max(0, stats.pending - stats.translated);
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
  // 一次性补偿只在满额口径下叠加；调用方主动降额/停抓时不绕过。
  const bonus = dailyLimit >= CONTENT_DAILY_LIMIT
    ? oneOffBonus(now) : { attempts: 0, general_released: 0 };
  const effectiveLimit = dailyLimit + bonus.attempts;
  const dir = contentDir(dataDir);
  const { cache, expiredFiles } = await loadContentCache(dir, { now, retentionDays });
  const today = dayKeyBj(now);
  if (!cache.quota || cache.quota.day !== today)
    cache.quota = { day: today, used: 0, limit: effectiveLimit, used2: 0, burst_used2: 0, refunded2: 0 };
  cache.quota.limit = effectiveLimit;
  // 半次记账迁移：旧 quota 只有 used（整数尝试数），used2 缺失时换算。
  if (!Number.isFinite(cache.quota.used2)) cache.quota.used2 = Math.round((cache.quota.used || 0) * 2);
  if (!Number.isFinite(cache.quota.burst_used2)) cache.quota.burst_used2 = 0;
  if (!Number.isFinite(cache.quota.refunded2)) cache.quota.refunded2 = 0;
  const quota = cache.quota;
  const pacing = quotaPacingAllowance(now, dailyLimit);
  if (bonus.attempts > 0) {
    pacing.general_allowed = Math.max(pacing.general_allowed, bonus.general_released);
    pacing.allowed = Math.min(effectiveLimit, pacing.general_allowed + pacing.burst_allowed);
  }
  const remainingAttempts = Math.max(0, Math.floor((effectiveLimit * 2 - quota.used2) / 2));
  const generalUsed = (quota.used2 - quota.burst_used2) / 2;
  const burstUsed = quota.burst_used2 / 2;
  const generalSlots = Math.max(0, Math.min(remainingAttempts,
    Math.floor(pacing.general_allowed - generalUsed), CONTENT_MAX_PER_RUN));
  const burstSlots = Math.max(0, Math.min(remainingAttempts - generalSlots,
    Math.floor(pacing.burst_allowed - burstUsed), CONTENT_MAX_PER_RUN - generalSlots));

  const picked = selectForCache(items, { limit: selectLimit, now, rights });
  const planAll = planFetch(cache, picked, now);
  const plan = planAll.slice(0, generalSlots);
  const burstPlan = [];
  if (burstSlots > 0) {
    const inPlan = new Set(plan.map(p => p.it.id));
    for (const p of planAll) {
      if (burstPlan.length >= burstSlots) break;
      if (inPlan.has(p.it.id) || !burstEligible(p.it, now)) continue;
      burstPlan.push(p);
    }
    plan.push(...burstPlan);
  }
  const burstIds = new Set(burstPlan.map(p => p.it.id));
  // 先记账后抓取：配额先落盘再派发，进程中途崩溃也已计数（宁可少抓
  // 不可超额）；记账落盘失败则整步抛错不抓。deadline 未派发者事后退账。
  if (plan.length) {
    quota.used2 += plan.length * 2;
    quota.burst_used2 += burstPlan.length * 2;
    quota.used = quota.used2 / 2;
    await saveContentCache(dir, cache, { now, retentionDays, dirtyDays: new Set(), expiredFiles: [] });
  }
  // deadline 按真实时钟起算（now 是逻辑时间，补跑/测试时可能已过去）
  const results = plan.length
    ? await fetchBodies(plan, { fetchImpl, concurrency, timeoutMs, deadlineAt: Date.now() + deadlineMs })
    : new Map();
  const byId = new Map(plan.map(p => [p.it.id, p.it]));
  const dirtyDays = new Set();
  let ok = 0, fail = 0, refunded2 = 0;
  const failReasons = {};
  for (const [id, result] of results) {
    const item = byId.get(id);
    recordResult(cache, item, result, now);
    if (result.ok) { ok++; dirtyDays.add(item.date || today); }
    else {
      fail++; failReasons[result.reason] = (failReasons[result.reason] || 0) + 1;
      // 确定性失败记账打五折（退半次），日退账封顶防套利；超时/网络
      // 类失败照计全额（源站真被打了）。退避与 tries 上限防滥抓不变。
      if (DETERMINISTIC_FAIL.has(result.reason) &&
          quota.refunded2 + refunded2 < MAX_REFUND2_PER_DAY) {
        refunded2 += 1;
        if (burstIds.has(id)) quota.burst_used2 = Math.max(0, quota.burst_used2 - 1);
      }
    }
  }
  // 退账：deadline 未派发者全额退账、顺延下轮；确定性失败退半次。
  const undispatched = plan.filter(p => !results.has(p.it.id));
  quota.used2 = Math.max(0, quota.used2 - undispatched.length * 2 - refunded2);
  quota.burst_used2 = Math.max(0, quota.burst_used2 -
    undispatched.filter(p => burstIds.has(p.it.id)).length * 2);
  quota.refunded2 += refunded2;
  quota.used = quota.used2 / 2;

  const translation = await translatePending(cache, translateTexts, { now, dirtyDays });
  await saveContentCache(dir, cache, { now, retentionDays, dirtyDays, expiredFiles });

  const indexedOk = Object.values(cache.index).filter(e => e.status === 'ok').length;
  const stats = {
    picked: picked.length, planned: plan.length, planned_burst: burstPlan.length,
    attempted: results.size,
    ok, fail, fail_reasons: failReasons,
    quota_day: today, quota_used: quota.used, quota_limit: effectiveLimit,
    quota_bonus: bonus.attempts,
    quota_remaining: Math.max(0, effectiveLimit - quota.used),
    quota_pacing_allowed: pacing.allowed,
    quota_pacing_remaining: Math.max(0, pacing.allowed - quota.used),
    quota_max_per_run: CONTENT_MAX_PER_RUN,
    quota_burst_allowed: pacing.burst_allowed,
    quota_burst_used: quota.burst_used2 / 2,
    quota_refunded: quota.refunded2 / 2,
    translated: translation.translated, translation_pending: translation.pending,
    translation_failed: translation.failed, translation_requests: translation.requests,
    translation_abandoned: translation.abandoned,
    shards: Object.keys(cache.shards).length, indexed_ok: indexedOk,
  };
  return { skipped: null, stats, feedContent: buildFeedContentIndex(cache, { now, retentionDays }) };
}
