// 条目标注：地域 / 国家 / 议题打分 / 板块分类 / 子分类 / 覆盖分布。
// 纯函数、确定性、无外部请求；同一输入永远同一输出，便于离线复测。
// 字段均为新增下发字段，旧客户端忽略未知字段即可（向后兼容）。

export const CHINA_WATCH_MIN = 35;

// 港台源报本地新闻的降权表（按 media 名，须与 sources.json 的 media 逐字一致，
// 如 s48 为「中央社文化」而非「中央社」，写错则降权永不触发）。
const LOCAL_MEDIA = {
  '南华早报': '香港', '香港电台·财经': '香港', '香港电台·国际': '香港',
  '香港01': '香港', '自由时报': '台湾', '新头壳': '台湾', '中央社文化': '台湾',
};

// 展示文本：优先简体译题，其次译题，再次原题；摘要同理。
export function displayTitle(it) {
  return it.title_zh_hans || it.title_zh || it.title || '';
}
export function displaySummary(it) {
  return it.summary_zh_hans || it.summary_zh || it.summary || '';
}

// 议题打分：打分规则与前端原型 chinaWatchScore 一致（分值/门槛/降权相同）。
// 两处差异：①后端以 region 字段（overseas/hktw/domestic）判定地域，
// 前端以中文地域标判定（映射 overseas=境外、hktw=港台、domestic=国内）；
// ②降权表后端 7 家、前端原型 5 家——后端多「香港01」「中央社文化」两家
// （前端原型降权表未含此二源，后端按同一口径补齐）。
export function chinaWatchScore(it) {
  if (it.region !== 'overseas' && it.region !== 'hktw') {
    return { score: 0, reasons: ['非境外/港台源，不收'] };
  }
  const t = displayTitle(it), s = displaySummary(it);
  let score = 0; const reasons = [];
  const add = (pts, why) => { score += pts; reasons.push(`${why} ${pts > 0 ? '+' : ''}${pts}`); };
  if (/中国|中方|解放军|\bChina\b|\bChinese\b/.test(t)) add(50, '标题中国主体');
  else if (/北京|香港|台湾|Beijing|Hong Kong|Taiwan/.test(t)) add(35, '标题京港台主体');
  else if (/华为|比亚迪|台积电|宁德时代|大疆/.test(t)) add(30, '标题中国实体');
  if (/中国|中方/.test(s)) add(20, '摘要中国');
  else if (/北京|香港|台湾/.test(s)) add(10, '摘要京港台');
  if (/从中国|向中国|赴中国/.test(t)) add(-40, '中国作来源/宾语顺带提及');
  if (/(因为|由于|受|因)中国/.test(t)) add(-40, '「因为中国…」原因从句，中国为市场因素非报道主体');
  const loc = LOCAL_MEDIA[it.media];
  if (loc && t.includes(loc) && !/中国|中方|北京/.test(t)) add(-25, '港台源报本地新闻');
  return { score, reasons };
}

// 议题子分类：财经 / 科技 / 军事 / 社会。强议题词优先于 cat——
// 稀土出口管制是贸易政策不是科技（cat=energy/tech 时旧逻辑误归科技）；
// 无强词再看 cat，余归社会。
export function chinaWatchCategory(it) {
  const t = displayTitle(it) + ' ' + (it.title || '');
  if (/稀土|关税|出口管制|贸易战|贸易限制|股市|人民币汇率|tariff|rare earth|export control/i.test(t)) return 'finance';
  if (/导弹|防空|军舰|战机|卫星武器|解放军|军事演习|军售/.test(t)) return 'mil';
  if (/人工智能|芯片|晶片|半导体|激光|云端算力|\bAI\b|semiconductor/i.test(t)) return 'tech';
  if (it.cat === 'finance') return 'finance';
  if (it.cat === 'tech' || it.cat === 'energy') return 'tech';
  if (it.cat === 'mil') return 'mil';
  const s = displaySummary(it);
  if (/导弹|防空|军舰|战机|解放军|军事/.test(s)) return 'mil';
  if (/人工智能|芯片|半导体|\bAI\b/.test(s)) return 'tech';
  if (/股市|股票|贸易|关税|稀土|经济|出口管制/.test(s)) return 'finance';
  return 'society';
}
const CW_SUB_ZH = { finance: '财经', tech: '科技', mil: '军事', society: '社会' };

// 外媒看中国是时效频道：超过 48 小时的条目不再挂牌（旧逻辑 72h 窗口内
// 3 天前的高分条目混在尾部/按分排序时浮到前面，看着像排序坏了）。
// 返回下发字段 china_watch；未命中返回 null（不占体积、前端按空处理）。
// ts 随牌下发，前端排序/新鲜度标注不必再猜。
export const CHINA_WATCH_MAX_AGE_MS = 48 * 3600 * 1000;
export function chinaWatch(it, now = Date.now()) {
  if (it.ts && now - it.ts > CHINA_WATCH_MAX_AGE_MS) return null;
  const { score } = chinaWatchScore(it);
  if (score < CHINA_WATCH_MIN) return null;
  return { score, sub: CW_SUB_ZH[chinaWatchCategory(it)], ts: it.ts || null };
}

/* ---------------- 板块分类（cat 缺失补规则） ----------------
   背景：综合类源（世界新闻频道等）无源级 cat，条目 cat=null。
   规则：标题+摘要关键词打分，命中板块须达阈值且领先次名，
   否则回落 world（综合源的默认板块）；源已有 cat 时不覆盖。
   顺序即优先级权重：军事/体育/健康等特征词强，先判；财经/科技/新能源次之。 */
/* 关键词表注意词边界：\bAI\b 双边界——旧表 AI\b 只带尾边界，
   姓氏 Lai、Dubai 等词尾 ai 被误判科技·AI（黎智英条目实证）。
   health 不收裸「医院/健康/hospital/health」：人物住院是政治新闻，
   不是健康频道（同批实证）；健康须有疾病/疫情/医疗体系主体词。 */
const CAT_RULES = [
  ['mil', /导弹|防空系统|军舰|战机|战斗机|轰炸机|航母|潜艇|无人机袭击|空袭|袭击|打击|军事援助|军备|军购|武器采购|国防预算|国防开支|武器|弹道|核武器|解放军|军队|士兵|炮击|火箭弹|missile|airstrike|warship|fighter jet|ballistic|military aid|arms deal|defen[cs]e spending|troops/i],
  ['sports', /英超|世界杯|足球|足协|球王|篮球|网球|奥运|球员|联赛|进球|冠军赛|马拉松|高尔夫|\bF1\b|赛车|football|soccer|Premier League|Olympic|tennis|basketball|World Cup/i],
  ['health', /病例|疫情|病毒|疫苗|疾病|感染|医疗|医生|患者|癌症|流感|新冠|中东呼吸|医保|医疗系统|公共卫生|virus|vaccine|disease|outbreak|cancer|infection|epidemic|pandemic|public health/i],
  ['finance', /股市|股票|股价|市值|央行|利率|通胀|关税|贸易战|出口管制|稀土|经济增长|GDP|失业率|债券|汇率|人民币|美元指数|财政|预算赤字|救助贷款|IMF|stock|shares|inflation|tariff|central bank|interest rate|economy|trade deal/i],
  ['tech', /人工智能|芯片|晶片|半导体|大模型|机器人|软件|互联网|手机发布|操作系统|云计算|数据中心|\bAI\b|chip|semiconductor|artificial intelligence|software|smartphone/i],
  ['energy', /电动车|电动汽车|新能源|太阳能|风电|光伏|电池|充电桩|油价|原油|天然气|核电|electric vehicle|\bEV\b|solar|wind power|battery|oil price/i],
  ['culture', /电影|票房|好莱坞|首映|导演|演员|影展|音乐会|演唱会|图书|小说|博物馆|艺术展|戏剧|流媒体剧|film|movie|box office|Hollywood|concert|museum|novel/i],
];
/* 主题守卫：标题是政治/司法/灾害主体时，科技/健康/文化/财经的
   顺带命中（住院、媒体大亨、票房式金额）不得把条目拖离 world。
   军事/体育/新能源不在守卫降级之列（军备采购标题常带金额/合同）。 */
const POLITICAL_GUARD = /呼吁释放|国安法|判刑|判处|监禁|民主派|议员|外交部|选举|法院|判决|pro-democracy|national security law|sentenced|election|parliament/i;
const DISASTER_GUARD = /(列车|火车|地铁|飞机|航班|客机|轮船|渡轮).{0,8}(脱轨|相撞|坠毁|坠机|事故|起火|沉没)|地震|洪水|山火|飓风|矿难|earthquake|derail|plane crash/i;
function countHits(re, text, cap) {
  const g = new RegExp(re.source, 'gi');
  let n = 0;
  for (const _ of String(text).matchAll(g)) { if (++n >= cap) break; }
  return n;
}
export function classifyCat(it) {
  if (it.cat) return { cat: it.cat, via: 'source', score: 0, second: 0 };
  const t = displayTitle(it), s = displaySummary(it);
  const text = `${t} ${it.title || ''}`;
  const body = `${s} ${it.summary || ''}`;
  let best = null, bestScore = 0, second = 0;
  for (const [cat, re] of CAT_RULES) {
    // 命中计数而非二值：沙丘票房（票房/好莱坞/box office/Hollywood）
    // 须压过顺带一句「自疫情以来」；旧二值打分同分按表序 health 先赢。
    const sc = countHits(re, text, 4) * 3 + countHits(re, body, 3);
    if (sc > bestScore) { second = bestScore; bestScore = sc; best = cat; }
    else if (sc > second) second = sc;
  }
  // 标题命中（>=3）且严格领先才改判；仅摘要命中/同分不改，宁缺毋滥回 world
  if (!best || bestScore < 3 || bestScore <= second)
    return { cat: 'world', via: 'default', score: bestScore, second };
  if (best === 'mil' && /极端天气|暴风雪|寒潮|热浪|台风|暴雨/.test(text) &&
      !/导弹|空袭|军舰|战机|军队|士兵/.test(text))
    return { cat: 'world', via: 'guard', score: bestScore, second };
  if (['tech', 'health', 'culture', 'finance'].includes(best) && bestScore < 9 &&
      (POLITICAL_GUARD.test(text) || DISASTER_GUARD.test(text)))
    return { cat: 'world', via: 'guard', score: bestScore, second };
  return { cat: best, via: 'keyword', score: bestScore, second };
}

/* ---------------- 子分类（subcat） ----------------
   每板块一组关键词，标题优先、摘要佐证；无命中返回 null（不硬凑）。
   下发中文子分类名，前端胶囊直接用。 */
const SUBCAT_RULES = {
  finance: [
    ['宏观', /央行|利率|通胀|GDP|经济增长|失业|财政|货币政策|美联储|降息|加息|central bank|inflation|interest rate/i],
    ['市场', /股市|股票|股价|指数|债券|收益率|汇率|期货|大宗商品|stock|shares|bond|yield|market/i],
    ['公司', /财报|营收|利润|收购|并购|上市|IPO|裁员|CEO|earnings|revenue|acquisition/i],
    ['贸易', /关税|贸易|出口|进口|供应链|tariff|trade|export/i],
    ['能源与大宗', /油价|原油|天然气|黄金|铜价|\boil\b|gold/i],
  ],
  tech: [
    ['AI', /人工智能|大模型|ChatGPT|OpenAI|生成式|算力|\bAI\b|artificial intelligence/i],
    ['芯片', /芯片|半导体|晶圆|光刻|chip|semiconductor/i],
    ['互联网', /社交媒体|平台|电商|短视频|搜索引擎|social media|platform/i],
    ['消费电子', /手机|电脑|耳机|智能手表|smartphone|laptop/i],
    ['航天', /火箭|卫星|太空|登月|rocket|satellite|space/i],
    ['网络安全', /黑客|数据泄露|网络攻击|勒索软件|hacker|data breach|cyber/i],
  ],
  energy: [
    ['电动车', /电动车|电动汽车|充电|electric vehicle|\bEV\b/i],
    ['电池', /电池|储能|锂|battery|storage/i],
    ['光伏风电', /太阳能|光伏|风电|solar|wind/i],
    ['油气', /油价|原油|天然气|页岩|\boil\b|\bgas\b/i],
    ['核能', /核电|核能|反应堆|nuclear/i],
    ['气候', /气候|碳排放|减排|climate|emission/i],
  ],
  mil: [
    ['冲突战况', /空袭|炮击|进攻|停火|战场|袭击|打击|爆炸|airstrike|ceasefire/i],
    ['装备', /导弹|战机|军舰|航母|潜艇|坦克|missile|warship/i],
    ['军售', /军售|出售.*武器|arms sale|weapons sale/i],
    ['战略', /北约|威慑|核武器|防务|NATO|deterrence/i],
  ],
  world: [
    ['冲突', /战争|空袭|袭击|爆炸|停火|导弹|\bwar\b|attack|explosion/i],
    ['外交', /外交|峰会|会晤|制裁|条约|大使|diplomat|summit|sanction/i],
    ['政治', /选举|总统|总理|议会|政党|投票|election|president|parliament/i],
    ['灾害', /地震|洪水|火灾|飓风|矿难|船难|earthquake|flood|wildfire/i],
    ['社会', /移民|抗议|法院|判决|警方|犯罪|migrant|protest|court|police/i],
  ],
  health: [
    ['疫情', /疫情|病毒|感染|病例|outbreak|virus/i],
    ['医药', /药物|疫苗|临床|药企|drug|vaccine/i],
    ['医疗政策', /医保|医疗补助|医院|health care|hospital/i],
    ['科研', /研究|基因|癌症|research|gene|cancer/i],
  ],
  sports: [
    ['足球', /足球|英超|世界杯|进球|football|soccer/i],
    ['篮球', /篮球|NBA|basketball/i],
    ['网球', /网球|大满贯|tennis/i],
    ['综合', /奥运|马拉松|高尔夫|Olympic/i],
    ['赛事', /比赛|联赛|冠军|球员|球队|教练|转会|match|league/i],
  ],
  culture: [
    ['影视', /电影|电视剧|流媒体|票房|film|movie/i],
    ['音乐', /音乐|演唱会|专辑|concert|album/i],
    ['图书', /图书|小说|出版|novel|book/i],
    ['艺术', /博物馆|艺术|展览|museum|art/i],
  ],
};
export function subcatOf(it) {
  const rules = SUBCAT_RULES[it.cat];
  if (!rules) return null;
  const t = `${displayTitle(it)} ${it.title || ''}`;
  const s = `${displaySummary(it)} ${it.summary || ''}`;
  for (const [name, re] of rules) if (re.test(t)) return name;
  for (const [name, re] of rules) if (re.test(s)) return name;
  return null;
}

/* ---------------- 要点排除清单（单一事实源） ----------------
   明示禁转载 / 禁 AI 利用、付费墙源，不进要点管线；points、key_numbers、
   points 包内 coverage 共用同一过滤集（定义在此处避免循环导入，
   points.mjs 转出同名符号）。按 source id 与 media 名双查；
   新增源默认不在清单内，接入前须人工核权利。 */
export const POINTS_EXCLUDED_SOURCES = new Set([
  's10', // 韩联社中文：页脚明示未经授权严禁转载复制及用于 AI 开发
  's16', // 彭博社：付费墙
  's07', // 纽约时报：付费墙
  's34', // MarketWatch（道琼斯系）：付费墙
]);
export const POINTS_EXCLUDED_MEDIA = new Set(['韩联社', '彭博社', '纽约时报', 'MarketWatch', '华尔街日报']);
export function pointsExcluded(it) {
  return POINTS_EXCLUDED_SOURCES.has(it.source) || POINTS_EXCLUDED_MEDIA.has(it.media);
}

/* ---------------- 覆盖分布 ----------------
   事件级字段 coverage:{domestic,overseas,hktw}，按来源（media）去重计数，
   单位为「家」。默认与 points/key_numbers 同一排除过滤集：排除清单内
   来源不计入（points 包口径）；需要全量覆盖图例时显式传
   { includeExcluded: true }（前端按条目 region 自行复算亦为全量口径）。
   条目级只下发 region，后端在事件对象上直接给出，图例无需再算。 */
export function coverageOf(items, { includeExcluded = false } = {}) {
  const sets = { domestic: new Set(), overseas: new Set(), hktw: new Set() };
  for (const it of items || []) {
    if (!includeExcluded && pointsExcluded(it)) continue;
    if (it.region in sets) sets[it.region].add(it.media || it.source);
  }
  return {
    domestic: sets.domestic.size,
    overseas: sets.overseas.size,
    hktw: sets.hktw.size,
  };
}

// 给一批条目补齐标注字段（就地修改并返回）。
// sourcesById: Map(id -> source 配置)，提供 country / region / cat。
// 标注重算：每轮都按当前标题/摘要与源配置重算，不沿用旧标注——
// 翻译补齐、标题更新、源配置变更后，旧 subcat/china_watch/cat 不得残留。
// cat 口径：源有 cat 以源为准；源无 cat 每轮按关键词改判（旧值可能是
// 上一轮在译题缺失时判的）；源未知（不在 sourcesById）时保留已有 cat，
// 无 cat 才改判，避免误伤来源不明的存量条目。
export function enrichItems(items, sourcesById = new Map(), now = Date.now()) {
  for (const it of items) {
    const src = sourcesById.get(it.source);
    if (src) {
      it.country = src.country ?? null;
      it.region = src.region ?? null;
      if (src.cat) {
        // 源级 cat 是频道口径不是主题口径：综合频道会转报别家主题
        // （财经频道报军备采购、健康频道报票房）。主题证据足够强
        // （标题多命中且大比分领先）时按主题改判，弱证据仍以源为准。
        const kw = classifyCat({ ...it, cat: null });
        it.cat = (kw.via === 'keyword' && kw.cat !== src.cat &&
                  kw.score >= 12 && kw.score - kw.second >= 6) ? kw.cat : src.cat;
      } else {
        it.cat = classifyCat({ ...it, cat: null }).cat;
      }
    } else {
      if (it.region === undefined) it.region = null;
      if (it.country === undefined) it.country = null;
      if (!it.cat) it.cat = classifyCat(it).cat;
    }
    // ts（毫秒）+ date（北京时间日期）完整下发；published_at 保留兼容。
    // 以 published_at 为准每轮重算 ts/date，三者永远一致（含未来时间
    // 已在 finalizeItems 钳制 published_at 的情形）。ts 先算，
    // china_watch 年龄门要用。
    const t = it.published_at ? Date.parse(it.published_at) : NaN;
    if (Number.isFinite(t)) it.ts = t;
    if (it.ts === undefined) it.ts = null;
    it.date = it.ts ? dayKeyBj(it.ts) : null;
    it.subcat = subcatOf(it);
    it.china_watch = chinaWatch(it, now);
  }
  assignTopicKeys(items);
  return items;
}

/* ---------------- 同题提示（topic_key） ----------------
   聚类在前端按实体词表做，议题词（稀土/出口管制类）不在词表时
   同题多家散列（2026-12-24 稀土 5 条标杆：标题 bigram Jaccard
   0.11–0.46、共享议题词但实体桥梁不足）。后端补一层保守同题提示：
   标题稀有中文 bigram（全包 df 2–10、不含数字）共享 ≥4 且
   Jaccard ≥0.22、48 小时内、不同媒体 → 同组，topic_key 取组内
   最小条目 id。只认中文 bigram：英文公司名共享会把同公司不同
   事件并成一题（Anthropic 7 条样本实证）；简报/头条类不参与。
   只下发提示不删条不合并，前端可把同 topic_key 的簇/单条并排；
   旧客户端忽略未知字段。阈值宁紧勿松：误并比漏并伤定位。 */
export function titleBigrams(text) {
  const clean = String(text || '').toLowerCase().replace(/[^0-9a-z\u4e00-\u9fff]/g, '');
  const s = new Set();
  for (let i = 0; i + 1 < clean.length; i++) s.add(clean.slice(i, i + 2));
  return s;
}
const TOPIC_SKIP = /头条新闻|历史上的今天|重要新闻|新闻回顾|简报|要闻一览|晨报|晚报|早报|速览|盘点/;
export function assignTopicKeys(items) {
  for (const it of items) delete it.topic_key;
  items = items.filter(it => !TOPIC_SKIP.test(displayTitle(it)));
  const grams = items.map(it => titleBigrams(displayTitle(it)));
  const df = new Map();
  for (const g of grams) for (const x of g) df.set(x, (df.get(x) || 0) + 1);
  const rare = grams.map(g => new Set([...g].filter(x => df.get(x) >= 2 && df.get(x) <= 10 && /[\u4e00-\u9fff]/.test(x) && !/\d/.test(x))));
  const byGram = new Map();
  rare.forEach((set, i) => set.forEach(x => {
    if (!byGram.has(x)) byGram.set(x, []);
    byGram.get(x).push(i);
  }));
  const parent = items.map((_, i) => i);
  const find = x => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  const pairShared = new Map();
  for (const list of byGram.values())
    for (let a = 0; a < list.length; a++) for (let b = a + 1; b < list.length; b++) {
      const key = list[a] * 100000 + list[b];
      pairShared.set(key, (pairShared.get(key) || 0) + 1);
    }
  for (const [key, shared] of pairShared) {
    if (shared < 4) continue;
    const a = Math.floor(key / 100000), b = key % 100000;
    if (items[a].media === items[b].media) continue;
    if (items[a].ts && items[b].ts && Math.abs(items[a].ts - items[b].ts) > 48 * 3600 * 1000) continue;
    const A = grams[a], B = grams[b];
    let inter = 0;
    for (const g of A) if (B.has(g)) inter++;
    const jac = inter / (A.size + B.size - inter || 1);
    if (jac < 0.22) continue;
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  }
  const groups = new Map();
  items.forEach((it, i) => {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(it);
  });
  for (const rows of groups.values()) {
    if (new Set(rows.map(x => x.media)).size < 2) continue;
    const key = 't' + rows.map(x => x.id).sort()[0].slice(0, 12);
    for (const it of rows) it.topic_key = key;
  }
  return items;
}

export function dayKeyBj(ts) {
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
