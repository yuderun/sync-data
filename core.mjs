export const FEED_VERSION = 1;
export const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const WINDOW_MS = 72 * 3600 * 1000;
const MAX_ITEMS = 800;
const SUMMARY_MAX = 300;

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
    items.push(mkItem(src, { title, summary, url, ts, image }));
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
    }));
  }
  return items;
}

function mkItem(src, { title, summary, url, ts, image }) {
  const cleanUrl = normalizeUrl(url);
  return {
    id: hash64(cleanUrl),
    source: src.id,
    media: src.media || src.name,
    lang: src.lang || 'en',
    cat: src.cat || null,
    title,
    title_zh: src.lang === 'zh' ? title : null,
    summary: summary || '',
    summary_zh: src.lang === 'zh' ? (summary || '') : null,
    url: cleanUrl,
    image: cleanImageUrl(image, cleanUrl),
    published_at: ts ? new Date(ts).toISOString() : null,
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
    if (it._ts > now + 3600 * 1000) it._ts = now, it.published_at = new Date(now).toISOString();
    const fp = titleFingerprint(it.title);
    const dup = byUrl.get(it.url) || (fp.length >= 12 ? byTitle.get(fp) : null);
    if (dup) { if (!dup.image && it.image) dup.image = it.image; continue; }
    byUrl.set(it.url, it); if (fp.length >= 12) byTitle.set(fp, it);
    kept.push(it);
  }
  kept.sort((a, b) => b._ts - a._ts);
  return kept.slice(0, MAX_ITEMS).map(({ _ts, _weight, ...rest }) => rest);
}

export async function fetchOne(src, fetchImpl = fetch) {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), src.timeout_ms || 8000);
  try {
    const res = await fetchImpl(src.url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': UA, 'Accept': 'application/rss+xml, application/atom+xml, application/xml, application/json, text/xml;q=0.9, */*;q=0.5' },
      redirect: 'follow',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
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

export async function runSync({ sources, state = { sources: {} }, fetchImpl = fetch, translateItems = null, now = Date.now() }) {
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
      st.last_items = r.items.map(({ _ts, _weight, ...rest }) => rest);
      return { src, ...r };
    }
    st.consecutive_failures = (st.consecutive_failures || 0) + 1;
    st.last_error = r.error;
    return { src, ...r, items: revive(st.last_items, src), reused: (st.last_items || []).length > 0 };
  }));

  let items = finalizeItems(results.flatMap(r => r.items), now);

  let translateStats = null;
  if (translateItems) {
    try { translateStats = await translateItems(items); }
    catch (e) { translateStats = { error: String(e.message || e).slice(0, 200) }; }
  }
  const byId = new Map(items.map(i => [i.id, i]));
  for (const st of Object.values(state.sources)) {
    st.last_items = (st.last_items || []).map(i => byId.get(i.id) || i);
  }

  const health = results.map(r => {
    const st = state.sources[r.src.id];
    const latest = r.items.reduce((m, i) => Math.max(m, i._ts || Date.parse(i.published_at) || 0), 0);
    const freshness = latest ? Math.max(0, Math.round((now - latest) / 60000)) : null;
    return {
      id: r.src.id, name: r.src.name, media: r.src.media || r.src.name, lang: r.src.lang, cat: r.src.cat || null,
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

  const feed = {
    version: FEED_VERSION,
    generated_at: new Date(now).toISOString(),
    sources_health: health,
    items,
  };
  if (translateStats) feed.translate = translateStats;
  return { feed, state };
}

function revive(lastItems, src) {
  return (lastItems || []).map(i => ({ ...i, _ts: i.published_at ? Date.parse(i.published_at) : 0, _weight: src.weight || 0 }));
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
