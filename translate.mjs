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

async function geminiBatch(texts, { apiKey, model, fetchImpl }) {
  const prompt = 'Translate each string in the JSON array from English to Simplified Chinese news style. '
    + 'Keep numbers, dates, abbreviations and proper names accurate (Trump=特朗普, Putin=普京, Zelensky=泽连斯基, Federal Reserve=美联储, White House=白宫). Headlines concise, no added commentary, no missing clauses. '
    + 'Return only a JSON array of strings with the same length and order.\n'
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
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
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
  const model = env.GEMINI_MODEL || 'gemini-2.5-flash-lite';
  const pythonBin = env.PYTHON_BIN || 'python3';
  const scriptPath = env.TRANSLATE_SCRIPT || join(HERE, 'translate.py');
  const local = runLocalImpl || (texts => runLocal(texts, { pythonBin, scriptPath }));

  return async function translateItems(items) {
    const stats = { needed: 0, cache_hits: 0, translated: 0, failed: 0, chars: 0, engine: 'none' };
    const todo = items.filter(i => i.lang === 'en' && !i.title_zh);
    stats.needed = todo.length;
    if (!todo.length) return stats;

    const pending = [];
    for (const item of todo) {
      const summary = truncate(item.summary || '', SUMMARY_MAX);
      const source = summary ? item.title + SEP + summary : item.title;
      const entry = { item, summary, source, keyG: hash64('g:' + source), keyA: hash64('a2:' + source) };
      const hit = (apiKey && cache[entry.keyG]?.zh) ? cache[entry.keyG] : (cache[entry.keyA]?.zh ? cache[entry.keyA] : null);
      if (hit) { apply(item, hit.zh, !!summary); stats.cache_hits++; }
      else pending.push(entry);
    }
    if (!pending.length) { stats.engine = 'cache'; pruneCache(cache); return stats; }

    const engines = new Set();
    let rest = pending;
    if (apiKey) {
      const failed = [];
      for (let i = 0; i < pending.length; i += BATCH) {
        const batch = pending.slice(i, i + BATCH);
        try {
          const out = await geminiBatch(batch.map(e => e.source), { apiKey, model, fetchImpl });
          batch.forEach((e, j) => {
            cache[e.keyG] = { zh: out[j], ts: Date.now(), engine: 'g' };
            apply(e.item, out[j], !!e.summary);
            stats.translated++; stats.chars += e.source.length;
          });
          engines.add('g');
        } catch { failed.push(...batch); }
      }
      rest = failed;
    }
    for (let i = 0; i < rest.length; i += BATCH) {
      const chunk = rest.slice(i, i + BATCH);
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
    stats.engine = engines.size > 1 ? 'mixed' : (engines.values().next().value || 'none');
    pruneCache(cache);
    return stats;
  };
}
