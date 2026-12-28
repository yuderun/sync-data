import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hash64, truncate } from './core.mjs';
import { cleanZh, qualityOk, pruneCache, runLocal, createTranslateBudget } from './translate.mjs';

const SEP = ' ||| ';
const SUMMARY_MAX = 600;
const BATCH = 20;
const HERE = dirname(fileURLToPath(import.meta.url));
const TRAD_SOURCES = new Set(['s11', 's42', 's43', 's44', 's45']);
const POLL_URL = 'https://text.pollinations.ai/openai';

function apply(item, zh, hadSummary) {
  let t = zh, sum = null;
  if (hadSummary && zh.includes(SEP.trim())) {
    const [a, ...rest] = zh.split(/\s*\|\|\|\s*/);
    t = a; sum = rest.join(' ');
  }
  const tZh = cleanZh(t);
  item.title_zh = qualityOk(item.title, tZh) ? tZh : null;
  if (hadSummary) {
    const sZh = cleanZh(sum || '');
    item.summary_zh = (sZh && qualityOk(item.summary || '', sZh)) ? sZh : null;
  } else item.summary_zh = '';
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

function rulesFor(mode) {
  if (mode === 'hans') {
    return '把 JSON 数组中每条繁体中文逐字转换为简体中文，只换字形不改措辞、不用大陆化用词替换台港用语，不增删任何内容。只返回 JSON 字符串数组，长度与顺序与输入完全一致，不要任何解释。';
  }
  if (mode === 'body') {
    return '你是资深中国新闻编辑。把 JSON 数组中每条英文正文段落完整译成流畅的简体中文新闻体，逐句对应、不概括不删句；不增删事实、不评论、不加译者备注。数字日期百分比金额保留阿拉伯数字。专名：Trump=特朗普，Biden=拜登，Putin=普京，Zelensky=泽连斯基，Netanyahu=内塔尼亚胡，White House=白宫，Pentagon=五角大楼，Congress=国会，Federal Reserve=美联储，EU=欧盟，NATO=北约，UN=联合国，WHO=世卫组织。只返回 JSON 字符串数组。';
  }
  return '你是资深中国新闻编辑。把 JSON 数组中每条英文译成自然、准确的简体中文新闻体。'
    + '规则：① 忠实：保留所有事实、数字、日期、百分比、金额与引语，不增删、不评论、不臆测；绝不输出译者备注、括号解释或英文说明。'
    + '② 新闻语感：标题像中文新闻标题，简洁有力（尽量 18–32 字）；摘要完整通顺、符合中文表达习惯。'
    + '③ 专名统一：Trump=特朗普，Biden=拜登，Putin=普京，Zelensky=泽连斯基，Netanyahu=内塔尼亚胡，White House=白宫，Pentagon=五角大楼，Congress=国会，Federal Reserve=美联储，EU=欧盟，NATO=北约，UN=联合国，WHO=世卫组织；其他外国地名/人名按标准中文译名准确音译，不确定时保留英文原名，绝不猜测或换成别的地方。'
    + '④ 每条字符串中的分隔符 " ||| "（前为标题、后为摘要）必须原样保留在对应位置。'
    + '⑤ 只返回 JSON 字符串数组，长度和顺序与输入完全一致，不要 markdown，不要任何解释。';
}

function parseJsonArray(raw, expected) {
  const txt = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let arr;
  try { arr = JSON.parse(txt); }
  catch {
    const a = txt.indexOf('['), b = txt.lastIndexOf(']');
    if (a < 0 || b <= a) throw new Error('bad json array');
    arr = JSON.parse(txt.slice(a, b + 1));
  }
  if (!Array.isArray(arr) || arr.length !== expected || arr.some(x => typeof x !== 'string')) throw new Error('bad response shape');
  return arr.map(x => x.trim());
}

async function pollinationsBatch(texts, { model = 'openai-fast', fetchImpl = fetch, mode = 'en', timeoutMs = 60000 } = {}) {
  const res = await fetchImpl(POLL_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model, temperature: 0.15, private: true,
      messages: [{ role: 'system', content: rulesFor(mode) }, { role: 'user', content: JSON.stringify(texts) }],
    }),
    signal: AbortSignal.timeout(Math.max(1000, Math.min(90000, timeoutMs))),
  });
  const rawText = await res.text().catch(() => '');
  if (rawText.length > 2 * 1024 * 1024) throw new Error('response too large');
  let data = null;
  try { data = JSON.parse(rawText); } catch {}
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || rawText.slice(0, 120);
    const err = new Error(`HTTP ${res.status} ${String(msg).slice(0, 160)}`);
    if (res.status === 402 || res.status === 429) {
      const m = String(msg).match(/Retry after (\d+)\s*s/i);
      err.retryAfterMs = m ? (Number(m[1]) + 2) * 1000 : 47000;
    }
    throw err;
  }
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new Error('empty completion');
  return parseJsonArray(content, texts.length);
}

async function googleBatch(texts, { fetchImpl = fetch, timeoutMs = 25000 } = {}) {
  const q = texts.join('\n@@@\n');
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t';
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body: new URLSearchParams({ q }).toString(),
    signal: AbortSignal.timeout(Math.max(1000, Math.min(30000, timeoutMs))),
  });
  const rawText = await res.text().catch(() => '');
  if (!res.ok) throw new Error(`google HTTP ${res.status}`);
  let data;
  try { data = JSON.parse(rawText); } catch { throw new Error('google bad json'); }
  if (!Array.isArray(data?.[0])) throw new Error('google bad shape');
  const joined = data[0].map(seg => Array.isArray(seg) ? (seg[0] || '') : '').join('');
  const parts = joined.split(/\s*@@@\s*/);
  if (parts.length !== texts.length) throw new Error(`google bad split ${parts.length}/${texts.length}`);
  return parts.map(x => x.replace(/\n{2,}/g, '\n').trim());
}

export function createTranslator({ env = {}, cache = {}, fetchImpl = fetch, runLocalImpl = null, budget = null } = {}) {
  const model = env.POLLINATIONS_MODEL || 'openai-fast';
  const pythonBin = env.PYTHON_BIN || 'python3';
  const scriptPath = env.TRANSLATE_SCRIPT || join(HERE, 'translate.py');
  const local = runLocalImpl || ((texts, timeoutMs, mode) => runLocal(texts, { pythonBin, scriptPath, timeoutMs, mode }));
  const runBudget = budget || createTranslateBudget(env);
  const llmBatch = Math.max(4, Math.min(20, Number(env.TRANSLATE_LLM_BATCH) || 12));
  const llmMax = Math.max(0, Math.min(12, Number(env.TRANSLATE_LLM_MAX_PER_RUN ?? 3) || 0));
  const googleOn = env.TRANSLATE_GOOGLE !== '0';
  const onlineOn = env.TRANSLATE_OFFLINE_ONLY !== '1';
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  return async function translateItems(items) {
    const stats = { needed: 0, cache_hits: 0, translated: 0, failed: 0, chars: 0, engine: 'none', g_requests: 0, g_errors: 0, llm_ok: 0, q_requests: 0, q_errors: 0, local_errors: 0, hans: 0, hans_deferred: 0, quota_used: 0, quota_max: 0, model };
    const engines = new Set();
    const accept = (e, zh, engine, key) => {
      apply(e.item, zh, !!e.summary);
      if (!e.item.title_zh) return false;
      cache[key] = { zh, ts: Date.now(), engine };
      stats.translated++; stats.chars += e.source.length;
      engines.add(engine);
      return true;
    };
    const todo = items.filter(i => i.lang === 'en' && !i.title_zh);
    stats.needed = todo.length;
    let remaining = [];
    for (const item of todo) {
      const summary = truncate(item.summary || '', SUMMARY_MAX);
      const source = summary ? item.title + SEP + summary : item.title;
      const e = { item, summary, source, keyG: hash64('g:' + source), keyQ: hash64('q:' + source), keyA: hash64('a2:' + source) };
      const hit = cache[e.keyG] || cache[e.keyQ] || cache[e.keyA];
      if (hit?.zh) {
        apply(item, hit.zh, !!summary);
        if (item.title_zh) { stats.cache_hits++; continue; }
      }
      remaining.push(e);
    }
    if (onlineOn && googleOn && remaining.length) {
      const next = [];
      for (let i = 0; i < remaining.length;) {
        if (runBudget.remainingMs() <= 2500) { stats.deadline_hit = true; next.push(...remaining.slice(i)); break; }
        const chunk = remaining.slice(i, i + 12);
        stats.q_requests++;
        try {
          const out = await googleBatch(chunk.map(e => e.source), { fetchImpl, timeoutMs: Math.min(25000, runBudget.remainingMs()) });
          chunk.forEach((e, j) => { if (!accept(e, out[j], 'q', e.keyQ)) next.push(e); });
          i += chunk.length;
        } catch (e) {
          stats.q_errors++; if (!stats.q_error) stats.q_error = String(e.message || e).slice(0, 200);
          next.push(...remaining.slice(i));
          break;
        }
      }
      remaining = next;
    }
    if (onlineOn && remaining.length && llmMax > 0) {
      const deferred = [];
      let left = remaining.slice();
      for (let used = 0; used < llmMax && left.length; used++) {
        if (!runBudget.tryUse()) { stats[runBudget.exhaustedReason() === 'deadline' ? 'deadline_hit' : 'quota_exhausted'] = true; break; }
        const chunk = left.slice(0, llmBatch);
        stats.g_requests++;
        try {
          let out;
          try {
            out = await pollinationsBatch(chunk.map(e => e.source), { model, fetchImpl, timeoutMs: Math.min(90000, Math.max(5000, runBudget.remainingMs())) });
          } catch (err) {
            if (err && err.retryAfterMs && runBudget.remainingMs() > err.retryAfterMs + 6000) {
              await sleep(err.retryAfterMs);
              stats.g_requests++;
              out = await pollinationsBatch(chunk.map(e => e.source), { model, fetchImpl, timeoutMs: Math.min(90000, Math.max(5000, runBudget.remainingMs())) });
            } else throw err;
          }
          chunk.forEach((e, j) => { if (!accept(e, out[j], 'g', e.keyG)) deferred.push(e); });
          stats.llm_ok++;
          left = left.slice(chunk.length);
        } catch (e) {
          stats.g_errors++; if (!stats.g_error) stats.g_error = String(e.message || e).slice(0, 200);
          break;
        }
      }
      remaining = deferred.concat(left);
    }
    {
      const localTodo = [];
      for (const e of remaining) {
        const hit = cache[e.keyA];
        if (hit?.zh) { apply(e.item, hit.zh, !!e.summary); if (e.item.title_zh) { stats.cache_hits++; continue; } }
        localTodo.push(e);
      }
      for (let i = 0; i < localTodo.length; i += BATCH) {
        const chunk = localTodo.slice(i, i + BATCH);
        if (runBudget.remainingMs() <= 0) { stats.deadline_hit = true; break; }
        try {
          const flat = [];
          for (const e of chunk) { flat.push(e.item.title); if (e.summary) flat.push(e.summary); }
          const out = await local(flat, Math.min(240000, Math.max(1000, runBudget.remainingMs())));
          let k = 0;
          for (const e of chunk) {
            const zh = e.summary ? out[k++] + SEP + out[k++] : out[k++];
            accept(e, zh, 'a', e.keyA);
          }
        } catch (e) {
          stats.local_errors++; if (!stats.local_error) stats.local_error = String(e.message || e).slice(0, 200);
          break;
        }
      }
    }
    {
      const hansTodo = items.filter(i => i.lang === 'zh' && TRAD_SOURCES.has(i.source) && !i.title_zh_hans);
      const pending = [];
      for (const item of hansTodo) {
        const summary = truncate(item.summary || '', SUMMARY_MAX);
        const source = summary ? item.title + SEP + summary : item.title;
        const entry = { item, summary, source, keyH: hash64('h:' + source) };
        const hit = cache[entry.keyH];
        if (hit?.zh) { applyHans(item, hit.zh, !!summary); if (item.title_zh_hans) stats.hans++; else pending.push(entry); }
        else pending.push(entry);
      }
      for (let i = 0; i < pending.length; i += 40) {
        const chunk = pending.slice(i, i + 40);
        try {
          const flat = [];
          for (const e of chunk) { flat.push(e.item.title); if (e.summary) flat.push(e.summary); }
          const out = await local(flat, Math.min(120000, Math.max(1000, runBudget.remainingMs())), 'hans');
          let k = 0;
          for (const e of chunk) {
            const zh = e.summary ? out[k++] + SEP + out[k++] : out[k++];
            if (zh && zh.length >= e.source.length * 0.5) {
              cache[e.keyH] = { zh, ts: Date.now(), engine: 'h' };
              applyHans(e.item, zh, !!e.summary);
              stats.hans++;
            } else stats.hans_deferred++;
          }
        } catch (e) {
          stats.hans_error = String(e.message || e).slice(0, 200);
          stats.hans_deferred += pending.length - i;
          break;
        }
      }
    }
    stats.failed = todo.filter(i => !i.title_zh).length;
    stats.quota_used = runBudget.used;
    stats.quota_max = runBudget.maxRequests;
    stats.engine = engines.size > 1 ? 'mixed' : (engines.values().next().value || (stats.cache_hits ? 'cache' : 'none'));
    pruneCache(cache);
    return stats;
  };
}

export function createTextTranslator({ env = {}, cache = {}, fetchImpl = fetch, runLocalImpl = null, budget = null } = {}) {
  const model = env.POLLINATIONS_MODEL || 'openai-fast';
  const pythonBin = env.PYTHON_BIN || 'python3';
  const scriptPath = env.TRANSLATE_SCRIPT || join(HERE, 'translate.py');
  const local = runLocalImpl || ((texts, timeoutMs) => runLocal(texts, { pythonBin, scriptPath, timeoutMs }));
  const runBudget = budget || createTranslateBudget(env);
  return async function translateTexts(texts) {
    const out = new Array(texts.length).fill(null);
    const stats = { needed: texts.length, cache_hits: 0, translated: 0, failed: 0, chars: 0, engine: 'none', g_requests: 0, g_errors: 0, quota_used: 0, quota_max: 0, model };
    const pending = [];
    texts.forEach((text, idx) => {
      const key = hash64('c:' + text);
      if (cache[key]?.zh) { out[idx] = cache[key].zh; stats.cache_hits++; }
      else pending.push({ idx, text, key });
    });
    for (let i = 0; i < pending.length; i += 40) {
      const chunk = pending.slice(i, i + 40);
      try {
        const zh = await local(chunk.map(e => e.text), Math.min(240000, Math.max(1000, runBudget.remainingMs())));
        chunk.forEach((e, j) => {
          const cleaned = cleanZh(zh[j] || '');
          if (cleaned && qualityOk(e.text, cleaned)) {
            out[e.idx] = cleaned; cache[e.key] = { zh: cleaned, ts: Date.now(), engine: 'ca' };
            stats.translated++; stats.chars += e.text.length;
          }
        });
      } catch { /* 保持 null，调用方后续重试 */ }
    }
    stats.failed = out.filter(x => x === null).length;
    stats.quota_used = runBudget.used; stats.quota_max = runBudget.maxRequests;
    pruneCache(cache);
    return { texts: out, stats };
  };
}
