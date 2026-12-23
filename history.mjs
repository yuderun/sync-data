// 热榜归档：事件热度历史落盘原型（未接生产，默认关）。
// 事件输入必须来自聚类供数（稳定 key + media_count/item_count/coverage）；
// 聚类供数就绪前不得以单条新闻冒充事件开启，见 collect.mjs 的开关口径。
// 格式：history.json = {version:1, days:{'YYYY-MM-DD':{events:[...], updated_at}}}
// 每条事件记录：{key, title, media_count, item_count, heat, first_seen, last_seen, coverage}
// key 为事件稳定键（代表条目 id 或标题指纹），同一事件跨天同 key。
// 聚合：每轮把当前事件快照并入当天记录（heat 取当天峰值，last_seen 刷新）；
// 查询：today / yesterday / week（近 7 天按 key 聚合，heat 取峰值+天数加权）。
import { dayKeyBj, shiftDay } from './core.mjs';

export function emptyHistory() {
  return { version: 1, days: {} };
}

// events: [{key, title, items:[...] 或 media_count/item_count, heat, coverage}]
// heat 缺省 = media_count*10 + item_count（多家覆盖优先，与热榜口径一致，可替换）。
export function recordDay(history, events, now = Date.now()) {
  const day = dayKeyBj(now);
  const bucket = history.days[day] || (history.days[day] = { events: [], updated_at: null });
  const byKey = new Map(bucket.events.map(e => [e.key, e]));
  for (const ev of events) {
    const mediaCount = ev.media_count ?? new Set((ev.items || []).map(i => i.media)).size;
    const itemCount = ev.item_count ?? (ev.items || []).length;
    const heat = ev.heat ?? (mediaCount * 10 + itemCount);
    const prev = byKey.get(ev.key);
    if (prev) {
      prev.heat = Math.max(prev.heat, heat);
      prev.media_count = Math.max(prev.media_count, mediaCount);
      prev.item_count = Math.max(prev.item_count, itemCount);
      prev.last_seen = new Date(now).toISOString();
      if (ev.title) prev.title = ev.title;
      if (ev.coverage) prev.coverage = ev.coverage;
    } else {
      const rec = {
        key: ev.key, title: ev.title || '',
        media_count: mediaCount, item_count: itemCount, heat,
        coverage: ev.coverage || null,
        first_seen: new Date(now).toISOString(),
        last_seen: new Date(now).toISOString(),
      };
      bucket.events.push(rec); byKey.set(ev.key, rec);
    }
  }
  bucket.events.sort((a, b) => b.heat - a.heat);
  bucket.updated_at = new Date(now).toISOString();
  return history;
}

export function pruneHistory(history, retentionDays = 14, now = Date.now()) {
  const today = dayKeyBj(now);
  const keep = new Set();
  for (let i = 0; i < retentionDays; i++) keep.add(shiftDay(today, -i));
  for (const day of Object.keys(history.days)) if (!keep.has(day)) delete history.days[day];
  return history;
}

// window: 'today' | 'yesterday' | 'week'；返回按 heat 降序的事件记录（带 rank）。
export function queryHistory(history, window, now = Date.now(), limit = 16) {
  const today = dayKeyBj(now);
  let days;
  if (window === 'today') days = [today];
  else if (window === 'yesterday') days = [shiftDay(today, -1)];
  else if (window === 'week') days = Array.from({ length: 7 }, (_, i) => shiftDay(today, -i));
  else throw new Error(`unknown window: ${window}`);

  const byKey = new Map();
  for (const day of days) {
    for (const e of history.days[day]?.events || []) {
      const prev = byKey.get(e.key);
      if (!prev) byKey.set(e.key, { ...e, days_seen: 1, peak_day: day });
      else {
        prev.days_seen++;
        if (e.heat > prev.heat) { prev.heat = e.heat; prev.title = e.title; prev.peak_day = day; }
        prev.media_count = Math.max(prev.media_count, e.media_count);
        prev.item_count = Math.max(prev.item_count, e.item_count);
        if (e.last_seen > prev.last_seen) prev.last_seen = e.last_seen;
        if (e.first_seen < prev.first_seen) prev.first_seen = e.first_seen;
      }
    }
  }
  // 一周榜：持续多天的事件加权（每天 +5），单日峰值仍是主序
  const rows = [...byKey.values()].map(e => ({
    ...e, score: e.heat + (window === 'week' ? (e.days_seen - 1) * 5 : 0),
  }));
  rows.sort((a, b) => b.score - a.score || b.heat - a.heat || String(a.key).localeCompare(String(b.key)));
  return rows.slice(0, limit).map((e, i) => ({ rank: i + 1, ...e }));
}
