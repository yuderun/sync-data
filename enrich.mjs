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

// 议题子分类：财经 / 科技 / 军事 / 社会（cat 优先，无 cat 用关键词，余归社会）
export function chinaWatchCategory(it) {
  if (it.cat === 'finance') return 'finance';
  if (it.cat === 'tech' || it.cat === 'energy') return 'tech';
  if (it.cat === 'mil') return 'mil';
  const t = displayTitle(it) + displaySummary(it);
  if (/导弹|防空|军舰|战机|卫星武器|解放军|军事/.test(t)) return 'mil';
  if (/人工智能|AI|芯片|晶片|半导体|激光|科技|云端算力/.test(t)) return 'tech';
  if (/股市|股票|贸易|关税|稀土|经济|出口管制/.test(t)) return 'finance';
  return 'society';
}
const CW_SUB_ZH = { finance: '财经', tech: '科技', mil: '军事', society: '社会' };

// 返回下发字段 china_watch；未命中返回 null（不占体积、前端按空处理）。
export function chinaWatch(it) {
  const { score } = chinaWatchScore(it);
  if (score < CHINA_WATCH_MIN) return null;
  return { score, sub: CW_SUB_ZH[chinaWatchCategory(it)] };
}

/* ---------------- 板块分类（cat 缺失补规则） ----------------
   背景：综合类源（世界新闻频道等）无源级 cat，条目 cat=null。
   规则：标题+摘要关键词打分，命中板块须达阈值且领先次名，
   否则回落 world（综合源的默认板块）；源已有 cat 时不覆盖。
   顺序即优先级权重：军事/体育/健康等特征词强，先判；财经/科技/新能源次之。 */
const CAT_RULES = [
  ['mil', /导弹|防空系统|军舰|战机|战斗机|轰炸机|航母|潜艇|无人机袭击|空袭|打击|袭击|军事援助|武器|弹道|核武器|解放军|北约.*军|军队|士兵|炮击|火箭弹|missile|airstrike|warship|fighter jet|ballistic|military aid|troops/i],
  ['sports', /英超|世界杯|足球|足协|球王|篮球|网球|奥运|球员|联赛|进球|冠军赛|马拉松|高尔夫|F1|赛车|football|soccer|Premier League|Olympic|tennis|basketball|World Cup/i],
  ['health', /病例|疫情|病毒|疫苗|医院|疾病|感染|医疗|健康|癌症|流感|新冠|中东呼吸|virus|vaccine|disease|hospital|outbreak|cancer|infection/i],
  ['finance', /股市|股票|股价|央行|利率|通胀|关税|贸易战|出口管制|经济增长|GDP|失业率|债券|汇率|人民币|美元指数|财政|预算赤字|救助贷款|IMF|stock|shares|inflation|tariff|central bank|interest rate|economy|trade deal/i],
  ['tech', /人工智能|芯片|半导体|大模型|机器人|软件|互联网|手机发布|操作系统|云计算|数据中心|AI\b|chip|semiconductor|artificial intelligence|software|smartphone/i],
  ['energy', /电动车|电动汽车|新能源|太阳能|风电|光伏|电池|充电桩|油价|原油|天然气|核电|electric vehicle|\bEV\b|solar|wind power|battery|oil price/i],
  ['culture', /电影|票房|音乐会|演唱会|图书|小说|博物馆|艺术展|戏剧|流媒体剧|film|movie|box office|concert|museum|novel/i],
];
export function classifyCat(it) {
  if (it.cat) return { cat: it.cat, via: 'source' };
  const t = displayTitle(it), s = displaySummary(it);
  const text = `${t} ${it.title || ''}`;
  const body = `${s} ${it.summary || ''}`;
  let best = null, bestScore = 0, second = 0;
  for (const [cat, re] of CAT_RULES) {
    let sc = 0;
    if (re.test(text)) sc += 3;
    if (re.test(body)) sc += 1;
    if (sc > bestScore) { second = bestScore; bestScore = sc; best = cat; }
    else if (sc > second) second = sc;
  }
  // 标题命中（>=3）才改判；仅摘要命中不改，避免顺带提及误判
  if (best && bestScore >= 3) return { cat: best, via: 'keyword' };
  return { cat: 'world', via: 'default' };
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
    ['AI', /人工智能|大模型|ChatGPT|OpenAI|生成式|算力|AI\b|artificial intelligence/i],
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
export function enrichItems(items, sourcesById = new Map()) {
  for (const it of items) {
    const src = sourcesById.get(it.source);
    if (src) {
      it.country = src.country ?? null;
      it.region = src.region ?? null;
      it.cat = src.cat || classifyCat({ ...it, cat: null }).cat;
    } else {
      if (it.region === undefined) it.region = null;
      if (it.country === undefined) it.country = null;
      if (!it.cat) it.cat = classifyCat(it).cat;
    }
    it.subcat = subcatOf(it);
    it.china_watch = chinaWatch(it);
    // ts（毫秒）+ date（北京时间日期）完整下发；published_at 保留兼容。
    // 以 published_at 为准每轮重算 ts/date，三者永远一致（含未来时间
    // 已在 finalizeItems 钳制 published_at 的情形）。
    const t = it.published_at ? Date.parse(it.published_at) : NaN;
    if (Number.isFinite(t)) it.ts = t;
    if (it.ts === undefined) it.ts = null;
    it.date = it.ts ? dayKeyBj(it.ts) : null;
  }
  return items;
}

export function dayKeyBj(ts) {
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
