import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hash64, truncate } from './core.mjs';

const SEP = ' ||| ';
const SUMMARY_MAX = 200;
const BATCH = 20;
const HERE = dirname(fileURLToPath(import.meta.url));


// 术语表：机翻后校正常见专名误译（新闻高频）
const GLOSSARY = [
  [/特朗普|川普/g,'特朗普'],[/拜登/g,'拜登'],[/普京/g,'普京'],[/泽连斯基/g,'泽连斯基'],
  [/内塔尼亚胡/g,'内塔尼亚胡'],[/习近平/g,'习近平'],[/李强/g,'李强'],[/王毅/g,'王毅'],
  [/白宫/g,'白宫'],[/五角大楼/g,'五角大楼'],[/国会/g,'国会'],[/美联储/g,'美联储'],
  [/欧盟/g,'欧盟'],[/北约/g,'北约'],[/联合国/g,'联合国'],[/世界卫生组织/g,'世卫组织'],
  [/OpenAI的模特儿|OpenAI的模型/g,'OpenAI的模型'],[/炭煤/g,'煤炭'],[/模特儿/g,'模型'],
  [/统计\+/g,'STAT+'],[/恋童癖/g,'肽类药物'],
];
export function cleanZh(zh){
  let t=String(zh||'').trim();
  for(const [re,to] of GLOSSARY) t=t.replace(re,to);
  t=t.replace(/\s*([，。；：！？、])\s*/g,'$1')          // 中文标点去空格
     .replace(/,/g,'，').replace(/;/g,'；').replace(/:/g,'：')
     .replace(/\?/g,'？').replace(/!/g,'！')
     .replace(/\s{2,}/g,' ').replace(/([\u4e00-\u9fff])\s+([\u4e00-\u9fff])/g,'$1$2')
     .replace(/[，、；：]+$/,'').trim();                    // 去尾随残缺标点
  return t;
}
function numbersOf(s){ return (String(s).match(/\d[\d,.]*/g)||[]).map(x=>x.replace(/,/g,'')); }
export function qualityOk(src, zh){
  if(!zh || zh.length<2) return false;
  const cjk=(zh.match(/[\u4e00-\u9fff]/g)||[]).length;
  if(cjk < zh.length*0.35) return false;                    // 中文占比过低=没译好
  if(/(.)\1{4,}/.test(zh)) return false;                   // 重复字符
  const sn=numbersOf(src), zn=numbersOf(zh);
  for(const n of sn) if(!zn.includes(n)) return false;      // 数字丢失/改动
  if(zh.length > src.length*2.2+20) return false;           // 长度异常膨胀
  return true;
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
  const maxReq = Math.max(0, parseInt(env.GEMINI_MAX_REQUESTS || '40', 10) || 40); // 单轮请求上限，护免费额度
  const pythonBin = env.PYTHON_BIN || 'python3';
  const scriptPath = env.TRANSLATE_SCRIPT || join(HERE, 'translate.py');
  const local = runLocalImpl || (texts => runLocal(texts, { pythonBin, scriptPath }));

  return async function translateItems(items) {
    const stats = { needed: 0, cache_hits: 0, translated: 0, failed: 0, chars: 0, engine: 'none', g_requests: 0, g_errors: 0, hans: 0, model };
    const engines = new Set();
    let reqLeft = apiKey ? maxReq : 0;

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

function applyHans(item, zh, hadSummary) {
  let t = zh, sum = null;
  if (hadSummary && zh.includes(SEP.trim())) {
    const [a, ...rest] = zh.split(/\s*\|\|\|\s*/);
    t = a; sum = rest.join(' ');
  }
  item.title_zh_hans = cleanZh(t) || null;
  item.summary_zh_hans = hadSummary ? (cleanZh(sum || '') || null) : '';
}
