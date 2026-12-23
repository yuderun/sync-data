import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hash64, truncate } from './core.mjs';

const SEP = ' ||| ';
export const SUMMARY_MAX = 600; // L1：翻译输入摘要 200->600，与采集截断对齐
const BATCH = 20;
const HERE = dirname(fileURLToPath(import.meta.url));


// 术语表：机翻后校正常见专名误译（新闻高频）
const GLOSSARY = [
  [/特朗普|川普/g,'特朗普'],[/拜登/g,'拜登'],[/普京/g,'普京'],[/泽连斯基/g,'泽连斯基'],
  [/内塔尼亚胡/g,'内塔尼亚胡'],[/习近平/g,'习近平'],[/李强/g,'李强'],[/王毅/g,'王毅'],
  [/白宫/g,'白宫'],[/五角大楼/g,'五角大楼'],[/国会/g,'国会'],[/美联储/g,'美联储'],
  [/欧盟/g,'欧盟'],[/北约/g,'北约'],[/联合国/g,'联合国'],[/世界卫生组织/g,'世卫组织'],
  [/OpenAI的模特儿|OpenAI的模型/g,'OpenAI的模型'],[/炭煤/g,'煤炭'],
  [/统计\+/g,'STAT+'],
];
export function cleanZh(zh){
  let t=String(zh||'').trim();
  for(const [re,to] of GLOSSARY) t=t.replace(re,to);
  const held = [];
  t = t.replace(/https?:\/\/\S+|&(?:#\d+|#x[0-9a-f]+|[a-z]{2,});|\d+:\d+|\d+(?:,\d{3})+/gi, m => {
    held.push(m);
    return `\u0000${held.length - 1}\u0000`;
  });
  t=t.replace(/\s*([，。；：！？、])\s*/g,'$1')          // 中文标点去空格
     .replace(/,/g,'，').replace(/;/g,'；').replace(/:/g,'：')
     .replace(/\?/g,'？').replace(/!/g,'！')
     .replace(/\s{2,}/g,' ').replace(/([\u4e00-\u9fff])\s+([\u4e00-\u9fff])/g,'$1$2')
     .replace(/[，、；：]+$/,'').trim();                    // 去尾随残缺标点
  t = t.replace(/\u0000(\d+)\u0000/g, (_, i) => held[Number(i)] ?? '');
  return t;
}
// 数字等价判定：金额/数量在英译中时单位必变（$25M->2500万美元、£80K->8万英镑、
// 10,000->1万、80 percent->80%、1940s->20世纪40年代），旧门要求数字字面全等，
// 把这类标题整批误拦。新门先把两侧数字归一为数值（含单位倍率与中文数字），
// 等价即过；仍对不上的，只拦「多处对不上」的真误译，单处对不上放行但记录。
const EN_UNIT = [
  [/^\s*(trillion|tn)\b/i, 1e12], [/^\s*(billion|bn)\b/i, 1e9],
  [/^\s*(million|m)\b/i, 1e6], [/^\s*(thousand|k)\b/i, 1e3],
  [/^\s*(percent|%)\b/i, 1], [/^\s*%/i, 1],
];
const ZH_UNIT = [
  [/^\s*万亿/, 1e12], [/^\s*亿/, 1e8], [/^\s*千万/, 1e7], [/^\s*百万/, 1e6],
  [/^\s*万/, 1e4], [/^\s*千/, 1e3], [/^\s*百/, 1e2], [/^\s*[%％]/, 1],
];
const ZH_DIGIT = { '零':0,'一':1,'二':2,'两':2,'三':3,'四':4,'五':5,'六':6,'七':7,'八':8,'九':9 };
function zhNumeralValues(s) {
  const out = [];
  // 十/百/千/万/亿 组合的中文数字（如 二十五万、三亿、十万）
  for (const m of String(s).matchAll(/[零一二两三四五六七八九十百千万亿]+/g)) {
    const t = m[0];
    if (!/[十百千万亿]/.test(t) && t.length === 1) { out.push(ZH_DIGIT[t]); continue; }
    let total = 0, section = 0, num = null, ok = true;
    for (const ch of t) {
      if (ch in ZH_DIGIT) num = ZH_DIGIT[ch];
      else if (ch === '十') { section += (num ?? 1) * 10; num = null; }
      else if (ch === '百') { section += (num ?? 1) * 100; num = null; }
      else if (ch === '千') { section += (num ?? 1) * 1000; num = null; }
      else if (ch === '万') { total += (section + (num ?? 0)) * 1e4; section = 0; num = null; }
      else if (ch === '亿') { total += (section + (num ?? 0)) * 1e8; section = 0; num = null; }
      else ok = false;
    }
    if (ok) out.push(total + section + (num ?? 0));
  }
  return out;
}
export function numberValues(s, lang) {
  const str = String(s || '');
  const out = [];
  const re = /\d[\d,]*(?:\.\d+)?/g;
  let m;
  while ((m = re.exec(str))) {
    let v = parseFloat(m[0].replace(/,/g, ''));
    const rest = str.slice(re.lastIndex, re.lastIndex + 12);
    const units = lang === 'zh' ? ZH_UNIT : EN_UNIT;
    for (const [ure, mult] of units) if (ure.test(rest)) { v *= mult; break; }
    // 年代：1940s 与「40年代 / 1940年代」等价，额外登记年代尾数
    if (/^s\b/.test(rest) && v >= 1000 && v <= 2999) out.push(v % 100);
    out.push(v);
  }
  if (lang === 'zh') out.push(...zhNumeralValues(str));
  return out;
}
function approxEq(a, b) {
  if (a === b) return true;
  const d = Math.abs(a - b), base = Math.max(Math.abs(a), Math.abs(b), 1);
  return d / base <= 0.02 || d <= 0.5; // 容忍四舍五入（如 1.94 million -> 约194万）
}
export function qualityDetail(src, zh) {
  const fail = [];
  if (!zh || zh.length < 2) return { ok: false, fail: ['empty'], unmatched: [] };
  const cjk = (zh.match(/[\u4e00-\u9fff]/g) || []).length;
  // 中文占比：分母剔除数字与标点，专名多的财经标题不再被误拦；
  // 但整句英文未译（拉丁词 >=4 且中文极少）仍拦。
  const latinWords = (zh.match(/[A-Za-z]{2,}/g) || []).length;
  if (cjk < 2 || (latinWords >= 4 && cjk < zh.length * 0.2)) fail.push('cjk-ratio');
  if (/(.)\1{4,}/.test(zh)) fail.push('repeat');
  const sn = numberValues(src, 'en'), zn = numberValues(zh, 'zh');
  const unmatched = sn.filter(n => !zn.some(z => approxEq(n, z)));
  // 数字门放宽：0~1 处对不上放行（单位换算/约数/年代写法差异），
  // >=2 处且占源数字一半以上才判误译。
  if (unmatched.length >= 2 && unmatched.length * 2 >= sn.length) fail.push('numbers');
  if (zh.length > src.length * 2.6 + 30) fail.push('length');
  return { ok: fail.length === 0, fail, unmatched };
}
export function qualityOk(src, zh) {
  return qualityDetail(src, zh).ok;
}

function apply(item, zh, hadSummary) {
  let t = zh, sum = null;
  if (hadSummary && zh.includes(SEP.trim())) {
    const [a, ...rest] = zh.split(/\s*\|\|\|\s*/);
    t = a; sum = rest.join(' ');
  }
  const tZh = cleanZh(t);
  // 质量门：译文不合格宁可回落原文（前端可切换），不展示驴唇不对马嘴的机翻
  item.title_zh = qualityOk(item.title, tZh) ? tZh : null;
  if (hadSummary) {
    const sZh = cleanZh(sum || '');
    item.summary_zh = (sZh && qualityOk(item.summary || '', sZh)) ? sZh : null;
  } else item.summary_zh = '';
}

export function pruneCache(cache, { maxAgeMs = 14 * 24 * 3600 * 1000, maxEntries = 20000 } = {}) {
  const now = Date.now();
  for (const [k, v] of Object.entries(cache)) if (!v?.ts || now - v.ts > maxAgeMs) delete cache[k];
  const keys = Object.keys(cache);
  if (keys.length > maxEntries) {
    keys.sort((a, b) => (cache[a].ts || 0) - (cache[b].ts || 0));
    for (const k of keys.slice(0, keys.length - maxEntries)) delete cache[k];
  }
  return cache;
}

const TRAD_SOURCES = new Set(['s11', 's42', 's43', 's44', 's45']); // 台港繁体源

async function geminiBatch(texts, { apiKey, model, fetchImpl, mode = 'en' }) {
  const rules = mode === 'hans'
    ? '把 JSON 数组中每条繁体中文逐字转换为简体中文，只换字形不改措辞、不用大陆化用词替换台港用语，不增删任何内容。'
    : mode === 'body'
    ? '把 JSON 数组中每条英文正文段落完整译成简体中文新闻体，逐句对应、不概括不删句，语法通顺、符合中文表达习惯。'
      + '不增删事实、不加评论、不臆测。数字、日期、百分比、金额一律保留阿拉伯数字原样。'
      + '专名统一：Trump=特朗普，Biden=拜登，Putin=普京，Zelensky=泽连斯基，Netanyahu=内塔尼亚胡，'
      + 'White House=白宫，Pentagon=五角大楼，Congress=国会，Federal Reserve=美联储，EU=欧盟，NATO=北约，UN=联合国，WHO=世卫组织。'
    : '把 JSON 数组中每条英文译成简体中文新闻体，语法通顺、符合中文表达习惯。'
      + '标题部分主语前置、尽量控制在 18–32 字；摘要完整不丢分句。'
      + '不增删事实、不加评论、不臆测。数字、日期、百分比、金额一律保留阿拉伯数字原样。'
      + '专名统一：Trump=特朗普，Biden=拜登，Putin=普京，Zelensky=泽连斯基，Netanyahu=内塔尼亚胡，'
      + 'White House=白宫，Pentagon=五角大楼，Congress=国会，Federal Reserve=美联储，EU=欧盟，NATO=北约，UN=联合国，WHO=世卫组织。';
  const prompt = rules
    + '每条字符串中若含分隔符 " ||| "，必须原样保留在译文对应位置（分隔符前是标题、后是摘要）。'
    + '只返回 JSON 字符串数组，长度与顺序与输入完全一致，不要任何解释。\n'
    + JSON.stringify(texts);
  const res = await fetchImpl(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.2, responseMimeType: 'application/json' },
      }),
      signal: AbortSignal.timeout(60000),
    },
  );
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(data?.error?.message || '').slice(0, 160)}`);
  const raw = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
  const arr = JSON.parse(raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
  if (!Array.isArray(arr) || arr.length !== texts.length || arr.some(x => typeof x !== 'string')) {
    throw new Error('bad response shape');
  }
  return arr;
}

export function runLocal(texts, { pythonBin, scriptPath, timeoutMs = 240000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonBin, [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('local timeout')); }, timeoutMs);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`local exit ${code}: ${err.slice(0, 200)}`));
      try {
        const parsed = JSON.parse(out);
        if (!Array.isArray(parsed.texts) || parsed.texts.length !== texts.length) throw new Error('bad local shape');
        resolve(parsed.texts);
      } catch (e) { reject(e); }
    });
    child.stdin.end(JSON.stringify({ texts }));
  });
}

export function createTranslator({ env = {}, cache = {}, fetchImpl = fetch, runLocalImpl = null } = {}) {
  const apiKey = env.GEMINI_API_KEY || '';
  const model = env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const pythonBin = env.PYTHON_BIN || 'python3';
  const scriptPath = env.TRANSLATE_SCRIPT || join(HERE, 'translate.py');
  const local = runLocalImpl || (texts => runLocal(texts, { pythonBin, scriptPath }));

  return async function translateItems(items) {
    const stats = { needed: 0, cache_hits: 0, translated: 0, failed: 0, chars: 0, engine: 'none', g_requests: 0, g_errors: 0, hans: 0, model };
    const engines = new Set();
    let reqLeft = apiKey ? Infinity : 0; // 无硬上限：靠缓存+批量自然用量，失败回落不重试

    // ---- 英文 -> 简体 ----
    const todo = items.filter(i => i.lang === 'en' && !i.title_zh);
    stats.needed = todo.length;
    const pending = [];
    for (const item of todo) {
      const summary = truncate(item.summary || '', SUMMARY_MAX);
      const source = summary ? item.title + SEP + summary : item.title;
      const entry = { item, summary, source, keyG: hash64('g:' + source), keyA: hash64('a2:' + source) };
      // 有 key 时只认 Gemini 缓存，旧离线译文重译升级；无 key 才吃离线缓存
      const hit = apiKey ? cache[entry.keyG] : cache[entry.keyA];
      if (hit?.zh) { apply(item, hit.zh, !!summary); stats.cache_hits++; }
      else pending.push(entry);
    }
    let rest = pending;
    if (apiKey && pending.length) {
      const queue = pending.slice(0, reqLeft * BATCH);
      const failed = pending.slice(queue.length);
      for (let i = 0; i < queue.length; i += BATCH) {
        const batch = queue.slice(i, i + BATCH);
        stats.g_requests++; reqLeft--;
        try {
          const out = await geminiBatch(batch.map(e => e.source), { apiKey, model, fetchImpl });
          batch.forEach((e, j) => {
            cache[e.keyG] = { zh: out[j], ts: Date.now(), engine: 'g' };
            apply(e.item, out[j], !!e.summary);
            stats.translated++; stats.chars += e.source.length;
          });
          engines.add('g');
        } catch (e) { stats.g_errors++; if (!stats.g_error) stats.g_error = String(e.message || e).slice(0, 200); failed.push(...batch); if (stats.g_errors >= 3) { failed.push(...queue.slice(i + BATCH)); break; } }
      }
      rest = failed;
    }
    // 回落：先离线缓存，再离线模型
    const localTodo = [];
    for (const e of rest) {
      const hit = cache[e.keyA];
      if (hit?.zh) { apply(e.item, hit.zh, !!e.summary); stats.cache_hits++; }
      else localTodo.push(e);
    }
    for (let i = 0; i < localTodo.length; i += BATCH) {
      const chunk = localTodo.slice(i, i + BATCH);
      try {
        const flat = [];
        for (const e of chunk) { flat.push(e.item.title); if (e.summary) flat.push(e.summary); }
        const out = await local(flat);
        let k = 0;
        for (const e of chunk) {
          const zh = e.summary ? out[k++] + SEP + out[k++] : out[k++];
          cache[e.keyA] = { zh, ts: Date.now(), engine: 'a' };
          apply(e.item, zh, !!e.summary);
          stats.translated++; stats.chars += e.source.length;
        }
        engines.add('a');
      } catch {
        stats.failed += chunk.length;
      }
    }

    // ---- 台港繁体 -> 简体（保留原文 title/summary，另产 *_zh_hans）----
    if (apiKey) {
      const hansTodo = items.filter(i => i.lang === 'zh' && TRAD_SOURCES.has(i.source) && !i.title_zh_hans);
      const hansPending = [];
      for (const item of hansTodo) {
        const summary = truncate(item.summary || '', SUMMARY_MAX);
        const source = summary ? item.title + SEP + summary : item.title;
        const entry = { item, summary, source, keyH: hash64('h:' + source) };
        const hit = cache[entry.keyH];
        if (hit?.zh) { applyHans(item, hit.zh, !!summary); stats.hans++; }
        else hansPending.push(entry);
      }
      const queue = hansPending.slice(0, reqLeft * BATCH);
      for (let i = 0; i < queue.length; i += BATCH) {
        const batch = queue.slice(i, i + BATCH);
        stats.g_requests++; reqLeft--;
        try {
          const out = await geminiBatch(batch.map(e => e.source), { apiKey, model, fetchImpl, mode: 'hans' });
          batch.forEach((e, j) => {
            if (out[j] && out[j].length >= e.source.length * 0.5) {
              cache[e.keyH] = { zh: out[j], ts: Date.now(), engine: 'h' };
              applyHans(e.item, out[j], !!e.summary);
              stats.hans++;
            }
          });
          engines.add('g');
        } catch (e) { stats.g_errors++; if (!stats.g_error) stats.g_error = String(e.message || e).slice(0, 200); if (stats.g_errors >= 3) break; }
      }
    }

    stats.engine = engines.size > 1 ? 'mixed' : (engines.values().next().value || (stats.cache_hits ? 'cache' : 'none'));
    pruneCache(cache);
    return stats;
  };
}

// 正文段落翻译（节选要点/段落用）：与标题翻译同一管线——同一缓存对象、
// Gemini 优先、离线模型回落、同一质量门；缓存键 c: 前缀与标题/繁简隔离。
// 按字符预算打包请求（单请求 ≤10000 字符、≤40 段），英文节选约
// 5.8 万字符/日 ≈ 6 请求/日。返回与输入等长的数组，失败段为 null
// （调用方保留原文、后续轮次重试），不抛错阻塞主采集。
export function createTextTranslator({ env = {}, cache = {}, fetchImpl = fetch, runLocalImpl = null } = {}) {
  const apiKey = env.GEMINI_API_KEY || '';
  const model = env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const pythonBin = env.PYTHON_BIN || 'python3';
  const scriptPath = env.TRANSLATE_SCRIPT || join(HERE, 'translate.py');
  const local = runLocalImpl || (texts => runLocal(texts, { pythonBin, scriptPath }));

  return async function translateTexts(texts) {
    const stats = { needed: texts.length, cache_hits: 0, translated: 0, failed: 0, chars: 0, engine: 'none', g_requests: 0, g_errors: 0, model };
    const out = new Array(texts.length).fill(null);
    const engines = new Set();
    const pending = [];
    texts.forEach((text, idx) => {
      const key = hash64('c:' + text);
      const hit = cache[key];
      // 有 key 时只认 Gemini 正文缓存，离线译文重译升级（与标题口径一致）
      if (hit?.zh && (!apiKey || hit.engine === 'c')) { out[idx] = hit.zh; stats.cache_hits++; }
      else pending.push({ idx, text, key });
    });
    // 字符预算打包
    const batches = [];
    let batch = [], batchChars = 0;
    for (const e of pending) {
      if (batch.length && (batch.length >= 40 || batchChars + e.text.length > 10000)) {
        batches.push(batch); batch = []; batchChars = 0;
      }
      batch.push(e); batchChars += e.text.length;
    }
    if (batch.length) batches.push(batch);

    const accept = (e, zh, engine) => {
      const cleaned = cleanZh(zh || '');
      if (cleaned && qualityOk(e.text, cleaned)) {
        out[e.idx] = cleaned;
        cache[e.key] = { zh: cleaned, ts: Date.now(), engine };
        stats.translated++; stats.chars += e.text.length;
        engines.add(engine);
        return true;
      }
      return false;
    };
    for (const b of batches) {
      let rest = b;
      if (apiKey && stats.g_errors < 3) {
        stats.g_requests++;
        try {
          const zh = await geminiBatch(b.map(e => e.text), { apiKey, model, fetchImpl, mode: 'body' });
          rest = b.filter((e, j) => !accept(e, zh[j], 'c'));
        } catch (e) {
          stats.g_errors++;
          if (!stats.g_error) stats.g_error = String(e.message || e).slice(0, 200);
        }
      }
      if (rest.length) {
        // 回落：先离线缓存，再离线模型
        const localTodo = [];
        for (const e of rest) {
          const hit = cache[e.key];
          if (hit?.zh) { out[e.idx] = hit.zh; stats.cache_hits++; }
          else localTodo.push(e);
        }
        if (localTodo.length) {
          try {
            const zh = await local(localTodo.map(e => e.text));
            localTodo.forEach((e, j) => accept(e, zh[j], 'ca'));
          } catch { /* 段落保持 null，调用方重试 */ }
        }
      }
    }
    stats.failed = out.filter(x => x === null).length;
    stats.engine = engines.size > 1 ? 'mixed' : (engines.values().next().value || (stats.cache_hits ? 'cache' : 'none'));
    pruneCache(cache);
    return { texts: out, stats };
  };
}

function applyHans(item, zh, hadSummary) {
  let t = zh, sum = null;
  if (hadSummary && zh.includes(SEP.trim())) {
    const [a, ...rest] = zh.split(/\s*\|\|\|\s*/);
    t = a; sum = rest.join(' ');
  }
  item.title_zh_hans = cleanZh(t) || null;
  item.summary_zh_hans = hadSummary ? (cleanZh(sum || '') || null) : '';
}
