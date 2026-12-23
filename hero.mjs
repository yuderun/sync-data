// 首页大图采集侧产出（契约 CONTRACT.md §3/§7）：选图 -> 下载原图 ->
// sharp 预压缩多档变体落 data/img/ -> 条目盖 hero 字段。
// 排除口径与前端 selectHeroes 同步：付费源（含计量付费如南华早报）、
// 权利排除（韩联社）、视频/直播不转存；同媒体/同图/同事件最多 1 张、
// 总量 ≤2（复审轮2 P1-5 去重）。同日已产出的条目复用变体不重下，
// 每日新产出条目数封顶（dailyMaxProduced），防 5 分钟一轮选图轮换
// 把 data/img/ 刷爆；下载前查 content-length、流式封顶、超时覆盖 body。
// HERO_IMAGE=1 才启用（collect 控制）；sharp 缺失/下载失败跳过不阻塞 feed。
import { createHash } from 'node:crypto';
import { writeFile, mkdir, readdir, unlink, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { PAYWALL_MEDIA, PAYWALL_SOURCES, isRightsExcluded } from './item-fields.mjs';
import { UA, fetchGuarded } from './core.mjs';

export const HERO = {
  maxCount: 2,
  aspect: 16 / 10,
  variants: [
    { w: 1600, format: 'webp', quality: 72, budgetKB: 150 },
    { w: 1080, format: 'webp', quality: 72, budgetKB: 100 },
    { w: 720, format: 'webp', quality: 70, budgetKB: 65 },
    { w: 1080, format: 'jpeg', quality: 76, budgetKB: 130 },
  ],
  minSourceWidth: 900,
  retentionDays: 14,
  dailyMaxProduced: 6,   // 每日新产出条目封顶（≤2 张展示，容 3 次轮换）；复用不计
};
export const HERO_MAX_IMAGE_BYTES = 3 * 1024 * 1024; // 原图下载封顶

export function heroExcluded(it) {
  if (!it?.image) return true;
  if (typeof it.paywall === 'boolean' ? it.paywall
      : (PAYWALL_SOURCES.has(it.source) || PAYWALL_MEDIA.has(it.media))) return true;
  if (isRightsExcluded(it)) return true;
  if (/\/(video|live|gallery|podcast|videos|watch)\b/i.test(it.url || '')) return true;
  return false;
}

// 同图判定键：剥 fragment 与尺寸/质量/跟踪参数（CDN 同图不同宽高参数
// 仍算同图），其余 query 保留排序（?id= 型不同图不误合并）。
// 与前端 hero-image.mjs heroImageKey 同实现，contract-test 校验选图一致。
export function heroImageKey(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    for (const k of [...u.searchParams.keys()])
      if (/^(w|h|width|height|quality|q|format|auto|fit|crop|resize|utm_.+)$/i.test(k))
        u.searchParams.delete(k);
    u.searchParams.sort();
    return u.href;
  } catch { return String(url || ''); }
}

export function selectHeroItems(items, baseScore = () => 0, { max = HERO.maxCount } = {}) {
  const seenMedia = new Set(), seenImage = new Set(), seenEvent = new Set();
  const out = [];
  const sorted = [...(items || [])]
    .filter(it => !heroExcluded(it))
    .sort((a, b) => baseScore(b) - baseScore(a));
  for (const it of sorted) {
    if (out.length >= max) break;
    const imgKey = heroImageKey(it.image);
    if (seenMedia.has(it.media) || seenImage.has(imgKey)) continue;
    if (it.event_key && seenEvent.has(it.event_key)) continue; // 同事件只上一张
    seenMedia.add(it.media); seenImage.add(imgKey);
    if (it.event_key) seenEvent.add(it.event_key);
    out.push(it);
  }
  return out;
}

export function planVariants(srcWidth) {
  if (!srcWidth || srcWidth < HERO.minSourceWidth) return null;
  return HERO.variants
    .filter(v => v.w <= srcWidth * 1.05)
    .map(v => ({ ...v, h: Math.round(v.w / HERO.aspect) }));
}

export function heroFileName(day, itemId, variant, hash8) {
  return `hero-${day}-${String(itemId).slice(0, 8)}-${variant.w}w-${hash8}.${variant.format === 'jpeg' ? 'jpg' : 'webp'}`;
}

export function buildHeroField(item, produced) {
  const webps = produced.filter(p => p.variant.format === 'webp')
    .sort((a, b) => a.variant.w - b.variant.w);
  const jpeg = produced.find(p => p.variant.format === 'jpeg');
  if (!webps.length) return null;
  const main = webps[webps.length - 1];
  return {
    src: (jpeg || main).url,   // 相对 data/ 的路径，前端以 /data/ 为基
    srcset: webps.map(p => `${p.url} ${p.variant.w}w`).join(', '),
    sizes: '(max-width: 640px) 100vw, (max-width: 1100px) 92vw, 1200px',
    w: main.variant.w, h: main.variant.h, ratio: '16 / 10',
    credit: `图 · ${item.media}`,
    article_url: item.url,
    bytes: main.bytes,
    over_budget: produced.some(p => p.bytes > p.variant.budgetKB * 1024),
  };
}

export function qualityLadder(variant) {
  const qs = [variant.quality, variant.quality - 8, variant.quality - 16, 55];
  return [...new Set(qs.filter(q => q >= 50))];
}

// sharpImpl 可注入（测试）；缺省动态 import，装不上抛错由调用方跳过整步。
export async function compressHero(inputBuffer, item, day, outDir, { sharpImpl = null } = {}) {
  let sharp = sharpImpl;
  if (!sharp) {
    try { sharp = (await import('sharp')).default; }
    catch { throw new Error('sharp not installed: collector must `npm i sharp`'); }
  }
  const meta = await sharp(inputBuffer).metadata();
  const plan = planVariants(meta.width);
  if (!plan) return { ok: false, reason: 'source-too-small', width: meta.width };
  await mkdir(outDir, { recursive: true });
  const produced = [];
  for (const variant of plan) {
    let buf = null;
    for (const q of qualityLadder(variant)) {
      const pipe = sharp(inputBuffer)
        .rotate()
        .resize(variant.w, variant.h, { fit: 'cover', position: 'attention' });
      buf = variant.format === 'webp'
        ? await pipe.webp({ quality: q }).toBuffer()
        : await pipe.jpeg({ quality: q, mozjpeg: true }).toBuffer();
      if (buf.length <= variant.budgetKB * 1024) break;
    }
    const hash8 = createHash('sha256').update(buf).digest('hex').slice(0, 8);
    const name = heroFileName(day, item.id, variant, hash8);
    await writeFile(join(outDir, name), buf);
    produced.push({ variant, url: `img/${name}`, bytes: buf.length, hash8 });
  }
  return { ok: true, hero: buildHeroField(item, produced), produced };
}

// 下载原图：content-length 超限在读 body 前就拒；无长度/谎报长度时
// 流式读并封顶，超限即 cancel；超时为「连接+body 全程」总截止，
// 不是只管响应头（旧版 clearTimeout 在 arrayBuffer 前，body 可无限挂）。
// fetchImpl 不响应 AbortSignal 时靠 deadline race 脱身，不阻塞整轮。
export async function downloadHeroImage(fetchImpl, url, { timeoutMs = 10000 } = {}) {
  const ctl = new AbortController();
  let timer;
  const deadline = new Promise((_, rej) => {
    timer = setTimeout(() => { ctl.abort(); rej(new Error('timeout')); }, timeoutMs);
  });
  const race = (promise) => {
    const p = Promise.resolve(promise);
    p.catch(() => {}); // race 输掉后底层再拒绝不算 unhandled
    return Promise.race([p, deadline]);
  };
  try {
    const r = await race(fetchGuarded(fetchImpl, url, { signal: ctl.signal, headers: { 'user-agent': UA } })); // 逐跳校验重定向，防跳内网
    if (!r.ok) return { ok: false, reason: 'http_' + r.status };
    const ctype = r.headers?.get?.('content-type') || '';
    if (ctype && !/^image\//i.test(ctype)) return { ok: false, reason: 'content_type' };
    const declared = Number(r.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > HERO_MAX_IMAGE_BYTES) {
      r.body?.cancel?.()?.catch?.(() => {}); // 已拒收，不等取消完成防挂死
      return { ok: false, reason: 'too_large_declared' }; // 未读 body 就拒
    }
    const reader = r.body?.getReader?.();
    if (reader) {
      const chunks = []; let total = 0;
      for (;;) {
        const { done, value } = await race(reader.read());
        if (done) break;
        total += value.length;
        if (total > HERO_MAX_IMAGE_BYTES) {
          reader.cancel().catch(() => {}); // 同上，不等取消完成
          return { ok: false, reason: 'too_large' };
        }
        chunks.push(Buffer.from(value));
      }
      const buf = Buffer.concat(chunks, total);
      return buf.length ? { ok: true, buf } : { ok: false, reason: 'empty' };
    }
    const buf = Buffer.from(await race(r.arrayBuffer()));
    if (!buf.length) return { ok: false, reason: 'empty' };
    if (buf.length > HERO_MAX_IMAGE_BYTES) return { ok: false, reason: 'too_large' };
    return { ok: true, buf };
  } catch (e) {
    return { ok: false, reason: (e?.name === 'AbortError' || e?.message === 'timeout')
      ? 'timeout' : 'fetch_error' };
  } finally { clearTimeout(timer); }
}

// 扫当日已产出变体：id8 -> [{variant,url,bytes}]，供复用与日上限计数。
async function scanProducedToday(imgDir, day) {
  const byId8 = new Map();
  let files = [];
  try { files = await readdir(imgDir); } catch { return byId8; }
  const re = new RegExp(`^hero-${day}-([A-Za-z0-9]+)-(\\d+)w-[0-9a-f]{8}\\.(webp|jpg)$`);
  for (const f of files) {
    const m = f.match(re);
    if (!m) continue;
    const w = Number(m[2]);
    const variant = { w, h: Math.round(w / HERO.aspect),
      format: m[3] === 'jpg' ? 'jpeg' : 'webp',
      budgetKB: HERO.variants.find(v => v.w === w && v.format === (m[3] === 'jpg' ? 'jpeg' : 'webp'))?.budgetKB ?? Infinity };
    let bytes = 0;
    try { bytes = (await stat(join(imgDir, f))).size; } catch { continue; }
    if (!byId8.has(m[1])) byId8.set(m[1], []);
    byId8.get(m[1]).push({ variant, url: `img/${f}`, bytes });
  }
  return byId8;
}

// 主入口：选图 -> 复用当日已产出 / 日上限内逐张下载+压缩 -> 盖字段 ->
// 清理过期变体。单张失败只跳过该张；sharp 缺失整步跳过（stats.skipped）。
export async function runHeroImages(items, {
  dataDir, day, baseScore = () => 0, fetchImpl = fetch, sharpImpl = null,
  timeoutMs = 10000, retentionDays = HERO.retentionDays,
  dailyMax = HERO.dailyMaxProduced,
} = {}) {
  const stats = { selected: 0, produced: 0, reused: 0, daily_capped: 0,
    failed: 0, skipped: null, pruned: 0 };
  const picks = selectHeroItems(items, baseScore);
  stats.selected = picks.length;
  const imgDir = join(dataDir, 'img');
  const producedToday = await scanProducedToday(imgDir, day);
  for (const it of picks) {
    const id8 = String(it.id).slice(0, 8);
    const existing = producedToday.get(id8);
    // 同日同条目已产出：直接复用变体盖字段，不重下不重压（5 分钟一轮
    // 选图不变时零下载）。条目换图也沿用当日图，次日自然换新。
    if (existing?.some(p => p.variant.format === 'webp')) {
      const hero = buildHeroField(it, existing);
      if (hero) { it.hero = hero; stats.reused++; continue; }
    }
    // 日上限：当日新产出条目已达封顶且本条不在其中 -> 不下载不产出，
    // 该条目本轮无大图（前端无图版式），不拿超额转存换展示。
    if (!existing && producedToday.size >= dailyMax) { stats.daily_capped++; continue; }
    try {
      const dl = await downloadHeroImage(fetchImpl, it.image, { timeoutMs });
      if (!dl.ok) { stats.failed++; continue; }
      const res = await compressHero(dl.buf, it, day, imgDir, { sharpImpl });
      if (res.ok && res.hero) {
        it.hero = res.hero; stats.produced++;
        if (!existing) producedToday.set(id8, res.produced);
      } else stats.failed++;
    } catch (e) {
      if (/sharp not installed/.test(String(e.message || e))) {
        stats.skipped = 'sharp_missing';
        return stats;
      }
      stats.failed++;
    }
  }
  // 14 天清理：文件名日期前缀早于保留窗口的变体删除
  try {
    const cutoff = new Date(Date.parse(day + 'T00:00:00Z') - (retentionDays - 1) * 86400000)
      .toISOString().slice(0, 10);
    for (const f of await readdir(imgDir)) {
      const m = f.match(/^hero-(\d{4}-\d{2}-\d{2})-/);
      if (m && m[1] < cutoff) { await unlink(join(imgDir, f)).catch(() => {}); stats.pruned++; }
    }
  } catch { /* img 目录不存在则无事 */ }
  return stats;
}
