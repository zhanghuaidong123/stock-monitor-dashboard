/* 静态托管全量实时适配：东财 datacenter CORS 接口 + 腾讯行情/周K + 东财搜索 JSONP
 * 覆盖全部 5589 家 A 股，无需服务端；与 server.js 的数据口径保持一致。
 */
(function () {
  var isStatic = location.hostname.endsWith('github.io') || new URLSearchParams(location.search).get('static') === '1';
  if (!isStatic) return;

  var DATA = 'data/';
  var EM = 'https://datacenter.eastmoney.com/securities/api/data/v1/get?';
  var cbSeq = 0;
  var cache = new Map();

  function num(v) {
    if (v === null || v === undefined || v === '') return 0;
    var n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  function round(v, d) {
    var p = Math.pow(10, d === undefined ? 2 : d);
    return Math.round(v * p) / p;
  }
  function memo(key, ttl, fn) {
    var hit = cache.get(key);
    if (hit && Date.now() - hit.t < ttl) return Promise.resolve(hit.v);
    return fn().then(function (v) { cache.set(key, { t: Date.now(), v: v }); return v; });
  }
  function fetchJson(url, timeout) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, timeout || 15000);
    return fetch(url, { cache: 'no-cache', signal: ctrl.signal }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).finally(function () { clearTimeout(timer); });
  }
  function jsonp(url, timeout) {
    return new Promise(function (resolve, reject) {
      var cb = '__wbJsonp_' + (++cbSeq) + '_' + Date.now();
      var s = document.createElement('script');
      var timer = setTimeout(function () { cleanup(); reject(new Error('请求超时')); }, timeout || 14000);
      function cleanup() {
        clearTimeout(timer);
        delete window[cb];
        if (s.parentNode) s.parentNode.removeChild(s);
      }
      window[cb] = function (data) { cleanup(); resolve(data); };
      s.onerror = function () { cleanup(); reject(new Error('网络请求失败')); };
      s.src = url + (url.indexOf('?') >= 0 ? '&' : '?') + 'cb=' + cb;
      document.head.appendChild(s);
    });
  }
  function normCode(raw) {
    var s = String(raw || '').trim().toUpperCase();
    var m = s.match(/(\d{6})/);
    if (!m) throw new Error('请输入6位A股代码或公司名称');
    var code = m[1];
    var prefix = 'SH';
    if (code[0] === '0' || code[0] === '3') prefix = 'SZ';
    else if (code[0] === '4' || code[0] === '8' || code[0] === '9') prefix = 'BJ';
    if (code[0] === '9') prefix = 'SH';
    return { code: code, prefix: prefix, tencent: prefix.toLowerCase() + code, em: prefix + code, secucode: code + '.' + prefix };
  }
  function emGet(reportName, columns, filter, pageSize, sortColumns, sortTypes, pageNumber) {
    var qs = 'reportName=' + encodeURIComponent(reportName) +
      '&columns=' + encodeURIComponent(columns) +
      '&filter=' + filter +
      '&pageSize=' + pageSize +
      '&pageNumber=' + (pageNumber || 1);
    if (sortColumns) qs += '&sortColumns=' + encodeURIComponent(sortColumns) + '&sortTypes=' + (sortTypes || -1);
    return fetchJson(EM + qs);
  }

  // ---------- 实时行情（腾讯 GBK） ----------
  async function fetchQuote(tencentCode) {
    var txt = await fetch('https://qt.gtimg.cn/q=' + tencentCode).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.arrayBuffer();
    }).then(function (buf) { return new TextDecoder('gbk').decode(buf); });
    var m = txt.match(/="([^"]+)"/);
    if (!m) return null;
    var a = m[1].split('~');
    var ts = a[30] || '';
    var asOf = ts.length >= 14 ? ts.slice(0, 4) + '-' + ts.slice(4, 6) + '-' + ts.slice(6, 8) + ' ' + ts.slice(8, 10) + ':' + ts.slice(10, 12) : '';
    return {
      name: a[1], code: a[2], price: num(a[3]), prevClose: num(a[4]),
      change: num(a[31]), changePct: num(a[32]),
      turnoverPct: num(a[38]), peTtm: num(a[39]),
      floatMcap: num(a[44]), totalMcap: num(a[45]), pb: num(a[46]),
      shares: num(a[72]) || num(a[73]),
      high52: num(a[67]), low52: num(a[68]),
      asOf: asOf
    };
  }

  // ---------- 周K线（腾讯，不复权） ----------
  async function fetchWeekly(tencentCode) {
    var j = await fetchJson('https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=' + tencentCode + ',week,,,600,');
    var d = (j.data || {})[tencentCode] || {};
    var rows = d.week || d.qfqweek || [];
    return rows.map(function (r) { return { date: r[0], close: num(r[2]), volume: num(r[5]) }; }).filter(function (r) { return r.close > 0; });
  }

  // ---------- 资产负债表（东财 F10 全字段，CORS 直连；通用/银行/证券/保险四套报表） ----------
  var BALANCE_REPORTS = [
    'RPT_F10_FINANCE_GBALANCE', // 通用
    'RPT_F10_FINANCE_BBALANCE', // 银行
    'RPT_F10_FINANCE_SBALANCE', // 证券
    'RPT_F10_FINANCE_IBALANCE'  // 保险
  ];
  async function fetchBalance(code, period) {
    var filter = '(SECUCODE%3D%22' + code + '%22)';
    var list = [];
    for (var i = 0; i < BALANCE_REPORTS.length; i++) {
      try {
        var j = await emGet(BALANCE_REPORTS[i], 'ALL', filter, 40, 'REPORT_DATE', -1);
        list = (j.result || {}).data || [];
        if (list.length && num(list[0].TOTAL_ASSETS) > 0) break;
      } catch (_) { /* 试下一套报表 */ }
    }
    if (!list.length) throw new Error('未获取到资产负债表');
    var pick = list.find(function (x) { return (x.REPORT_DATE || '').slice(0, 10) === period; }) || list[0];
    if (!num(pick.TOTAL_ASSETS)) throw new Error('未获取到资产负债表');
    return {
      reportDate: (pick.REPORT_DATE || '').slice(0, 10),
      reportName: pick.REPORT_DATE_NAME || '',
      noticeDate: (pick.NOTICE_DATE || '').slice(0, 10),
      raw: pick,
      history: list.map(function (x) { return { date: (x.REPORT_DATE || '').slice(0, 10), name: x.REPORT_DATE_NAME }; })
    };
  }

  function mapBalance(d) {
    var n = function (k) { return num(d[k]); };
    var cash = n('MONETARYFUNDS');
    var rece = n('NOTE_ACCOUNTS_RECE') || n('ACCOUNTS_RECE');
    var prepay = n('PREPAYMENT');
    var inventory = n('INVENTORY');
    var longInvest = n('LONG_EQUITY_INVEST') + n('OTHER_NONCURRENT_FINASSET') + n('CREDITOR_INVEST') + n('OTHER_CREDITOR_INVEST');
    var fixed = n('FIXED_ASSET') + n('CIP') + n('INVEST_REALESTATE');
    var intangible = n('INTANGIBLE_ASSET') + n('DEVELOP_EXPENSE') + n('GOODWILL');
    var totalAssets = n('TOTAL_ASSETS');
    var totalCurAssets = n('TOTAL_CURRENT_ASSETS');
    var totalNonCurAssets = n('TOTAL_NONCURRENT_ASSETS');
    var isFinancial = totalCurAssets <= 0 || n('TOTAL_CURRENT_LIAB') <= 0;
    var otherCurAsset = isFinancial
      ? Math.max(0, totalAssets - cash - rece - prepay - inventory - longInvest - fixed - intangible)
      : Math.max(0, totalCurAssets - cash - rece - prepay - inventory);
    var otherFixed = isFinancial ? 0 : Math.max(0, totalNonCurAssets - longInvest - fixed - intangible);

    var shortLoan = n('SHORT_LOAN') + n('NONCURRENT_LIAB_1YEAR');
    var payable = n('NOTE_ACCOUNTS_PAYABLE') || n('ACCOUNTS_PAYABLE');
    var advance = n('CONTRACT_LIAB') + n('ADVANCE_RECEIVABLES');
    var salaryTax = n('STAFF_SALARY_PAYABLE') + n('TAX_PAYABLE');
    var longLoan = n('LONG_LOAN') + n('BOND_PAYABLE');
    var otherCurLiab = isFinancial
      ? Math.max(0, n('TOTAL_LIABILITIES') - shortLoan - payable - advance - salaryTax - longLoan)
      : Math.max(0, n('TOTAL_CURRENT_LIAB') - shortLoan - payable - advance - salaryTax);
    var otherNonCurLiab = isFinancial ? 0 : Math.max(0, n('TOTAL_NONCURRENT_LIAB') - longLoan);

    var assets = [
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
    var liabs = [
      { name: '短期借款', value: round(shortLoan / 1e8) },
      { name: '应付款', value: round(payable / 1e8) },
      { name: '预收款', value: round(advance / 1e8) },
      { name: '薪酬&税', value: round(salaryTax / 1e8) },
      { name: '其它流动', value: round(otherCurLiab / 1e8) },
      { name: '长期借款', value: round(longLoan / 1e8) },
      { name: '其它非流动', value: round(otherNonCurLiab / 1e8) }
    ];
    return {
      assets: assets, liabs: liabs,
      summary: {
        totalAssets: round(totalAssets / 1e8),
        totalLiabilities: round(n('TOTAL_LIABILITIES') / 1e8),
        totalEquity: round(n('TOTAL_EQUITY') / 1e8),
        debtRatio: n('DEBT_ASSET_RATIO') || round(n('TOTAL_LIABILITIES') / (totalAssets || 1) * 100),
        currentRatio: n('CURRENT_RATIO') || round(totalCurAssets / (n('TOTAL_CURRENT_LIAB') || 1)),
        assetYoY: n('TOTAL_ASSETS_YOY'),
        liabYoY: n('TOTAL_LIAB_RATIO'),
        assetsSum: round(assets.reduce(function (s, x) { return s + x.value; }, 0)),
        liabsSum: round(liabs.reduce(function (s, x) { return s + x.value; }, 0))
      }
    };
  }

  // ---------- 利润表 & TTM 营收 ----------
  async function fetchIncome(secucode) {
    var j = await emGet('RPT_F10_FINANCE_GINCOME', 'SECURITY_CODE,REPORT_DATE,TOTAL_OPERATE_INCOME,PARENT_NETPROFIT',
      '(SECUCODE%3D%22' + secucode + '%22)', 100, 'REPORT_DATE', -1);
    return ((j.result || {}).data || []).slice().sort(function (a, b) { return (a.REPORT_DATE || '').localeCompare(b.REPORT_DATE || ''); });
  }
  function buildTtm(rows) {
    var byDate = new Map();
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var dt = (r.REPORT_DATE || '').slice(0, 10);
      var inc = num(r.TOTAL_OPERATE_INCOME);
      if (inc > 0) byDate.set(dt, { date: dt, cum: inc, profit: num(r.PARENT_NETPROFIT) });
    }
    var sorted = Array.from(byDate.values()).sort(function (a, b) { return a.date.localeCompare(b.date); });
    var quarterly = [];
    for (var q = 0; q < sorted.length; q++) {
      var cur = sorted[q];
      var month = Number(cur.date.slice(5, 7));
      var single = cur.cum;
      if (q > 0) {
        var prev = sorted[q - 1];
        var prevYear = Number(prev.date.slice(0, 4));
        var curYear = Number(cur.date.slice(0, 4));
        if (curYear === prevYear) single = cur.cum - prev.cum;
        else if (curYear === prevYear + 1 && month === 3) single = cur.cum;
        else continue;
      }
      if (single < 0 || (q === 0 && month !== 3)) continue;
      quarterly.push({ date: cur.date, single: single, profitCum: cur.profit });
    }
    var out = [];
    for (var k = 3; k < quarterly.length; k++) {
      var ttm = 0, profitTtm = 0;
      for (var m = k - 3; m <= k; m++) {
        ttm += quarterly[m].single;
        var item = quarterly[m];
        var p = m > 0 ? quarterly[m - 1] : null;
        var isQ1 = Number(item.date.slice(5, 7)) === 3;
        profitTtm += isQ1 || !p ? item.profitCum : Math.max(0, item.profitCum - p.profitCum);
      }
      out.push({ date: quarterly[k].date, ttm: round(ttm / 1e8), profitTtm: round(profitTtm / 1e8) });
    }
    return out;
  }

  // ---------- 主要指标 ----------
  async function fetchProfile(code) {
    var j = await emGet('RPT_LICO_FN_CPD', 'SECURITY_CODE,SECURITY_NAME_ABBR,PUBLISHNAME,TRADE_MARKET,REPORTDATE,BASIC_EPS,WEIGHTAVG_ROE,YSTZ,SJLTZ,XSMLL',
      '(SECURITY_CODE%3D%22' + code + '%22)', 1, 'REPORTDATE', -1);
    return ((j.result || {}).data || [])[0] || {};
  }

  async function loadCompany(codeRaw, period) {
    var id = normCode(codeRaw);
    return memo('company:' + id.code + ':' + (period || 'latest'), 5 * 60 * 1000, async function () {
      var res = await Promise.allSettled([
        fetchQuote(id.tencent),
        fetchWeekly(id.tencent),
        fetchBalance(id.secucode, period),
        fetchIncome(id.secucode),
        fetchProfile(id.code)
      ]);
      if (res[0].status === 'rejected' && res[2].status === 'rejected' && res[3].status === 'rejected') {
        throw new Error('数据源暂不可用，请稍后重试');
      }
      var quote = res[0].status === 'fulfilled' ? res[0].value : null;
      var weekly = res[1].status === 'fulfilled' ? res[1].value : [];
      var balance = res[2].status === 'fulfilled' ? res[2].value : null;
      var incomeRows = res[3].status === 'fulfilled' ? res[3].value : [];
      var profile = res[4].status === 'fulfilled' ? res[4].value : {};
      var shares = (quote && quote.shares) || num(balance && balance.raw && balance.raw.SHARE_CAPITAL);
      var mcapSeries = weekly.map(function (w) {
        return { date: w.date, mcap: shares > 0 ? round(w.close * shares / 1e8) : null, price: w.close, volume: w.volume };
      }).filter(function (x) { return x.mcap !== null; });
      return {
        code: id.code,
        name: (quote && quote.name) || profile.SECURITY_NAME_ABBR || id.code,
        industry: profile.PUBLISHNAME || '',
        market: profile.TRADE_MARKET || '',
        quote: quote,
        profile: {
          industry: profile.PUBLISHNAME || '',
          reportDate: (profile.REPORTDATE || '').slice(0, 10),
          roe: num(profile.WEIGHTAVG_ROE),
          revenueYoY: num(profile.YSTZ),
          profitYoY: num(profile.SJLTZ),
          grossMargin: num(profile.XSMLL),
          eps: num(profile.BASIC_EPS)
        },
        balance: balance ? Object.assign({
          reportDate: balance.reportDate, reportName: balance.reportName,
          noticeDate: balance.noticeDate, history: balance.history
        }, mapBalance(balance.raw)) : null,
        ttm: buildTtm(incomeRows),
        weeklyMcap: mcapSeries,
        shares: shares,
        sources: [
          { name: '东方财富 F10 财务报表', detail: '资产负债表（实时直连）', asOf: balance ? balance.reportDate : '—' },
          { name: '东方财富数据中心', detail: '利润表 TTM / 主要指标（实时直连）', asOf: (profile.REPORTDATE || '').slice(0, 10) || '—' },
          { name: '腾讯证券行情', detail: '实时行情 / 不复权周K线', asOf: (quote && quote.asOf) || (mcapSeries.at(-1) || {}).date || '—' }
        ],
        generatedAt: new Date().toISOString().slice(0, 16).replace('T', ' ')
      };
    });
  }

  // ---------- PE / PB / ROE 历史序列 ----------
  function weekKey(dateStr) {
    var dt = new Date(dateStr + 'T00:00:00Z');
    dt.setUTCDate(dt.getUTCDate() - ((dt.getUTCDay() + 6) % 7));
    return dt.toISOString().slice(0, 10);
  }
  async function loadValuation(codeRaw) {
    var code = normCode(codeRaw).code;
    return memo('valuation:' + code, 30 * 60 * 1000, async function () {
      var filter = '(SECURITY_CODE%3D%22' + code + '%22)';
      var p1 = await emGet('RPT_VALUEANALYSIS_DET', 'TRADE_DATE,PE_TTM,PB_MRQ', filter, 500, 'TRADE_DATE', -1, 1);
      var pages = Math.min((p1.result || {}).pages || 1, 5);
      var rest = await Promise.all(Array.from({ length: pages - 1 }, function (_, i) {
        return emGet('RPT_VALUEANALYSIS_DET', 'TRADE_DATE,PE_TTM,PB_MRQ', filter, 500, 'TRADE_DATE', -1, i + 2).catch(function () { return { result: { data: [] } }; });
      }));
      var rows = [p1].concat(rest).flatMap(function (j) { return (j.result || {}).data || []; })
        .sort(function (a, b) { return (a.TRADE_DATE || '').localeCompare(b.TRADE_DATE || ''); });
      var pe = [], pb = [], lastByWeek = new Map();
      for (var i = 0; i < rows.length; i++) {
        var d = (rows[i].TRADE_DATE || '').slice(0, 10);
        if (!d) continue;
        lastByWeek.set(weekKey(d), { date: d, pe: num(rows[i].PE_TTM), pb: num(rows[i].PB_MRQ) });
      }
      Array.from(lastByWeek.keys()).sort().forEach(function (wk) {
        var x = lastByWeek.get(wk);
        if (x.pe > 0) pe.push({ date: x.date, v: round(x.pe) });
        if (x.pb > 0) pb.push({ date: x.date, v: round(x.pb) });
      });
      var roeRaw = await emGet('RPT_LICO_FN_CPD', 'SECURITY_CODE,REPORTDATE,WEIGHTAVG_ROE,DATATYPE', filter, 100, 'REPORTDATE', -1)
        .catch(function () { return { result: { data: [] } }; });
      var roeMap = new Map();
      ((roeRaw.result || {}).data || []).forEach(function (r) {
        var d = (r.REPORTDATE || '').slice(0, 10);
        if (d && r.WEIGHTAVG_ROE !== null && r.WEIGHTAVG_ROE !== undefined) {
          roeMap.set(d, { date: d, name: r.DATATYPE || '', v: round(num(r.WEIGHTAVG_ROE)) });
        }
      });
      var roe = Array.from(roeMap.values()).sort(function (a, b) { return a.date.localeCompare(b.date); });
      return {
        code: code,
        asOf: rows.length ? (rows[rows.length - 1].TRADE_DATE || '').slice(0, 10) : '',
        pe: pe, pb: pb, roe: roe,
        generatedAt: new Date().toISOString().slice(0, 16).replace('T', ' ')
      };
    });
  }

  window.staticApi = async function (path) {
    var u = new URL(path, location.href);
    var q = u.searchParams;
    var p = u.pathname;

    if (p === '/api/search') {
      var kw = (q.get('q') || '').trim();
      if (!kw) throw new Error('请输入公司名称或代码');
      var j = await jsonp('https://searchapi.eastmoney.com/api/suggest/get?input=' + encodeURIComponent(kw) + '&type=14&token=D43BF722C8E33BDC906FB84D85E326E8&count=10');
      return ((j && j.QuotationCodeTable && j.QuotationCodeTable.Data) || [])
        .filter(function (x) { return x.Classify === 'AStock'; })
        .map(function (x) {
          return { code: x.Code, name: x.Name, pinyin: x.PinYin, market: x.SecurityTypeName || '', quoteId: x.QuoteID };
        });
    }
    if (p === '/api/universe') return memo('universe', 24 * 60 * 60 * 1000, function () { return fetchJson(DATA + 'universe.json'); });
    if (p === '/api/company') {
      var code = (q.get('code') || '').trim();
      if (!code) throw new Error('缺少 code 参数');
      return loadCompany(code, (q.get('period') || '').trim());
    }
    if (p === '/api/valuation') {
      var vcode = normCode(q.get('code')).code;
      return loadValuation(vcode);
    }
    throw new Error('静态版不支持该接口：' + p);
  };
})();
