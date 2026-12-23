// 要点管线（原型，未接生产）：只给精选事件 / 头条（约 100 条量级）生成
// 3 要点 + 关键数字。聚类供数（事件级输入）就绪前默认关闭，不上线开启。
//
// 两种版本，口径必须分清：
// - 确定性版 deterministicPoints：从**已下发**的标题/摘要中挑句，
//   要点是逐字短句（标题或摘要原句），不是改写、不是自有表述；
//   风险与现状标题/摘要下发同级，不新增原文暴露面。_raw 不进确定性版。
// - 模型版 generatePoints(items, {llm})：才做自有表述改写，输入可含
//   RSS 原料 _raw（内部字段，本身不下发），带防逐字搬运校验门，
//   见文件末尾说明。本副本不调用模型。
// 排除清单（韩联社/彭博社/纽约时报/MarketWatch 等）对 points、
// key_numbers、points 包内 coverage 三者同一过滤集，定义在 enrich.mjs。
import { displayTitle, displaySummary, coverageOf, pointsExcluded } from './enrich.mjs';

export { POINTS_EXCLUDED_SOURCES, POINTS_EXCLUDED_MEDIA, pointsExcluded } from './enrich.mjs';

const NUM_RE = /\d+(?:\.\d+)?\s*(?:%|％|人|起|例|年|岁|亿美元|万美元|亿元|万元|亿|万|家|辆|架|艘|枚|个|次|天|小时|公里|吨|美元|英镑)/g;
// 关键数字：与 points 同一排除过滤集，排除清单内来源的数字不提取、不下发。
export function keyNumbers(items, max = 5) {
  const seen = new Map();
  for (const it of items.filter(i => !pointsExcluded(i))) {
    for (const text of [displayTitle(it), displaySummary(it)]) {
      for (const m of String(text).matchAll(NUM_RE)) {
        const k = m[0].replace(/\s+/g, '');
        if (!seen.has(k)) seen.set(k, it.media);
      }
    }
  }
  return [...seen.entries()].slice(0, max).map(([num, media]) => ({ num, media }));
}

// 切句：中文句读（。！？；）后可无空格；英文句读（.!?）后须有空格且
// 下一句以大写字母/数字/引号开头，避免小数（1.94）与缩写被误切。
function splitSentences(text) {
  return String(text || '')
    .split(/(?<=[。！？；])\s*|(?<=[.!?])\s+(?=[A-Z0-9"“'(])/)
    .map(s => s.trim())
    .filter(s => s.length >= 12 && s.length <= 90);
}

// 确定性挑句：只从已下发的标题/摘要中挑信息密度最高的句子，逐字下发
// 短句并标出处——不改写、不拼接、不推断，不是自有表述；风险与现状
// 标题/摘要下发同级。_raw 原料不进确定性版，只供未来模型版作输入。
// 挑句打分：含数字 +3，含专名/引号 +1，长度适中 +1，与已选要点重叠扣分。
export function deterministicPoints(items, { max = 3 } = {}) {
  const usable = items.filter(it => !pointsExcluded(it));
  const pool = [];
  for (const it of usable) {
    const title = displayTitle(it);
    if (title && title.length >= 10) pool.push({ text: title.replace(/[。]+$/, ''), media: it.media, kind: 'title' });
    for (const s of splitSentences(displaySummary(it))) {
      pool.push({ text: s.replace(/[。；.!?]+$/, ''), media: it.media, kind: 'summary' });
    }
  }
  const scored = pool.map(c => {
    let sc = 0;
    if (/\d/.test(c.text)) sc += 3;
    if (/[「“《]/.test(c.text)) sc += 1;
    if (c.text.length >= 18 && c.text.length <= 60) sc += 1;
    if (c.kind === 'title') sc += 1;
    return { ...c, sc };
  }).sort((a, b) => b.sc - a.sc || a.text.length - b.text.length);

  const picked = [];
  const seenWords = new Set();
  for (const c of scored) {
    if (picked.length >= max) break;
    const words = new Set(c.text.replace(/[^\p{L}\p{N}]/gu, '').split(''));
    let overlap = 0;
    for (const w of words) if (seenWords.has(w)) overlap++;
    if (picked.length && overlap / Math.max(1, words.size) > 0.72) continue; // 与已选太像，跳过
    picked.push({ text: c.text, source: c.media });
    for (const w of words) seenWords.add(w);
  }
  return picked;
}

// 事件级要点包：points + key_numbers + coverage，一并下发给前端阅读层。
// 三者同一排除过滤集：coverageOf 默认即排除清单过滤口径（见 enrich.mjs）。
export function eventPoints(items) {
  const points = deterministicPoints(items);
  return {
    points,
    key_numbers: keyNumbers(items),
    coverage: coverageOf(items),
    points_basis: points.length ? 'title-summary' : 'none',
  };
}

/* 模型版接口设计（本副本不调用、不需密钥；自有表述只在这一版成立）：
   generatePointsWithLlm(items, {apiKey, model, fetchImpl}) 与确定性版同签名返回
   {points:[{text,source}], key_numbers, coverage}。
   - _raw 只供模型版作输入，永不进确定性 points；输入只给原料文本
     （_raw 截 3000 字 / 摘要 / 标题）+ media 名，不给链接抓取权限；
     排除清单在调用前已过滤，付费墙源永不进入。
   - Prompt 要点（草案）：
     "你是新闻编辑。只依据下面多家媒体的标题与摘要（及附带的 RSS 原料），
      用自有表述写恰好 3 条要点，每条不超过 60 字，句末标（据 <media>）；
      另列关键数字（数字+单位+出处）。不得补充材料外事实，不得逐字复制
      超过 15 字的原文片段；材料不足时少写，不凑数。只输出 JSON：
      {\"points\":[{\"text\":\"\",\"source\":\"\"}],\"key_numbers\":[{\"num\":\"\",\"media\":\"\"}]}"
   - 校验门：要点条数<=3、单条<=80字、与任一原文最长公共子串<=15字（防逐字搬运）、
     数字须能在原料中找到；不过门整包回落确定性版（标题/摘要挑句，
     points_basis 随之变为 title-summary，前端可据此区分口径）。
   - 成本测算见 README：精选约 100 条/天、每事件一次请求，批处理后请求量级见实测节。 */
export async function generatePoints(items, { llm = null } = {}) {
  if (llm) {
    try {
      const out = await llm(items.filter(it => !pointsExcluded(it)));
      if (out && Array.isArray(out.points) && out.points.length) {
        return { ...out, coverage: coverageOf(items), points_basis: 'llm' };
      }
    } catch { /* 回落确定性版，不阻塞主包 */ }
  }
  return eventPoints(items);
}
