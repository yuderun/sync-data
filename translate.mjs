import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hash64, truncate } from './core.mjs';

const SEP = ' ||| ';
const SUMMARY_MAX = 200;
const BATCH = 20;
const HERE = dirname(fileURLToPath(import.meta.url));

function apply(item, zh, hadSummary) {
  if (hadSummary && zh.includes(SEP.trim())) {
    const [t, ...rest] = zh.split(/\s*\|\|\|\s*/);
    item.title_zh = t.trim();
    item.summary_zh = rest.join(' ').trim() || null;
  } else {
    item.title_zh = zh.trim();
    item.summary_zh = hadSummary ? null : '';
  }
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
  const prompt = 'Translate each string in the JSON array from English to Simplified Chinese. '
    + 'Keep numbers, dates, abbreviations and proper names accurate. Do not add commentary. '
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
      const entry = { item, summary, source, keyG: hash64('g:' + source), keyA: hash64('a:' + source) };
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
