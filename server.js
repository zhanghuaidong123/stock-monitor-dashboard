'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, 'public');
const cache = new Map();

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36';

function num(v) {
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}
function round(v, d = 2) {
  const p = Math.pow(10, d);
  return Math.round(v * p) / p;
}
function memo(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < ttlMs) return Promise.resolve(hit.v);
  return fn().then(v => {
    cache.set(key, { t: Date.now(), v });
    return v;
  });
}
async function getText(url, gbk = false, timeout = 14000) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      'Referer': 'https://emweb.securities.eastmoney.com/',
      'Accept': '*/*'
    },
    signal: AbortSignal.timeout(timeout)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  return gbk ? new TextDecoder('gbk').decode(buf) : buf.toString('utf8');
}
async function getJSON(url, gbk = false) {
  const txt = await getText(url, gbk);
  return JSON.parse(txt);
}
function normalizeCode(raw) {
  const s = String(raw || '').trim().toUpperCase();
  const m = s.match(/(\d{6})/);
  if (!m) throw new Error('请输入6位A股代码或公司名称');
  const code = m[1];
  let prefix = 'SH';
  if (code.startsWith('0') || code.startsWith('3')) prefix = 'SZ';
  else if (code.startsWith('4') || code.startsWith('8') || code.startsWith('9')) prefix = 'BJ';
  if (code.startsWith('9')) prefix = 'SH';
  return { code, prefix, tencent: prefix.toLowerCase() + code, em: prefix + code, secid: (prefix === 'SH' ? '1.' : '0.') + code };
}

// ---------- 搜索 ----------
async function searchCompanies(q) {
  const key = 'search:' + q;
  return memo(key, 30 * 60 * 1000, async () => {
    const url = `https://searchapi.eastmoney.com/api/suggest/get?input=${encodeURIComponent(q)}&type=14&token=D43BF722C8E33BDC906FB84D85E326E8&count=10`;
    const j = await getJSON(url);
    const list = (j?.QuotationCodeTable?.Data || []).filter(x => x.Classify === 'AStock');
    return list.map(x => ({
      code: x.Code,
      name: x.Name,
      pinyin: x.PinYin,
      market: x.SecurityTypeName || '',
      quoteId: x.QuoteID
    }));
  });
}

// ---------- 实时行情（腾讯） ----------
async function fetchQuote(tencentCode) {
  const txt = await getText(`https://qt.gtimg.cn/q=${tencentCode}`, true, 10000);
  const m = txt.match(/="([^"]+)"/);
  if (!m) return null;
  const a = m[1].split('~');
  const ts = a[30] || '';
  const asOf = ts.length >= 14 ? `${ts.slice(0,4)}-${ts.slice(4,6)}-${ts.slice(6,8)} ${ts.slice(8,10)}:${ts.slice(10,12)}` : '';
  return {
    name: a[1], code: a[2], price: num(a[3]), prevClose: num(a[4]),
    change: num(a[31]), changePct: num(a[32]),
    turnoverPct: num(a[38]), peTtm: num(a[39]),
    floatMcap: num(a[44]), totalMcap: num(a[45]), pb: num(a[46]),
    shares: num(a[72]) || num(a[73]),
    high52: num(a[67]), low52: num(a[68]),
    asOf
  };
}

// ---------- 周K线（腾讯，不复权） ----------
async function fetchWeekly(tencentCode) {
  const j = await getJSON(`https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${tencentCode},week,,,600,`);
  const d = j?.data?.[tencentCode] || {};
  const rows = d.week || d.qfqweek || [];
  return rows.map(r => ({ date: r[0], close: num(r[2]), volume: num(r[5]) })).filter(r => r.close > 0);
}

// ---------- 资产负债表（东财 F10） ----------
async function fetchBalance(em, period) {
  let lastErr = null;
  for (const ct of [4, 2, 3, 1]) {
    try {
      const dates = await getJSON(`https://emweb.securities.eastmoney.com/PC_HSF10/NewFinanceAnalysis/ZCFZBDateAjaxNew?companyType=${ct}&reportDateType=0&reportType=1&code=${em}`);
      const list = dates?.data || [];
      if (!list.length) continue;
      const latest = (list.some(x => x.REPORT_DATE.slice(0, 10) === period) ? period : list[0].REPORT_DATE.slice(0, 10));
      const raw = await getJSON(`https://emweb.securities.eastmoney.com/PC_HSF10/NewFinanceAnalysis/ZCFZBajaxNew?companyType=${ct}&reportDateType=0&reportType=1&dates=${latest}&code=${em}`);
      const d = raw?.data?.[0];
      if (!d || !d.TOTAL_ASSETS) continue;
      return {
        reportDate: latest,
        reportName: d.REPORT_DATE_NAME || list[0].REPORT_DATE_NAME || '',
        noticeDate: (d.NOTICE_DATE || '').slice(0, 10),
        raw: d,
        history: list.map(x => ({ date: x.REPORT_DATE.slice(0, 10), name: x.REPORT_DATE_NAME }))
      };
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('未获取到资产负债表');
}

function mapBalance(d) {
  const n = k => num(d[k]);
  const cash = n('MONETARYFUNDS');
  const rece = n('NOTE_ACCOUNTS_RECE') || n('ACCOUNTS_RECE');
  const prepay = n('PREPAYMENT');
  const inventory = n('INVENTORY');
  const longInvest = n('LONG_EQUITY_INVEST') + n('OTHER_NONCURRENT_FINASSET') + n('CREDITOR_INVEST') + n('OTHER_CREDITOR_INVEST');
  const fixed = n('FIXED_ASSET') + n('CIP') + n('INVEST_REALESTATE');
  const intangible = n('INTANGIBLE_ASSET') + n('DEVELOP_EXPENSE') + n('GOODWILL');
  const totalAssets = n('TOTAL_ASSETS');
  const totalCurAssets = n('TOTAL_CURRENT_ASSETS');
  const totalNonCurAssets = n('TOTAL_NONCURRENT_ASSETS');
  // 其它流动/其它固定以差额兜底，保证 9 项合计 = 总资产（与原图口径一致）
  // 金融企业不划分流动/非流动，用总资产/总负债差额兜底
  const isFinancial = totalCurAssets <= 0 || n('TOTAL_CURRENT_LIAB') <= 0;
  const otherCurAsset = isFinancial
    ? Math.max(0, totalAssets - cash - rece - prepay - inventory - longInvest - fixed - intangible)
    : Math.max(0, totalCurAssets - cash - rece - prepay - inventory);
  const otherFixed = isFinancial ? 0 : Math.max(0, totalNonCurAssets - longInvest - fixed - intangible);

  const shortLoan = n('SHORT_LOAN') + n('NONCURRENT_LIAB_1YEAR');
  const payable = n('NOTE_ACCOUNTS_PAYABLE') || n('ACCOUNTS_PAYABLE');
  const advance = n('CONTRACT_LIAB') + n('ADVANCE_RECEIVABLES');
  const salaryTax = n('STAFF_SALARY_PAYABLE') + n('TAX_PAYABLE');
  const longLoan = n('LONG_LOAN') + n('BOND_PAYABLE');
  const otherCurLiab = isFinancial
    ? Math.max(0, n('TOTAL_LIABILITIES') - shortLoan - payable - advance - salaryTax - longLoan)
    : Math.max(0, n('TOTAL_CURRENT_LIAB') - shortLoan - payable - advance - salaryTax);
  const otherNonCurLiab = isFinancial ? 0 : Math.max(0, n('TOTAL_NONCURRENT_LIAB') - longLoan);

  const assets = [
    { name: '现金', value: round(cash / 1e8) },
    { name: '应收款', value: round(rece / 1e8) },
    { name: '预付款', value: round(prepay / 1e8) },
    { name: '存货', value: round(inventory / 1e8) },
    { name: '其它流动', value: round(otherCurAsset / 1e8) },
    { name: '长期投资', value: round(longInvest / 1e8) },
    { name: '固定资产', value: round(fixed / 1e8) },
    { name: '无形&商誉', value: round(intangible / 1e8) },
    { name: '其它固定', value: round(otherFixed / 1e8) }
  ];
  const liabs = [
    { name: '短期借款', value: round(shortLoan / 1e8) },
    { name: '应付款', value: round(payable / 1e8) },
    { name: '预收款', value: round(advance / 1e8) },
    { name: '薪酬&税', value: round(salaryTax / 1e8) },
    { name: '其它流动', value: round(otherCurLiab / 1e8) },
    { name: '长期借款', value: round(longLoan / 1e8) },
    { name: '其它非流动', value: round(otherNonCurLiab / 1e8) }
  ];
  return {
    assets, liabs,
    summary: {
      totalAssets: round(totalAssets / 1e8),
      totalLiabilities: round(n('TOTAL_LIABILITIES') / 1e8),
      totalEquity: round(n('TOTAL_EQUITY') / 1e8),
      debtRatio: n('DEBT_ASSET_RATIO') || round(n('TOTAL_LIABILITIES') / (totalAssets || 1) * 100),
      currentRatio: n('CURRENT_RATIO') || round(totalCurAssets / (n('TOTAL_CURRENT_LIAB') || 1)),
      assetYoY: n('TOTAL_ASSETS_YOY'),
      liabYoY: n('TOTAL_LIAB_RATIO'),
      assetsSum: round(assets.reduce((s, x) => s + x.value, 0)),
      liabsSum: round(liabs.reduce((s, x) => s + x.value, 0))
    }
  };
}

// ---------- 利润表 & TTM 营收 ----------
async function fetchIncome(code) {
  const url = `https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_DMSK_FN_INCOME&columns=SECURITY_CODE,REPORT_DATE,NOTICE_DATE,TOTAL_OPERATE_INCOME,PARENT_NETPROFIT&filter=(SECURITY_CODE%3D%22${code}%22)&pageSize=100&sortColumns=REPORT_DATE&sortTypes=-1`;
  const j = await getJSON(url);
  return (j?.result?.data || []).slice().sort((a, b) => a.REPORT_DATE.localeCompare(b.REPORT_DATE));
}
function buildTtm(rows) {
  const byDate = new Map();
  for (const r of rows) {
    const dt = r.REPORT_DATE.slice(0, 10);
    const inc = num(r.TOTAL_OPERATE_INCOME);
    if (inc > 0) byDate.set(dt, { date: dt, cum: inc, profit: num(r.PARENT_NETPROFIT) });
  }
  const sorted = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  const quarterly = [];
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    const month = Number(cur.date.slice(5, 7));
    let single = cur.cum;
    if (i > 0) {
      const prev = sorted[i - 1];
      const prevYear = Number(prev.date.slice(0, 4));
      const curYear = Number(cur.date.slice(0, 4));
      if (curYear === prevYear) single = cur.cum - prev.cum;
      else if (curYear === prevYear + 1 && month === 3) single = cur.cum;
      else continue; // 缺季度基数，跳过
    }
    if (single < 0 || (i === 0 && month !== 3)) continue;
    quarterly.push({ date: cur.date, single, profitCum: cur.profit });
  }
  const out = [];
  for (let i = 3; i < quarterly.length; i++) {
    let ttm = 0, profitTtm = 0;
    for (let k = i - 3; k <= i; k++) {
      ttm += quarterly[k].single;
      const q = quarterly[k];
      const prev = k > 0 ? quarterly[k - 1] : null;
      const isQ1 = Number(q.date.slice(5, 7)) === 3;
      profitTtm += isQ1 || !prev ? q.profitCum : Math.max(0, q.profitCum - prev.profitCum);
    }
    out.push({ date: quarterly[i].date, ttm: round(ttm / 1e8), profitTtm: round(profitTtm / 1e8) });
  }
  return out;
}

// ---------- 主要指标 ----------
async function fetchProfile(code) {
  const url = `https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_LICO_FN_CPD&columns=SECURITY_CODE,SECURITY_NAME_ABBR,PUBLISHNAME,TRADE_MARKET,REPORTDATE,BASIC_EPS,WEIGHTAVG_ROE,YSTZ,SJLTZ,XSMLL&filter=(SECURITY_CODE%3D%22${code}%22)&pageSize=1&sortColumns=REPORTDATE&sortTypes=-1`;
  const j = await getJSON(url);
  return (j?.result?.data || [])[0] || {};
}

async function loadCompany(codeRaw, period) {
  const id = normalizeCode(codeRaw);
  const key = 'company:' + id.code + ':' + (period || 'latest');
  return memo(key, 5 * 60 * 1000, async () => {
    const [quoteRes, weeklyRes, balanceRes, incomeRes, profileRes] = await Promise.allSettled([
      fetchQuote(id.tencent),
      fetchWeekly(id.tencent),
      fetchBalance(id.em, period),
      fetchIncome(id.code),
      fetchProfile(id.code)
    ]);
    if (quoteRes.status === 'rejected' && balanceRes.status === 'rejected' && incomeRes.status === 'rejected') {
      throw new Error('数据源暂不可用，请稍后重试');
    }
    const quote = quoteRes.status === 'fulfilled' ? quoteRes.value : null;
    const weekly = weeklyRes.status === 'fulfilled' ? weeklyRes.value : [];
    const balance = balanceRes.status === 'fulfilled' ? balanceRes.value : null;
    const incomeRows = incomeRes.status === 'fulfilled' ? incomeRes.value : [];
    const profile = profileRes.status === 'fulfilled' ? profileRes.value : {};
    const shares = quote?.shares || num(balance?.raw?.SHARE_CAPITAL);
    const mcapSeries = weekly.map(w => ({
      date: w.date,
      mcap: shares > 0 ? round(w.close * shares / 1e8) : null,
      price: w.close,
      volume: w.volume
    })).filter(x => x.mcap !== null);
    const ttm = buildTtm(incomeRows);
    return {
      code: id.code,
      name: quote?.name || profile.SECURITY_NAME_ABBR || id.code,
      industry: profile.PUBLISHNAME || '',
      market: profile.TRADE_MARKET || '',
      quote,
      profile: {
        industry: profile.PUBLISHNAME || '',
        reportDate: (profile.REPORTDATE || '').slice(0, 10),
        roe: num(profile.WEIGHTAVG_ROE),
        revenueYoY: num(profile.YSTZ),
        profitYoY: num(profile.SJLTZ),
        grossMargin: num(profile.XSMLL),
        eps: num(profile.BASIC_EPS)
      },
      balance: balance ? {
        reportDate: balance.reportDate,
        reportName: balance.reportName,
        noticeDate: balance.noticeDate,
        history: balance.history,
        ...mapBalance(balance.raw)
      } : null,
      ttm,
      weeklyMcap: mcapSeries,
      shares,
      sources: [
        { name: '东方财富 F10 财务报表', detail: '资产负债表', asOf: balance?.reportDate || '—' },
        { name: '东方财富数据中心', detail: '利润表 TTM / 主要指标', asOf: (profile.REPORTDATE || '').slice(0, 10) || '—' },
        { name: '腾讯证券行情', detail: '实时行情 / 不复权周K线', asOf: quote?.asOf || (mcapSeries.at(-1)?.date || '—') }
      ],
      generatedAt: new Date().toISOString().slice(0, 16).replace('T', ' ')
    };
  });
}

// ---------- 全市场公司目录（按行业板块） ----------
async function fetchUniverse() {
  const col = 'SECURITY_CODE,SECURITY_NAME_ABBR,PUBLISHNAME,TRADE_MARKET,REPORTDATE';
  const root = 'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_LICO_FN_CPD&columns=' + col;
  const first = await getJSON(root + '&pageSize=1&sortColumns=REPORTDATE&sortTypes=-1');
  const latest = (first?.result?.data?.[0]?.REPORTDATE || '').slice(0, 10);
  if (!latest) throw new Error('未获取到公司目录');
  const filter = `(REPORTDATE%3D%27${latest}%27)(SECURITY_TYPE%3D%22A%E8%82%A1%22)`;
  const p1 = await getJSON(root + '&filter=' + filter + '&pageSize=500&pageNumber=1');
  const pages = Math.min(p1?.result?.pages || 1, 40);
  const rest = await Promise.all(Array.from({ length: pages - 1 }, (_, i) =>
    getJSON(root + '&filter=' + filter + '&pageSize=500&pageNumber=' + (i + 2)).catch(() => ({ result: { data: [] } }))
  ));
  const rows = [p1].concat(rest).flatMap(j => j?.result?.data || []);

  // 全市场最新总市值（亿元），用于板块内按市值降序
  const vCol = 'SECURITY_CODE,TOTAL_MARKET_CAP,TRADE_DATE';
  const vRoot = 'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_VALUEANALYSIS_DET&columns=' + vCol;
  let mcapMap = new Map(), tradeDate = '';
  try {
    const vd = await getJSON(vRoot + '&pageSize=1&sortColumns=TRADE_DATE&sortTypes=-1');
    tradeDate = (vd?.result?.data?.[0]?.TRADE_DATE || '').slice(0, 10);
    if (tradeDate) {
      const vf = `(TRADE_DATE%3D%27${tradeDate}%27)`;
      const vp1 = await getJSON(vRoot + '&filter=' + vf + '&pageSize=500&pageNumber=1&sortColumns=TOTAL_MARKET_CAP&sortTypes=-1');
      const vPages = Math.min(vp1?.result?.pages || 1, 30);
      const vRest = await Promise.all(Array.from({ length: vPages - 1 }, (_, i) =>
        getJSON(vRoot + '&filter=' + vf + '&pageSize=500&pageNumber=' + (i + 2) + '&sortColumns=TOTAL_MARKET_CAP&sortTypes=-1').catch(() => ({ result: { data: [] } }))
      ));
      for (const x of [vp1].concat(vRest).flatMap(j => j?.result?.data || [])) {
        mcapMap.set(x.SECURITY_CODE, num(x.TOTAL_MARKET_CAP) / 1e8);
      }
    }
  } catch (_) { /* 市值缺失时按原顺序展示 */ }

  const byCap = (a, b) => (b.mcap === null ? -1 : b.mcap) - (a.mcap === null ? -1 : a.mcap);
  const groups = new Map();
  for (const r of rows) {
    const ind = r.PUBLISHNAME || '其他';
    if (!groups.has(ind)) groups.set(ind, []);
    const cap = mcapMap.has(r.SECURITY_CODE) ? round(mcapMap.get(r.SECURITY_CODE), 1) : null;
    groups.get(ind).push({ code: r.SECURITY_CODE, name: r.SECURITY_NAME_ABBR, market: r.TRADE_MARKET || '', mcap: cap });
  }
  const industries = [...groups.entries()]
    .map(([name, companies]) => ({ name, count: companies.length, companies: companies.sort(byCap) }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh'));
  const allCompanies = rows.map(r => ({
    code: r.SECURITY_CODE, name: r.SECURITY_NAME_ABBR, market: r.TRADE_MARKET || '',
    mcap: mcapMap.has(r.SECURITY_CODE) ? round(mcapMap.get(r.SECURITY_CODE), 1) : null
  })).sort(byCap);
  return {
    asOf: latest,
    tradeDate,
    total: rows.length,
    industries,
    allCompanies,
    generatedAt: new Date().toISOString().slice(0, 16).replace('T', ' ')
  };
}
function loadUniverse() {
  return memo('universe', 24 * 60 * 60 * 1000, fetchUniverse);
}

// ---------- PE / PB / ROE 历史序列 ----------
function weekKey(dateStr) {
  const dt = new Date(dateStr + 'T00:00:00Z');
  dt.setUTCDate(dt.getUTCDate() - ((dt.getUTCDay() + 6) % 7));
  return dt.toISOString().slice(0, 10);
}
async function fetchValuation(code) {
  const col = 'TRADE_DATE,PE_TTM,PB_MRQ';
  const base = `https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_VALUEANALYSIS_DET&columns=${col}&filter=(SECURITY_CODE%3D%22${code}%22)&sortColumns=TRADE_DATE&sortTypes=-1&pageSize=500&pageNumber=`;
  const p1 = await getJSON(base + 1);
  const pages = Math.min(p1?.result?.pages || 1, 5);
  const rest = await Promise.all(Array.from({ length: pages - 1 }, (_, i) =>
    getJSON(base + (i + 2)).catch(() => ({ result: { data: [] } }))
  ));
  const rows = [p1].concat(rest).flatMap(j => j?.result?.data || [])
    .sort((a, b) => (a.TRADE_DATE || '').localeCompare(b.TRADE_DATE || ''));
  const pe = [], pb = [], lastByWeek = new Map();
  for (const r of rows) {
    const d = (r.TRADE_DATE || '').slice(0, 10);
    if (!d) continue;
    lastByWeek.set(weekKey(d), { date: d, pe: num(r.PE_TTM), pb: num(r.PB_MRQ) });
  }
  for (const wk of [...lastByWeek.keys()].sort()) {
    const x = lastByWeek.get(wk);
    if (x.pe > 0) pe.push({ date: x.date, v: round(x.pe) });
    if (x.pb > 0) pb.push({ date: x.date, v: round(x.pb) });
  }
  const roeRaw = await getJSON(`https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_LICO_FN_CPD&columns=SECURITY_CODE,REPORTDATE,WEIGHTAVG_ROE,DATATYPE&filter=(SECURITY_CODE%3D%22${code}%22)&pageSize=100&sortColumns=REPORTDATE&sortTypes=-1`).catch(() => ({ result: { data: [] } }));
  const roeMap = new Map();
  for (const r of (roeRaw?.result?.data || [])) {
    const d = (r.REPORTDATE || '').slice(0, 10);
    if (d && r.WEIGHTAVG_ROE !== null && r.WEIGHTAVG_ROE !== undefined) {
      roeMap.set(d, { date: d, name: r.DATATYPE || '', v: round(num(r.WEIGHTAVG_ROE)) });
    }
  }
  const roe = [...roeMap.values()].sort((a, b) => a.date.localeCompare(b.date));
  return {
    code,
    asOf: rows.length ? rows[rows.length - 1].TRADE_DATE.slice(0, 10) : '',
    pe, pb, roe,
    generatedAt: new Date().toISOString().slice(0, 16).replace('T', ' ')
  };
}
function loadValuation(code) {
  return memo('valuation:' + code, 30 * 60 * 1000, () => fetchValuation(code));
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8' };

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const send = (status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify(obj));
  };
  try {
    if (u.pathname === '/api/search') {
      const q = (u.searchParams.get('q') || '').trim();
      if (!q) return send(400, { error: '请输入公司名称或代码' });
      return send(200, { data: await searchCompanies(q) });
    }
    if (u.pathname === '/api/company') {
      const code = (u.searchParams.get('code') || '').trim();
      if (!code) return send(400, { error: '缺少 code 参数' });
      const period = (u.searchParams.get('period') || '').trim();
      return send(200, { data: await loadCompany(code, period) });
    }
    if (u.pathname === '/api/universe') return send(200, { data: await loadUniverse() });
    if (u.pathname === '/api/valuation') {
      const code = (u.searchParams.get('code') || '').trim();
      if (!code) return send(400, { error: '缺少 code 参数' });
      return send(200, { data: await loadValuation(normalizeCode(code).code) });
    }
    if (u.pathname === '/api/health') return send(200, { ok: true, time: new Date().toISOString() });

    let rel = decodeURIComponent(u.pathname === '/' ? '/index.html' : u.pathname);
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('Forbidden'); }
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    send(500, { error: e.message || '服务器错误' });
  }
});

module.exports = { loadCompany, loadUniverse, loadValuation, searchCompanies, normalizeCode };

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => console.log(`stock-monitor listening on http://127.0.0.1:${PORT}`));
}
