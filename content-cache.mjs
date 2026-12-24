// 正文节选缓存：精选条目增量抓原文页提取正文，提炼为要点 + 关键数字 +
// 限长节选，按日分片缓存 14 天，前端二级页懒加载分片。
// 红线：付费墙不绕；源权利白名单（content-rights.json）逐源定性，
// 计量/混合付费墙与未核源只用摘要、明示禁转载与硬付费墙排除；
// 条目 URL 域名须与源站一致，二次转载/聚合跳转不抓；
// 不做逐字全文镜像——节选总量封顶且标注来源、链回原文；提取失败降级摘要。
// 编排（配额/落盘/索引/翻译/修剪）在 content-orchestrate.mjs。
import { pointsExcluded } from './enrich.mjs';
import { UA, fetchGuarded } from './core.mjs';

export const CACHE_VERSION = 1;
export const RETENTION_DAYS = 14;
export const EXCERPT_MAX_CHARS = 600;      // 节选逐字总量封顶
export const EXCERPT_MAX_RATIO = 0.25;     // 且不超过原文 25%
export const MIN_BODY_CHARS = 300;         // 低于此判提取失败/短讯降级

/* ---------- 0. 源权利白名单判定 ---------- */
// rights 为 content-rights.json 解析结果。判定顺序：排除媒体/域名 >
// 源级定性 > 未知源默认（summary_only，未核不抓）。full 源还要过
// 域名关：URL host 不在源站 hosts 内（二次转载/聚合/跳转）降为仅摘要。
export function hostMatches(host, hosts) {
  const h = String(host || '').toLowerCase();
  return (hosts || []).some(x => h === x || h.endsWith('.' + x));
}
export function rightsFor(item, rights) {
  if (!rights || typeof rights !== 'object' || !rights.sources)
    return { access: 'summary_only', reason: 'no_rights_file', hosts: [] };
  let host = '';
  try { host = new URL(item.url).hostname.toLowerCase(); } catch { /* 无效 URL 下方域名关拦截 */ }
  if ((rights.excluded_media || []).includes(item.media) || hostMatches(host, rights.excluded_domains))
    return { access: 'exclude', reason: 'excluded_list', hosts: [] };
  const entry = rights.sources[item.source];
  // 未知源恒仅摘要：default 字段即使误写 full 也不放行（fail-closed，
  // 定性必须逐源人工核，见 CONTRACT.md §8）；default=exclude 时从严。
  if (!entry) return { access: rights.default === 'exclude' ? 'exclude' : 'summary_only', reason: 'unreviewed_source', hosts: [] };
  if (!['full', 'summary_only', 'exclude'].includes(entry.access))
    return { access: 'summary_only', reason: 'invalid_access', hosts: [] };
  if (entry.access !== 'full') return { access: entry.access, reason: entry.reason || '', hosts: entry.hosts || [] };
  if (!Array.isArray(entry.hosts) || !entry.hosts.length)
    return { access: 'summary_only', reason: 'no_hosts', hosts: [] };
  if (!host || !hostMatches(host, entry.hosts))
    return { access: 'summary_only', reason: 'host_mismatch', hosts: entry.hosts || [] };
  return { access: 'full', reason: entry.reason || '', hosts: entry.hosts || [] };
}

/* ---------- 1. 精选选取：谁值得抓正文 ---------- */
// 打分可解释：外媒看中国、时效、摘要信息量、配图、板块多样性；
// 同源封顶防刷屏；排除清单、白名单非 full、无链接条目不入选。
// fail-closed：rights 缺失/损坏时恒返回空选取，绝不无定性抓正文
// （编排层另有整步跳过，这里是第二道闸）。
export function selectForCache(items, { limit = 150, perMediaCap = 12, now = Date.now(), rights = null } = {}) {
  if (!rights || typeof rights !== 'object' || !rights.sources ||
      !Object.keys(rights.sources).length) return [];
  const scored = [];
  for (const it of items || []) {
    if (!it.url || pointsExcluded(it)) continue;
    const r = rightsFor(it, rights);
    if (r.access !== 'full') continue;
    const hosts = r.hosts;
    if (/\/(video|live|gallery|podcast|videos|watch)\b/i.test(it.url)) continue;
    if (it.ts && now - it.ts > 72 * 3600000) continue; // 年龄门 72h
    let score = 0; const why = [];
    if (it.china_watch) { score += 40; why.push('外媒看中国'); }
    const ageH = Math.max(0, (now - (it.ts || now)) / 3600000);
    const fresh = Math.max(0, 30 - ageH); score += fresh;
    if (ageH < 6) why.push('6小时内');
    const sumLen = (it.summary_zh || it.summary || '').length;
    score += Math.min(15, sumLen / 40);
    if (sumLen >= 300) why.push('长摘要');
    if (it.image) score += 5;
    if (['finance', 'tech', 'mil', 'energy'].includes(it.cat)) score += 5;
    scored.push({ it, score: Math.round(score * 10) / 10, why, hosts });
  }
  scored.sort((a, b) => b.score - a.score);
  const perMedia = new Map(); const picked = [];
  const pickedTopics = new Set();
  for (const s of scored) {
    if (picked.length >= limit) break;
    // 同源封顶合并计数：china_watch 不再单独计数翻倍——旧口径单媒体
    // 最多占 8+16=24 席（近六分之一日额度，自由时报分片 20 条实证）。
    const n = perMedia.get(s.it.media) || 0;
    if (n >= perMediaCap) continue;
    // 同题只占一席抓取席位（条目本身不删、多家对照不受影响）：
    // topic_key 同组者只取分最高一家抓正文，省下席位给其他事件。
    if (s.it.topic_key && pickedTopics.has(s.it.topic_key)) continue;
    perMedia.set(s.it.media, n + 1);
    if (s.it.topic_key) pickedTopics.add(s.it.topic_key);
    picked.push(s);
  }
  return picked;
}

/* ---------- 2. 正文提取：HTML -> 段落（纯函数，可测） ---------- */
const BOILER = /(cookie|subscribe|sign up|newsletter|advertis|copyright|all rights reserved|related articles|read more|share this|follow us|隐私|版权所有|订阅|广告|相关阅读|分享到)/i;
// 付费墙标记（审查补全）：订阅/注册/会员门槛的常见话术。宁可误降级
// 摘要，不可把付费正文当免费抓。'premium' 只认语境搭配（裸词会误伤
// 保险费率等正文）；'register' 只认 register to read/continue 搭配。
const PAYWALL = /(subscribe (now )?to (read|continue|keep reading)|subscribe for unlimited access|unlimited access (to|for)|sign in to continue|log in to read|sign up to (read|continue)|register to (read|continue)|for subscribers( only)?|subscribers only|subscriber[- ]only|subscriber exclusive|exclusive to subscribers|already a subscriber|members[- ]only|only for members|premium (content|article|story|subscribers?)|this (article|story|content) is (for )?premium|article limit|付费订阅|订阅后阅读|登录后(阅读|查看)|注册后(阅读|查看)|会员专享|会员专属|付费阅读|开通会员|本文为付费|订阅会员|仅限会员)/i;
// 结构化标记：JSON-LD isAccessibleForFree:false / 付费墙 class/id。
const PAYWALL_STRUCT = /"isAccessibleForFree"\s*:\s*(false|"false"|"False")/i;
const PAYWALL_CLASS = /(?:class|id)\s*=\s*"[^"]*(paywall|subscriber[-_ ]?only|premium[-_ ]?content|metered[-_ ]?content)[^"]*"/i;

export function extractBody(html) {
  const raw = String(html || '');
  // 结构化付费标记在原始 HTML 上查（JSON-LD 在 script 里，剥离后就没了）
  if (PAYWALL_STRUCT.test(raw) || PAYWALL_CLASS.test(raw))
    return { ok: false, reason: 'paywall', paras: [] };
  let s = raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<header[\s\S]*?<\/header>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<aside[\s\S]*?<\/aside>/gi, ' ');
  // 优先 article/main 区域；付费墙话术只在正文区域内判定——页眉页脚的
  // 订阅推广（免费站也有）不误杀整篇，正文区内的门槛话术才算数。
  const main = s.match(/<article[\s\S]*?<\/article>/i) || s.match(/<main[\s\S]*?<\/main>/i);
  if (main) s = main[0];
  const visibleText = s.replace(/<[^>]+>/g, ' ');
  if (PAYWALL.test(visibleText)) return { ok: false, reason: 'paywall', paras: [] };
  const paras = [];
  for (const m of s.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)) {
    const t = m[1].replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/\s+/g, ' ').trim();
    if (t.length < 40) continue;              // 导航/图注短段
    if (BOILER.test(t) && t.length < 160) continue;
    if (!paras.includes(t)) paras.push(t);
  }
  const chars = paras.reduce((a, p) => a + p.length, 0);
  if (chars < MIN_BODY_CHARS) return { ok: false, reason: chars ? 'too_short' : 'no_body', paras, chars };
  return { ok: true, reason: 'ok', paras, chars };
}

/* ---------- 3. 提炼：要点 + 关键数字 + 限长节选 ---------- */
// 确定性版：要点为正文信息密度挑句（逐字短句，标注口径）；
// 节选取首段+信息段，总量 ≤600 字且 ≤原文 25%，段间省略标记。
// 模型版（自有表述）接口预留：传入 llm 时走校验门，失败回落确定性版。
const NUM_RE2 = /\$?\d[\d,]*(?:\.\d+)?\s*(?:%|％|percent|billion|million|trillion|人|起|例|年|岁|亿美元|万美元|亿元|万元|亿|万|家|辆|架|艘|枚|个|次|天|小时|公里|吨|美元|英镑)/gi;
function bodyPoints(paras, media, budget) {
  const sents = [];
  for (const p of paras)
    for (const s of p.split(/(?<=[。！？；])\s*|(?<=[.!?])\s+(?=[A-Z0-9"“'(])/)) {
      const t = s.trim().replace(/[。；.!?]+$/, '');
      if (t.length >= 12 && t.length <= 320) sents.push(t);
    }
  const scored = sents.map(t => ({ t, sc: (/\d/.test(t) ? 3 : 0) + (t.length >= 18 && t.length <= 120 ? 1 : 0) }))
    .sort((a, b) => b.sc - a.sc || a.t.length - b.t.length);
  const picked = []; let used = 0;
  for (const c of scored) {
    if (picked.length >= 3) break;
    const room = budget - used;
    if (room < 40) break;
    const text = c.t.length <= room ? c.t : c.t.slice(0, room - 1) + '…';
    picked.push({ text, source: media }); used += text.length;
  }
  return { picked, used };
}
export function distill(item, body) {
  const paras = body.paras;
  const budget = Math.min(EXCERPT_MAX_CHARS, Math.floor(body.chars * EXCERPT_MAX_RATIO));
  // key_numbers 也是逐字摘录，先占预算（封顶预算 10%），余量给要点+节选
  const nums = new Map();
  for (const m of paras.join(' ').matchAll(NUM_RE2)) {
    const k = m[0].replace(/\s+/g, ' ');
    if (!nums.has(k)) nums.set(k, item.media);
  }
  const keyNumbers = []; let knChars = 0;
  const knCap = Math.floor(budget * 0.1);
  for (const [num, media] of nums) {
    if (keyNumbers.length >= 5 || knChars + num.length > knCap) break;
    keyNumbers.push({ num, media }); knChars += num.length;
  }
  const textBudget = Math.max(0, budget - knChars);
  const { picked: points, used: pointsChars } = bodyPoints(paras, item.media, Math.floor(textBudget * 0.5)); // 要点≤50%预算，给节选留底
  const cap = Math.max(0, textBudget - pointsChars);
  const excerptParas = []; let used = 0;
  const ranked = paras.map((p, i) => ({ p, i, s: (i === 0 ? 50 : 0) + (p.match(/\d/g) || []).length * 2 + Math.min(20, p.length / 20) }))
    .sort((a, b) => b.s - a.s);
  for (const r of ranked) {
    const room = cap - used;
    if (room < 40) break;
    // 省略号计入预算：截断时正文只取 room-1 字 + '…'，总量不超 room
    const text = r.p.length <= room ? r.p : r.p.slice(0, room - 1) + '…';
    excerptParas.push({ i: r.i, text });
    used += text.length;
  }
  excerptParas.sort((a, b) => a.i - b.i);
  const verbatim = used + pointsChars + knChars;
  if (verbatim > budget) throw new Error('verbatim budget exceeded');
  return {
    basis: 'extractive', points,
    key_numbers: keyNumbers,
    excerpt: excerptParas.map(e => e.text),
    excerpt_chars: used, verbatim_chars: verbatim, body_chars: body.chars,
    needs_translation: item.lang !== 'zh',
  };
}

/* ---------- 4. 分片缓存：14 天、增量、失败退避 ---------- */
// shard 按北京时间日期：content-YYYY-MM-DD.json，前端按条目 date 懒加载对应分片；
// index 只含 id->shard 映射与状态，主包不带正文。
export function emptyCache() { return { version: CACHE_VERSION, shards: {}, index: {}, quota: null }; }

export function pruneCache(cache, todayStr, retentionDays = RETENTION_DAYS) {
  const keep = new Set();
  const base = Date.parse(todayStr + 'T00:00:00Z');
  for (let i = 0; i < retentionDays; i++)
    keep.add(new Date(base - i * 86400000).toISOString().slice(0, 10));
  for (const day of Object.keys(cache.shards)) if (!keep.has(day)) delete cache.shards[day];
  for (const [id, e] of Object.entries(cache.index)) if (!keep.has(e.day)) delete cache.index[id];
  return cache;
}

// 增量计划：只抓未缓存/失败退避到期者；已成功永不重抓（同 id 内容不变）。
export function planFetch(cache, picked, now = Date.now()) {
  return picked.filter(({ it }) => {
    const e = cache.index[it.id];
    if (!e) return true;
    if (e.status === 'ok') return false;
    if ((e.tries || 0) >= 3) return false; // 放弃（JSON 安全，不靠 Infinity）
    return (e.retry_after || 0) <= now;
  });
}

export function recordResult(cache, item, result, now = Date.now()) {
  const fetchDay = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
  const day = result.ok ? (item.date || fetchDay) : fetchDay;
  if (result.ok) {
    (cache.shards[day] ||= {})[item.id] = {
      id: item.id, media: item.media, url: item.url, lang: item.lang,
      fetched_at: new Date(now).toISOString(), ...result.distilled,
    };
    cache.index[item.id] = { day, status: 'ok' };
  } else {
    const prev = cache.index[item.id];
    const tries = (prev?.tries || 0) + 1;
    cache.index[item.id] = {
      day, status: 'fail', reason: result.reason, tries,
      retry_after: tries >= 3 ? null : now + (tries === 1 ? 6 : 24) * 3600000,
    };
  }
  return cache;
}

// 生产采集侧抓取：并发封顶、单页超时、整体 deadline、失败不阻塞主采集。
// deadline 后未派发的条目不出现在结果 Map 中（不计配额、下轮再排）。
// 重定向落点域名不在白名单 hosts 内即判 host_mismatch，不读正文；
// 非 HTML 内容类型直接判失败。单页响应流式封顶 2MB。
export async function fetchBodies(plan, { fetchImpl = fetch, concurrency = 6, timeoutMs = 8000, deadlineAt = Infinity } = {}) {
  const out = new Map(); let i = 0;
  async function worker() {
    while (i < plan.length) {
      if (Date.now() >= deadlineAt) return;
      const entry = plan[i++];
      const { it } = entry;
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), timeoutMs);
      try {
        const r = await fetchGuarded(fetchImpl, it.url, { signal: ctl.signal, headers: { 'user-agent': UA } }); // 逐跳校验重定向，防跳内网
        if (!r.ok) { clearTimeout(t); out.set(it.id, { ok: false, reason: 'http_' + r.status }); continue; }
        if (entry.hosts?.length && r.url) {
          let finalHost = '';
          try { finalHost = new URL(r.url).hostname.toLowerCase(); } catch { /* 落点不可解析按不匹配处理 */ }
          if (!hostMatches(finalHost, entry.hosts)) {
            clearTimeout(t);
            out.set(it.id, { ok: false, reason: 'host_mismatch' });
            continue;
          }
        }
        const ctype = r.headers?.get?.('content-type') || '';
        if (ctype && !/text\/html|application\/xhtml|text\/plain/i.test(ctype)) {
          clearTimeout(t);
          out.set(it.id, { ok: false, reason: 'content_type' });
          continue;
        }
        let text = ''; const reader = r.body?.getReader();
        if (reader) { const dec = new TextDecoder(); let bytes = 0;
          for (;;) { const { done, value } = await reader.read(); if (done) break;
            bytes += value.length; if (bytes > 2000000) { await reader.cancel(); break; }
            text += dec.decode(value, { stream: true }); }
        } else text = (await r.text()).slice(0, 2000000);
        clearTimeout(t);
        const body = extractBody(text);
        out.set(it.id, body.ok ? { ok: true, distilled: distill(it, body) } : { ok: false, reason: body.reason });
      } catch (e) {
        clearTimeout(t);
        out.set(it.id, { ok: false, reason: e.name === 'AbortError' ? 'timeout' : 'fetch_error' });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, plan.length) }, worker));
  return out;
}
