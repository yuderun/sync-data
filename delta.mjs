// 增量差分协议（契约见 CONTRACT.md §5）：采集侧 makeDelta / 前端
// applyDelta 共用同一实现。本文件在 merged/ 与 content-cache/frontend/
// 各存一份逐字相同的副本（部署单元不同，无法跨目录 import），改一处
// 必须同步另一处，contract-test.mjs 校验一致。
// 核心：累计窗口差分——服务端每轮覆盖发布 feed-delta.json，内容是
// 「窗口基线 seq -> 当前 seq」的累计变化；窗口内任意本地 seq 都可直接
// 应用（upsert 整条目覆盖、delete 删除，幂等），窗口外/对账失败/版本
// 不符一律回落全量，绝不带病合并。对账用内容哈希（id+条目内容），
// 本地同 id 内容漂移也能抓住，不只比 id 集合。
export const DELTA_VERSION = 2; // v2: ITEM_HASH_FIELDS 补 title_zh_hans/summary_zh_hans/subcat/country/published_at（复审轮2）
export const DELTA_WINDOW_ROUNDS = 12;        // 5 分钟一轮 => 1 小时窗口
export const DELTA_FULL_RATIO = 0.4;          // upsert 超全量 40% 时建议直接全量

// FNV-1a 64，与 core.mjs hash64 同算法。
export function fnv64(str) {
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(String(str))) {
    h ^= BigInt(b); h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, '0');
}

// 条目内容哈希：只含会影响呈现的字段；采集侧内部字段（_raw/_ts/_weight）不入。
// 字段增减必须同步升 DELTA_VERSION，否则新旧端哈希口径不一致会对账失败回落全量（安全但费流量）。
export const ITEM_HASH_FIELDS = [
  'id', 'source', 'media', 'lang', 'cat', 'subcat', 'region', 'country',
  'title', 'title_zh', 'title_zh_hans', 'summary', 'summary_zh',
  'summary_zh_hans', 'url', 'image', 'ts', 'date', 'published_at',
  'china_watch', 'paywall', 'cs', 'hero', 'primary_links', 'points',
  'key_numbers', 'event_key',
];
export function itemHash(it) {
  const parts = ITEM_HASH_FIELDS.map(f => {
    const v = it?.[f];
    return v == null ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));
  });
  return fnv64(parts.join('\x1f'));
}

// 全集内容对账哈希：排序后的 id:itemHash 对。合并后与差分包声明值比对，
// 不符即判定本地基线已漂移（丢包/旧镜像/本地损坏/同 id 内容被改），回落全量。
export function contentHash(items) {
  return fnv64([...items].map(i => `${i.id}:${itemHash(i)}`).sort().join(','));
}
// 兼容旧名（仅 id 集合哈希已废弃，勿再用它对账）。
export function idsHash(items) {
  return fnv64([...items].map(i => i.id).sort().join(','));
}

/* ---------------- 采集侧：生成累计差分 ----------------
   base: {seq, generated_at, hashes:{id:itemHash}} 窗口基线（采集侧存
   state.delta_base，不必保留整包快照）；或完整 baseFeed（带 items 时
   现算哈希）。nextFeed: 当前轮完整 feed，须带 seq 与 generated_at。
   feed 级字段（sources_health / translate / content 等）整段替换。 */
export function deltaBaseOf(feed) {
  const hashes = {};
  for (const it of feed.items || []) hashes[it.id] = itemHash(it);
  return { seq: feed.seq, generated_at: feed.generated_at, hashes };
}
export function makeDelta(base, nextFeed) {
  const baseHashes = base.hashes ||
    Object.fromEntries((base.items || []).map(i => [i.id, itemHash(i)]));
  const nextIds = new Set();
  const upsert = [];
  for (const it of nextFeed.items || []) {
    nextIds.add(it.id);
    if (baseHashes[it.id] !== itemHash(it)) upsert.push(it);
  }
  const del = Object.keys(baseHashes).filter(id => !nextIds.has(id));
  const { items: _drop, ...meta } = nextFeed;
  return {
    v: DELTA_VERSION, kind: 'delta',
    from_seq: base.seq, to_seq: nextFeed.seq,
    generated_at: nextFeed.generated_at,
    base_generated_at: base.generated_at,
    upsert, delete: del,
    order: (nextFeed.items || []).map(i => i.id), // 排名每轮都变，整表下发
    meta,
    result_count: nextIds.size,
    result_content_hash: contentHash(nextFeed.items || []),
    recommend_full: upsert.length > DELTA_FULL_RATIO * Math.max(1, nextIds.size),
  };
}

/* ---------------- 前端：应用差分 ----------------
   返回 { ok:true, feed } 或 { ok:false, reason }：
   'version' 协议版本不符 / 'gap' 本地 seq 早于窗口基线 / 'stale' 差分不比本地新
   'checksum' 合并后对账失败 / 'recommend_full' 服务端建议全量（仍可强制应用）。
   防旧冒新：to_seq 必须 > 本地 seq，且 generated_at 必须 > 本地 generated_at，
   镜像回滚到旧包时直接拒绝，本地数据不倒退。 */
export function applyDelta(localFeed, delta, { force = false } = {}) {
  if (!localFeed || !delta || delta.kind !== 'delta') return { ok: false, reason: 'version' };
  if (delta.v !== DELTA_VERSION) return { ok: false, reason: 'version' };
  if (!(delta.to_seq > localFeed.seq)) return { ok: false, reason: 'stale' };
  if (Date.parse(delta.generated_at) <= Date.parse(localFeed.generated_at))
    return { ok: false, reason: 'stale' };
  if (localFeed.seq < delta.from_seq) return { ok: false, reason: 'gap' };
  if (delta.recommend_full && !force) return { ok: false, reason: 'recommend_full' };

  const byId = new Map((localFeed.items || []).map(i => [i.id, i]));
  for (const id of delta.delete || []) byId.delete(id);
  for (const it of delta.upsert || []) byId.set(it.id, it);

  // 按 order 重排；order 里没有的残留条目说明基线漂移，对账会抓住，先剔除再验。
  const items = [];
  for (const id of delta.order || []) {
    const it = byId.get(id);
    if (it) { items.push(it); byId.delete(id); }
  }
  if (byId.size > 0) return { ok: false, reason: 'checksum' };
  if (items.length !== delta.result_count) return { ok: false, reason: 'checksum' };
  if (!delta.result_content_hash || contentHash(items) !== delta.result_content_hash)
    return { ok: false, reason: 'checksum' };

  return { ok: true, feed: { ...delta.meta, seq: delta.to_seq,
    generated_at: delta.generated_at, items } };
}

/* ---------------- 前端：刷新决策 ----------------
   先拉极小的 feed-meta.json {seq, generated_at, delta_from_seq, ...}
   再决定拉差分还是全量，避免盲拉全包。 */
export function planRefresh(localFeed, meta) {
  if (!meta || !Number.isFinite(meta.seq)) return { action: 'full', why: 'no-meta' };
  if (!localFeed) return { action: 'full', why: 'no-local' };
  if (meta.seq <= localFeed.seq) return { action: 'none', why: 'up-to-date' };
  if (localFeed.seq >= (meta.delta_from_seq ?? Infinity))
    return { action: 'delta', why: 'in-window' };
  return { action: 'full', why: 'out-of-window' };
}
