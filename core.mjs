import { enrichItems, dayKeyBj as dayKeyBjEnrich } from './enrich.mjs';
import { deterministicPoints, keyNumbers, pointsExcluded } from './points.mjs';
export const FEED_VERSION = 1;
export const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const WINDOW_MS = 72 * 3600 * 1000;
const MAX_ITEMS = 800;
export const SUMMARY_MAX = 600; // L1：摘要截断 300->600（只救顶格条目，短描述源不变）
const RAW_MAX = 6000; // RSS 全文字段原料上限（内部字段，不下发）

export function hash64(str) {
  let h = 0xcbf29ce484222325n;
  const bytes = new TextEncoder().encode(String(str));
  for (const b of bytes) { h ^= BigInt(b); h = (h * 0x100000001b3n) & 0xffffffffffffffffn; }
  return h.toString(16).padStart(16, '0');
}

const NAMED_ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©', reg: '®', trade: '™', middot: '·', laquo: '«', raquo: '»' };
export function decodeEntities(s) {
  if (!s) return '';
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => safeCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeCodePoint(parseInt(d, 10)))
    .replace(/&([a-zA-Z]+);/g, (m, name) => NAMED_ENT[name] ?? m);
}
function safeCodePoint(n) { try { return String.fromCodePoint(n); } catch { return ''; } }
export function stripHtml(s) {
  if (!s) return '';
  const decoded = decodeEntities(String(s));
  return decodeEntities(decoded.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ').trim();
}
export function truncate(s, max) {
  s = String(s || '');
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const at = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('. '), cut.lastIndexOf(' '));
  return (at > max * 0.6 ? cut.slice(0, at + 1) : cut).trim() + '…';
}

export function parseDate(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number') {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    return Number.isFinite(ms) ? ms : null;
  }
  let s = String(raw).trim();
  const naive = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (naive) {
    const [, y, mo, d, h, mi, sec] = naive;
    s = `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}T${h.padStart(2, '0')}:${mi}:${sec || '00'}+08:00`;
  }
  s = s.replace(/\bGMT([+-]\d{1,2})(?::?(\d{2}))?\b/i, (_, h, m) => {
    const sign = h.startsWith('-') ? '-' : '+';
    return `${sign}${Math.abs(+h).toString().padStart(2, '0')}:${m || '00'}`;
  }).replace(/\sCST\b/, ' +0800');
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

function tagText(block, names) {
  for (const name of names) {
    const re = new RegExp(`<${name.replace(':', '\\:')}(?:\\s[^>]*)?>([\\s\\S]*?)</${name.replace(':', '\\:')}>`, 'i');
    const m = block.match(re);
    if (m) {
      let v = m[1].trim();
      const cdata = v.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
      if (cdata) v = cdata[1].trim();
      if (v) return v;
    }
  }
  return '';
}
function atomLink(block) {
  const links = [...block.matchAll(/<link\b([^>]*)\/?>/gi)];
  let fallback = '';
  for (const [, attrs] of links) {
    const href = (attrs.match(/href\s*=\s*"([^"]+)"/i) || attrs.match(/href\s*=\s*'([^']+)'/i) || [])[1];
    if (!href) continue;
    const rel = (attrs.match(/rel\s*=\s*"([^"]+)"/i) || [])[1];
    if (!rel || rel === 'alternate') return decodeEntities(href);
    fallback = fallback || decodeEntities(href);
  }
  return fallback;
}

function attrVal(attrs, name) {
  const re = new RegExp(`(?:^|\\s)${name.replace(':', '\\:')}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = String(attrs || '').match(re);
  return m ? decodeEntities(m[1] ?? m[2] ?? '').trim() : '';
}
export function cleanImageUrl(raw, baseUrl) {
  if (!raw) return null;
  let v = decodeEntities(String(raw)).trim();
  const cdata = v.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  if (cdata) v = cdata[1].trim();
  v = decodeEntities(v).replace(/^["']|["']$/g, '').trim();
  if (!v || /^(data|blob|javascript):/i.test(v)) return null;
  if (v.startsWith('//')) v = 'https:' + v;
  let u;
  try { u = new URL(v, baseUrl || undefined); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const probe = (u.pathname + u.search).toLowerCase();
  if (/\.(svg|gif|ico)(?:$|[?#])/.test(probe)) return null;
  if (/(placeholder|placehold|dummy[-_]?image|no[-_]?image|default[-_]?image|spacer|tracking[-_]?pixel|1x1|1×1|pixel\.(?:png|jpe?g|webp)|blank\.(?:png|jpe?g|webp)|transparent\.(?:png|jpe?g|webp))/.test(probe)) return null;
  return u.toString();
}
function imageCandidate(raw, baseUrl, attrs = '') {
  const w = parseInt(attrVal(attrs, 'width'), 10);
  const h = parseInt(attrVal(attrs, 'height'), 10);
  if ((Number.isFinite(w) && w <= 2) || (Number.isFinite(h) && h <= 2)) return null;
  const url = cleanImageUrl(raw, baseUrl);
  return url ? { url, width: Number.isFinite(w) ? w : 0 } : null;
}
function pickLargest(cands) {
  const ok = cands.filter(Boolean);
  if (!ok.length) return null;
  ok.sort((a, b) => b.width - a.width);
  return ok[0].url;
}
function imgFromHtml(html, baseUrl) {
  if (!html) return null;
  // Decode (possibly twice) so &lt;img src=&quot;..&quot;&gt; inside description also matches.
  const decoded = decodeEntities(decodeEntities(String(html)));
  for (const m of decoded.matchAll(/<img\b([^>]*)>/gi)) {
    const attrs = m[1];
    let src = attrVal(attrs, 'src') || attrVal(attrs, 'data-src') || attrVal(attrs, 'data-original') || attrVal(attrs, 'data-lazy-src');
    if (!src) {
      const srcset = attrVal(attrs, 'srcset') || attrVal(attrs, 'data-srcset');
      if (srcset) {
        // Prefer the widest srcset entry when widths are given, else the first.
        const parts = srcset.split(',').map(x => x.trim()).filter(Boolean)
          .map(x => { const [u, d] = x.split(/\s+/); return { u, w: parseInt(d, 10) || 0 }; })
          .sort((a, b) => b.w - a.w);
        src = parts[0]?.u || '';
      }
    }
    const cand = imageCandidate(src, baseUrl, attrs);
    if (cand) return cand.url;
  }
  return null;
}
export function extractImage(block, baseUrl) {
  const b = String(block || '');
  // media:content (incl. inside media:group): medium=image, type=image/*, or image-looking URL.
  const contents = [];
  for (const m of b.matchAll(/<media:content\b([^>]*?)\/?>/gi)) {
    const attrs = m[1];
    const url = attrVal(attrs, 'url');
    const type = attrVal(attrs, 'type').toLowerCase();
    const medium = attrVal(attrs, 'medium').toLowerCase();
    if (medium === 'image' || type.startsWith('image/') || (!medium && !type && /\.(jpe?g|png|webp|avif)(?:$|[?#])/i.test(url))) {
      contents.push(imageCandidate(url, baseUrl, attrs));
    }
  }
  const fromContent = pickLargest(contents);
  if (fromContent) return fromContent;
  // enclosure (RSS) and atom link rel=enclosure with image type / image URL.
  for (const m of b.matchAll(/<enclosure\b([^>]*?)\/?>/gi)) {
    const type = attrVal(m[1], 'type').toLowerCase();
    const url = attrVal(m[1], 'url');
    if (type.startsWith('image/') || (!type && /\.(jpe?g|png|webp|avif)(?:$|[?#])/i.test(url))) {
      const cand = imageCandidate(url, baseUrl, m[1]);
      if (cand) return cand.url;
    }
  }
  for (const m of b.matchAll(/<link\b([^>]*?)\/?>/gi)) {
    if (attrVal(m[1], 'rel').toLowerCase() !== 'enclosure') continue;
    const type = attrVal(m[1], 'type').toLowerCase();
    const href = attrVal(m[1], 'href');
    if (type.startsWith('image/') || /\.(jpe?g|png|webp|avif)(?:$|[?#])/i.test(href)) {
      const cand = imageCandidate(href, baseUrl, m[1]);
      if (cand) return cand.url;
    }
  }
  // media:thumbnail (incl. inside media:group / media:content), largest first.
  const thumbs = [];
  for (const m of b.matchAll(/<media:thumbnail\b([^>]*?)\/?>/gi)) {
    thumbs.push(imageCandidate(attrVal(m[1], 'url'), baseUrl, m[1]));
  }
  const fromThumb = pickLargest(thumbs);
  if (fromThumb) return fromThumb;
  // itunes:image href, then a plain <image><url>..</url></image> / <image>url</image>.
  for (const m of b.matchAll(/<itunes:image\b([^>]*?)\/?>/gi)) {
    const cand = imageCandidate(attrVal(m[1], 'href') || attrVal(m[1], 'url'), baseUrl, m[1]);
    if (cand) return cand.url;
  }
  const imageTag = tagText(b, ['image']);
  if (imageTag) {
    const inner = tagText(imageTag, ['url']) || imageTag;
    const cand = imageCandidate(inner, baseUrl);
    if (cand) return cand.url;
  }
  // First <img> in description / content:encoded / summary / content.
  for (const name of ['content:encoded', 'description', 'summary', 'content', 'media:description']) {
    const found = imgFromHtml(tagText(b, [name]), baseUrl);
    if (found) return found;
  }
  return null;
}
function imageFromJsonValue(v, baseUrl) {
  if (!v) return null;
  if (typeof v === 'string') return imgFromHtml(v, baseUrl) || cleanImageUrl(v, baseUrl);
  if (Array.isArray(v)) {
    for (const el of v) { const r = imageFromJsonValue(el, baseUrl); if (r) return r; }
    return null;
  }
  if (typeof v === 'object') {
    for (const k of ['url', 'src', 'href', 'cdnUrl', 'image', 'thumbnail', 'cover', 'pic', 'imageUrl', 'thumbnailUrl']) {
      const r = imageFromJsonValue(v[k], baseUrl);
      if (r) return r;
    }
  }
  return null;
}
export function extractJsonImage(d, row, baseUrl) {
  const keys = ['image', 'thumbnail', 'cover', 'pic', 'img', 'imageUrl', 'image_url', 'thumbnailUrl', 'thumbnail_url',
    'coverImage', 'cover_image', 'mainImage', 'main_image', 'originalImage', 'thumbnails', 'photo', 'picture', 'images', 'photos', 'media', 'ogImage', 'og_image'];
  for (const obj of [d, row]) {
    if (!obj || typeof obj !== 'object') continue;
    for (const k of keys) {
      const r = imageFromJsonValue(obj[k], baseUrl);
      if (r) return r;
    }
  }
  return imgFromHtml(d?.description || d?.content || row?.description || '', baseUrl);
}

export function parseXml(xml, src) {
  const blocks = [
    ...String(xml).matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi),
    ...String(xml).matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi),
  ].map(m => m[1]);
  const items = [];
  for (const block of blocks) {
    const title = stripHtml(tagText(block, ['title']));
    let url = decodeEntities(tagText(block, ['link'])).trim() || atomLink(block);
    if (!url) { const g = decodeEntities(tagText(block, ['guid', 'id'])).trim(); if (/^https?:\/\//.test(g)) url = g; }
    if (title.length < 4 || !/^https?:\/\//.test(url)) continue;
    const summary = truncate(stripHtml(tagText(block, ['description', 'summary', 'media:description'])), SUMMARY_MAX);
    const ts = parseDate(tagText(block, ['pubDate', 'published', 'dc:date', 'updated', 'date']));
    const image = extractImage(block, url || src.url);
    // L2 原料：RSS 自带全文只存内部字段 _raw，下发前剥离、本身不下发；
    // _raw 只供未来模型版要点作输入，确定性 points 只挑已下发标题/摘要句
    const rawText = stripHtml(tagText(block, ['content:encoded', 'content']));
    const raw = rawText && rawText.length > summary.length ? truncate(rawText, RAW_MAX) : '';
    items.push(mkItem(src, { title, summary, url, ts, image, raw }));
  }
  return items;
}

export function parseJsonItems(jsonText, src) {
  const data = JSON.parse(jsonText);
  const rows = Array.isArray(data?.items) ? data.items : [];
  const items = [];
  for (const row of rows) {
    const d = row?.data || row;
    if (!d || d.isSponsored) continue;
    const title = stripHtml(d.title || '');
    const url = d.canonicalUrl || d.publishUrl || '';
    if (!title || !/^https?:\/\//.test(url)) continue;
    items.push(mkItem(src, {
      title,
      summary: truncate(stripHtml(d.description || ''), SUMMARY_MAX),
      url,
      ts: parseDate(d.publishTime),
      image: extractJsonImage(d, row, url || src.url),
      raw: '',
    }));
  }
  return items;
}

function mkItem(src, { title, summary, url, ts, image, raw = '' }) {
  const cleanUrl = normalizeUrl(url);
  return {
    id: hash64(cleanUrl),
    source: src.id,
    media: src.media || src.name,
    lang: src.lang || 'en',
    cat: src.cat || null,
    country: src.country ?? null,
    region: src.region ?? null,
    title,
    title_zh: src.lang === 'zh' ? title : null,
    summary: summary || '',
    summary_zh: src.lang === 'zh' ? (summary || '') : null,
    url: cleanUrl,
    image: cleanImageUrl(image, cleanUrl),
    published_at: ts ? new Date(ts).toISOString() : null,
    ts: ts || null,
    date: ts ? dayKeyBjEnrich(ts) : null,
    _raw: raw || '',
    _ts: ts || 0,
    _weight: src.weight || 0,
  };
}

export function normalizeUrl(url) {
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) if (/^utm_|^fbclid$|^gclid$|^mc_cid$|^mc_eid$/.test(k)) u.searchParams.delete(k);
    u.hash = '';
    return u.toString();
  } catch { return String(url).trim(); }
}

export function titleFingerprint(title) {
  return String(title).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '').slice(0, 80);
}

export function finalizeItems(items, now = Date.now()) {
  const byUrl = new Map(), byTitle = new Map(), kept = [];
  const sorted = [...items].sort((a, b) => (b._weight - a._weight) || (b._ts - a._ts));
  for (const it of sorted) {
    if (it._ts && (now - it._ts > WINDOW_MS)) continue;
    // 未来时间钳制：_ts/published_at/ts/date 四者同步钳到 now，保持一致
    if (it._ts > now + 3600 * 1000) {
      it._ts = now;
      it.published_at = new Date(now).toISOString();
      it.ts = now;
      it.date = dayKeyBjEnrich(now);
    }
    const fp = titleFingerprint(it.title);
    // 标题去重只在同源内生效：同题多家报道是「多家对照」的原料，跨源
    // 同标题（不同 URL）必须全部保留。URL 去重仍全局——条目 id 由 URL
    // 哈希生成，同 URL 跨源保留会造成 id 碰撞。
    const titleKey = fp.length >= 12 ? `${it.source || ''}\u0000${fp}` : null;
    const dup = byUrl.get(it.url) || (titleKey ? byTitle.get(titleKey) : null);
    if (dup) { if (!dup.image && it.image) dup.image = it.image; continue; }
    byUrl.set(it.url, it); if (titleKey) byTitle.set(titleKey, it);
    kept.push(it);
  }
  kept.sort((a, b) => b._ts - a._ts);
  // 剥离内部字段与上一轮残留的 points/key_numbers（本轮是否下发由开关决定，
  // 开时在 runSync 重新生成，关时不得有存量残留混入下发包）
  return kept.slice(0, MAX_ITEMS).map(({ _ts, _weight, _raw, points, key_numbers, ...rest }) => rest);
}


/* ---------- 安全抓取：SSRF 防护 + 响应体上限 ----------
   威胁模型：源配置可信，但源站可能被劫持/开放重定向，条目 URL 与
   图片 URL 更是源站给的不可信输入。规则：
   - 只允许 http/https，拒绝带凭据的 URL；
   - 拒绝 localhost/*.local/*.internal 及私网/回环/链路本地/保留
     字面 IP（含 IPv4-mapped IPv6、十进制/十六进制整数写法）；
   - 重定向手动逐跳校验（最多 5 跳），不让 fetch 自动跟进内网；
   - 响应体流式封顶，content-length 谎报/缺失也挡得住（gzip 炸弹
     按解压后字节计）。
   残余风险：域名解析到私网（DNS rebinding/TOCTOU）不在此层拦截——
   需解析后钉 IP 才能根除，会破坏 TLS SNI/证书校验与 CDN 调度；
   当前以「配置可信 + 逐跳字面校验」为界，记录在案。 */
export const MAX_FEED_BYTES = 10 * 1024 * 1024;

function ipv4Parts(host) {
  // 识别 a.b.c.d 及单整数（十进制/0x 十六进制）写法，返回 [a,b,c,d] 或 null
  let n = null;
  if (/^0x[0-9a-f]+$/i.test(host)) n = parseInt(host, 16);
  else if (/^\d+$/.test(host)) n = Number(host);
  if (n != null) {
    if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff) return null;
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  }
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every(x => x <= 255) ? parts : null;
}
export function isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') ||
      host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true;
  const v4 = ipv4Parts(host);
  if (v4) {
    const [a, b] = v4;
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) || a >= 240;
  }
  if (host.includes(':')) { // IPv6 字面量
    const mapped = host.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateHost(mapped[1]);
    return host === '::1' || host === '::' || /^fe[89ab]/.test(host) ||
      /^f[cd]/.test(host) || /^ff/.test(host) || host.startsWith('::ffff:');
  }
  return false;
}
export function validateFetchUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  if (isPrivateHost(u.hostname)) return null;
  return u;
}
// 手动逐跳跟随重定向；每跳都过 validateFetchUrl。返回最终响应
// （调用方负责读 body，须用 readBodyCapped 封顶）。
export async function fetchGuarded(fetchImpl, rawUrl, { headers = {}, signal, maxRedirects = 5, method = 'GET', body } = {}) {
  let url = validateFetchUrl(rawUrl);
  if (!url) throw new Error('blocked_url');
  for (let hop = 0; ; hop++) {
    const res = await fetchImpl(url.toString(), { method, body, signal, headers, redirect: 'manual' });
    const status = res.status ?? (res.ok ? 200 : 0);
    if (![301, 302, 303, 307, 308].includes(status)) return res;
    const loc = res.headers?.get?.('location');
    res.body?.cancel?.()?.catch?.(() => {});
    if (!loc || hop >= maxRedirects) throw new Error(`redirect_${status}`);
    const next = validateFetchUrl(new URL(loc, url).toString());
    if (!next) throw new Error('blocked_redirect');
    if (status === 303) { method = 'GET'; body = undefined; }
    url = next;
  }
}
// 流式读 body 并封顶；超限抛 too_large 并 cancel。无 stream 的
// mock 响应回落 text()/arrayBuffer() 后再验长（真实 fetch 必有 stream）。
export async function readBodyCapped(res, maxBytes) {
  const declared = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    res.body?.cancel?.()?.catch?.(() => {});
    throw new Error('too_large_declared');
  }
  const reader = res.body?.getReader?.();
  if (reader) {
    const chunks = []; let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) { reader.cancel().catch(() => {}); throw new Error('too_large'); }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
  }
  const buf = res.arrayBuffer ? Buffer.from(await res.arrayBuffer())
    : Buffer.from(await res.text(), 'utf8');
  if (buf.length > maxBytes) throw new Error('too_large');
  return buf;
}

export async function fetchOne(src, fetchImpl = fetch) {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), src.timeout_ms || 8000);
  try {
    const res = await fetchGuarded(fetchImpl, src.url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': UA, 'Accept': 'application/rss+xml, application/atom+xml, application/xml, application/json, text/xml;q=0.9, */*;q=0.5' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const maxBytes = Math.min(20 * 1024 * 1024,
      Math.max(64 * 1024, Number(src.max_bytes) || MAX_FEED_BYTES));
    const text = (await readBodyCapped(res, maxBytes)).toString('utf8');
    let items = src.kind === 'json' ? parseJsonItems(text, src) : parseXml(text, src);
    if (src.exclude_title) {
      const re = new RegExp(src.exclude_title, 'i');
      items = items.filter(i => !re.test(i.title));
    }
    if (!items.length) throw new Error('empty');
    return { ok: true, latency_ms: Date.now() - started, items: items.slice(0, src.limit || 30) };
  } catch (e) {
    return { ok: false, latency_ms: Date.now() - started, items: [], error: e.name === 'AbortError' ? `timeout>${src.timeout_ms || 8000}ms` : String(e.message || e).slice(0, 200) };
  } finally { clearTimeout(timer); }
}

export async function runSync({ sources, state = { sources: {} }, fetchImpl = fetch, translateItems = null, now = Date.now(), pointsTopN = 0 }) {
  state.sources = state.sources || {};
  const enabled = sources.filter(s => s.enabled !== false);
  const results = await Promise.all(enabled.map(async src => {
    const st = state.sources[src.id] || (state.sources[src.id] = { consecutive_failures: 0, last_success_at: null, last_attempt_at: null, last_error: null, last_items: [] });
    const circuitOpen = st.consecutive_failures >= 3 && st.last_attempt_at && (now - Date.parse(st.last_attempt_at) < 30 * 60 * 1000);
    if (circuitOpen) {
      return { src, ok: false, skipped: true, latency_ms: 0, error: 'cooldown', items: revive(st.last_items, src) };
    }
    st.last_attempt_at = new Date(now).toISOString();
    const r = await fetchOne(src, fetchImpl);
    if (r.ok) {
      st.consecutive_failures = 0;
      st.last_success_at = new Date(now).toISOString();
      st.last_error = null;
      st.last_items = r.items.map(({ _ts, _weight, _raw, ...rest }) => rest);
      return { src, ...r };
    }
    st.consecutive_failures = (st.consecutive_failures || 0) + 1;
    st.last_error = r.error;
    return { src, ...r, items: revive(st.last_items, src), reused: (st.last_items || []).length > 0 };
  }));

  const capped = applyDailyCaps(results.flatMap(r => r.items), sources, state, now);
  let items = finalizeItems(capped, now);

  let translateStats = null;
  if (translateItems) {
    try { translateStats = await translateItems(items); }
    catch (e) { translateStats = { error: String(e.message || e).slice(0, 200) }; }
  }
  // 标注在翻译之后：议题打分/分类依赖译题；字段均为新增，向后兼容
  enrichItems(items, new Map(sources.map(s => [s.id, s])), now);
  // points 原型未接：pointsTopN 默认 0 关闭。无论开关，先剥离全部条目上
  // 可能残留的 points/key_numbers；开时只给本轮选中的条目重新生成
  // （确定性版只挑已下发标题/摘要句，_raw 不参与，见 points.mjs）。
  for (const it of items) { delete it.points; delete it.key_numbers; }
  if (pointsTopN > 0) {
    let made = 0;
    for (const it of items) {
      if (made >= pointsTopN) break;
      if (pointsExcluded(it)) continue;
      const pts = deterministicPoints([it]);
      if (!pts.length) continue;
      it.points = pts;
      it.key_numbers = keyNumbers([it]);
      made++;
    }
  }
  const byId = new Map(items.map(i => [i.id, i]));
  for (const st of Object.values(state.sources)) {
    // points/key_numbers 不入 state：state 只存条目本体，下一轮 revive
    // 不会带回过期要点；关开关后下发包立即无 points 残留。
    st.last_items = (st.last_items || []).map(i => {
      const cur = byId.get(i.id) || i;
      const { points, key_numbers, _raw, ...rest } = cur;
      return rest;
    });
  }

  const health = results.map(r => {
    const st = state.sources[r.src.id];
    const latest = r.items.reduce((m, i) => Math.max(m, i._ts || Date.parse(i.published_at) || 0), 0);
    const freshness = latest ? Math.max(0, Math.round((now - latest) / 60000)) : null;
    return {
      id: r.src.id, name: r.src.name, media: r.src.media || r.src.name, lang: r.src.lang, cat: r.src.cat || null,
      country: r.src.country ?? null, country_name: r.src.country_name ?? null, region: r.src.region ?? null,
      ok: r.ok,
      status: !r.ok ? 'down' : (freshness != null && freshness > 180 ? 'stale' : 'ok'),
      latency_ms: r.latency_ms,
      count: r.items.length,
      latest_at: latest ? new Date(latest).toISOString() : null,
      freshness_min: freshness,
      consecutive_failures: st.consecutive_failures || 0,
      last_success_at: st.last_success_at,
      reused: !!r.reused,
      error: r.ok ? null : r.error,
    };
  });

  // 板块新鲜度：文化/健康等慢频道滞后时前端要能标注「最新 X 小时前」，
  // 不必逐条扫 items 猜。age_min 以本包 generated_at 为准。
  const catFreshness = {};
  for (const it of items) {
    if (!it.cat) continue;
    const e = catFreshness[it.cat] || (catFreshness[it.cat] = { count: 0, latest_ts: 0 });
    e.count++;
    if ((it.ts || 0) > e.latest_ts) e.latest_ts = it.ts;
  }
  for (const e of Object.values(catFreshness)) {
    e.latest_at = e.latest_ts ? new Date(e.latest_ts).toISOString() : null;
    e.age_min = e.latest_ts ? Math.max(0, Math.round((now - e.latest_ts) / 60000)) : null;
    delete e.latest_ts;
  }
  const feed = {
    version: FEED_VERSION,
    generated_at: new Date(now).toISOString(),
    sources_health: health,
    cat_freshness: catFreshness,
    items,
  };
  if (translateStats) feed.translate = translateStats;
  return { feed, state };
}

function revive(lastItems, src) {
  return (lastItems || []).map(i => ({ ...i, _ts: i.published_at ? Date.parse(i.published_at) : 0, _weight: src.weight || 0 }));
}

// 单源日上限（通用）：source.daily_cap 为北京时间单日最多新进包条数。
// state.daily = {date, admitted:{srcId:[itemId...]}}；已进包条目不重复计数，
// 超额新条目本轮不进包（次日若仍在源内可再进）。无 daily_cap 的源不受限。
// 计数口径（注明）：按「准入 id」计数，发生在 finalizeItems 的去重/72h
// 窗口/800 条截断之前——准入后被后续过滤掉的条目也占当日额度；
// 计日为条目被准入的北京时间日期，非发布日期；state.daily 丢失或
// state.json 被清时当日计数从零重计（可能当日超额进包，上限为软约束）。
export function applyDailyCaps(items, sources, state, now = Date.now()) {
  const caps = new Map(sources.filter(s => s.daily_cap > 0).map(s => [s.id, s.daily_cap]));
  if (!caps.size) return items;
  const today = dayKeyBj(now);
  if (!state.daily || state.daily.date !== today) state.daily = { date: today, admitted: {} };
  const admitted = state.daily.admitted;
  const sorted = [...items].sort((a, b) => (b._ts || b.ts || 0) - (a._ts || a.ts || 0));
  const kept = [];
  for (const it of sorted) {
    const cap = caps.get(it.source);
    if (!cap) { kept.push(it); continue; }
    const list = admitted[it.source] || (admitted[it.source] = []);
    if (list.includes(it.id)) { kept.push(it); continue; }
    if (list.length >= cap) continue;
    list.push(it.id); kept.push(it);
  }
  return kept;
}

export function dayKeyBj(ts) {
  const d = new Date(ts + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}
export function shiftDay(dayStr, deltaDays) {
  const t = Date.parse(dayStr + 'T00:00:00Z') + deltaDays * 86400 * 1000;
  return new Date(t).toISOString().slice(0, 10);
}
export function slimItem(it) {
  const ts = it.ts ?? (it.published_at ? Date.parse(it.published_at) : null);
  return {
    id: it.id,
    source: it.source,
    media: it.media,
    lang: it.lang,
    cat: it.cat ?? null,
    title: it.title,
    title_zh: it.title_zh ?? null,
    summary: truncate(it.summary || '', 160),
    summary_zh: it.summary_zh ? truncate(it.summary_zh, 120) : (it.summary_zh ?? null),
    title_zh_hans: it.title_zh_hans ?? null,
    summary_zh_hans: it.summary_zh_hans ? truncate(it.summary_zh_hans, 120) : (it.summary_zh_hans ?? null),
    url: it.url,
    image: it.image ?? null,
    published_at: it.published_at,
    ts: Number.isFinite(ts) ? ts : null,
    // 旧条目可能只有 published_at 无 date：由 ts（或 published_at）推导，
    // 不得把 date 留空与 ts 不一致
    date: it.date ?? (Number.isFinite(ts) ? dayKeyBj(ts) : null),
    country: it.country ?? null,
    region: it.region ?? null,
    subcat: it.subcat ?? null,
    china_watch: it.china_watch ?? null,
    topic_key: it.topic_key ?? null,
  };
}
export function mergeDay(existing, incoming) {
  const byId = new Map();
  for (const it of existing || []) byId.set(it.id, it);
  for (const it of incoming || []) {
    const prev = byId.get(it.id);
    if (!prev) { byId.set(it.id, slimItem(it)); continue; }
    if (!prev.title_zh && it.title_zh) prev.title_zh = it.title_zh;
    if (!prev.summary_zh && it.summary_zh) prev.summary_zh = truncate(it.summary_zh, 120);
    if (!prev.title_zh_hans && it.title_zh_hans) prev.title_zh_hans = it.title_zh_hans;
    if (!prev.summary_zh_hans && it.summary_zh_hans) prev.summary_zh_hans = truncate(it.summary_zh_hans, 120);
    if (!prev.image && it.image) prev.image = it.image;
    else if (prev.image === undefined) prev.image = null;
    // 存量归档回填新字段：旧条目缺 ts/date/country/region/cat 时从本轮
    // 条目补齐；subcat/china_watch 为本轮重算标注，直接刷新（null 亦是
    // 有效结论，覆盖旧值）。未再被 mergeDay 触及的存量条目仍无新字段，
    // 靠归档保留期（14 天）自然淘汰，见 README。
    const slim = slimItem(it);
    for (const k of ['ts', 'date', 'country', 'region', 'cat']) {
      if (prev[k] == null && slim[k] != null) prev[k] = slim[k];
    }
    if (prev.ts != null && prev.date == null) prev.date = dayKeyBj(prev.ts);
    if ('subcat' in it) prev.subcat = slim.subcat;
    if ('china_watch' in it) prev.china_watch = slim.china_watch;
    if ('topic_key' in it) prev.topic_key = slim.topic_key;
  }
  return [...byId.values()].sort((a, b) => (Date.parse(b.published_at) || 0) - (Date.parse(a.published_at) || 0));
}
export function keepDates(todayStr, retentionDays) {
  const keep = new Set();
  for (let i = 0; i < retentionDays; i++) keep.add(shiftDay(todayStr, -i));
  return keep;
}
export function buildIndex(meta, retentionDays, now = Date.now()) {
  const days = Object.entries(meta || {})
    .map(([date, m]) => ({ date, count: m.count || 0, bytes: m.bytes || 0, updated_at: m.updated_at || null }))
    .sort((a, b) => (a.date < b.date ? 1 : -1));
  return { version: 1, updated_at: new Date(now).toISOString(), retention_days: retentionDays, days };
}
