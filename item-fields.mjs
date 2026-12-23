// 条目契约字段盖章：paywall / cs / primary_links（契约见 ../CONTRACT.md §3）。
// paywall 按源定性判定（content-rights.json sources[source].access）；
// 未知源/白名单缺失时静态集兜底，未知源不因未核而全员标付费。
// 静态集与前端 paywall-compensation.mjs 的 PAYWALL_MEDIA/PAYWALL_SOURCES
// 必须同集（部署单元不同各存一份，contract-test.mjs 校验对齐）。

// 计量/混合付费（summary_only）+ 硬付费墙（付费类 exclude）。
// 韩联社是权利排除不是付费墙，不进本集。
export const PAYWALL_SOURCES = new Set([
  's05', // 南华早报（计量）
  's06', // 海峡时报（计量）
  's07', // 纽约时报
  's13', // 华盛顿邮报（计量）
  's16', // 彭博社
  's17', // MIT科技评论（计量）
  's23', // STAT（计量）
  's29', // 日本时报（计量）
  's34', // MarketWatch
  's41', // Nature（混合）
]);
export const PAYWALL_MEDIA = new Set([
  '彭博社', '纽约时报', 'MarketWatch', '华尔街日报', '金融时报', '经济学人',
  'Financial Times', 'The Economist', 'Wall Street Journal',
  '南华早报', '海峡时报', '华盛顿邮报', 'MIT科技评论', 'STAT', '日本时报', 'Nature',
]);
export const RIGHTS_EXCLUDED_SOURCES = new Set(['s10']); // 韩联社
export const RIGHTS_EXCLUDED_MEDIA = new Set(['韩联社']);

export function isRightsExcluded(it) {
  return RIGHTS_EXCLUDED_SOURCES.has(it?.source) || RIGHTS_EXCLUDED_MEDIA.has(it?.media);
}

// 按源定性判定（复审轮2 P1-4）：只看源级 access，不走 rightsFor 的
// 逐条判定——rightsFor 为正文抓取 fail-closed，未知源/host_mismatch/
// no_hosts 都降 summary_only，若拿来标 paywall 会把未核新源全员标付费、
// 把免费源的转载/跳转链接（host_mismatch，如 BBC 条目落在聚合域名）
// 误标付费墙。host_mismatch 只影响「抓不抓正文」，不改变源是否付费。
// 规则：源已定性 full -> false；summary_only（计量/混合）-> true；
// exclude -> 权利排除（韩联社，上面已拦）false、其余付费类 true。
// 源未定性（未知源/白名单缺失/access 非法）-> 静态集兜底：命中已知
// 付费媒体/源才 true，未知源默认 false（不全员付费；正文抓取仍由
// rightsFor fail-closed 只用摘要，两件事分开）。
export function classifyPaywall(it, rights = null) {
  if (isRightsExcluded(it)) return false;
  const entry = rights?.sources?.[it?.source];
  if (entry && ['full', 'summary_only', 'exclude'].includes(entry.access))
    return entry.access !== 'full';
  return PAYWALL_SOURCES.has(it?.source) || PAYWALL_MEDIA.has(it?.media);
}

/* ---------- 一手材料链接 v1（规则产出，只链不抓） ----------
   标题/中文摘要命中机构名 -> 官方直达页。宁缺毋滥：只收域名可信
   （与前端 validatePrimaryLink 登记表对齐）、指向机构官方站点的链接；
   不做搜索链接冒充一手材料。登记表新增域名须人工核。 */
export const PRIMARY_REGISTRY = [
  { keys: ['美联储', 'Federal Reserve', 'Fed '], type: 'official_statement', url: 'https://www.federalreserve.gov/newsevents/pressreleases.htm', label: '美联储新闻稿' },
  { keys: ['欧洲央行', 'European Central Bank', 'ECB'], type: 'official_statement', url: 'https://www.ecb.europa.eu/press/pr/html/index.en.html', label: '欧洲央行新闻稿' },
  { keys: ['国际货币基金', 'IMF'], type: 'data_release', url: 'https://www.imf.org/en/News', label: 'IMF 新闻与数据' },
  { keys: ['世界银行', 'World Bank'], type: 'data_release', url: 'https://www.worldbank.org/en/news', label: '世界银行新闻' },
  { keys: ['联合国', 'United Nations'], type: 'official_statement', url: 'https://www.un.org/en/news', label: '联合国新闻' },
  { keys: ['世卫组织', '世界卫生组织', 'WHO'], type: 'official_statement', url: 'https://www.who.int/news', label: '世卫组织新闻' },
  { keys: ['NASA', '美国国家航空航天局'], type: 'press_release', url: 'https://www.nasa.gov/news/', label: 'NASA 新闻稿' },
  { keys: ['美国证券交易委员会', 'SEC '], type: 'filing', url: 'https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany', label: 'SEC 披露检索' },
  { keys: ['港交所', '香港交易所', '披露易'], type: 'filing', url: 'https://www.hkexnews.hk/index_c.htm', label: '港交所披露易' },
  { keys: ['上交所', '上海证券交易所'], type: 'filing', url: 'https://www.sse.com.cn/disclosure/', label: '上交所信息披露' },
  { keys: ['深交所', '深圳证券交易所'], type: 'filing', url: 'https://www.szse.cn/disclosure/index.html', label: '深交所信息披露' },
  { keys: ['巨潮资讯'], type: 'filing', url: 'https://www.cninfo.com.cn/new/index', label: '巨潮资讯披露' },
  { keys: ['中国人民银行', '央行'], type: 'official_statement', url: 'https://www.pbc.gov.cn/goutongjiaoliu/113456/113469/index.html', label: '中国人民银行新闻' },
  { keys: ['证监会'], type: 'official_statement', url: 'https://www.csrc.gov.cn/csrc/c100028/common_list.shtml', label: '证监会新闻' },
  { keys: ['国家统计局'], type: 'data_release', url: 'https://www.stats.gov.cn/sj/zxfb/', label: '国家统计局数据发布' },
];

export function primaryLinksFor(it, registry = PRIMARY_REGISTRY) {
  const text = `${it?.title_zh || ''} ${it?.title || ''} ${it?.summary_zh || ''}`;
  const out = [];
  for (const r of registry) {
    if (out.length >= 3) break;
    if (r.keys.some(k => text.includes(k)))
      out.push({ type: r.type, url: r.url, label: r.label });
  }
  return out;
}

// 就地盖章（每轮重算，旧值不残留）：paywall 恒下发；cs 与
// feed.content.items 同源；primary_links 缺失=空；hero 由 hero 步单独盖，
// 这里先剥离防存量残留（hero 步在盖章之后运行）。
export function stampItemFields(items, { rights = null, contentItems = null } = {}) {
  for (const it of items || []) {
    it.paywall = classifyPaywall(it, rights);
    const day = contentItems?.[it.id];
    if (day) it.cs = day; else delete it.cs;
    const links = primaryLinksFor(it);
    if (links.length) it.primary_links = links; else delete it.primary_links;
    delete it.hero;
  }
  return items;
}
