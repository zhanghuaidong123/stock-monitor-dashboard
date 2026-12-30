/* GitHub Pages 静态模式适配：快照数据 + 可跨域的公开行情接口 */
(function () {
  var isStatic = location.hostname.endsWith('github.io') || new URLSearchParams(location.search).get('static') === '1';
  if (!isStatic) return;

  var DATA = 'data/';
  var cbSeq = 0;
  var UA = 'Mozilla/5.0';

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

  function fetchJson(url) {
    return fetch(url, { cache: 'no-cache' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }

  function num(v) {
    if (v === null || v === undefined || v === '') return 0;
    var n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  function round(v, d) {
    var p = Math.pow(10, d || 2);
    return Math.round(v * p) / p;
  }
  function normCode(raw) {
    var m = String(raw || '').trim().toUpperCase().match(/(\d{6})/);
    if (!m) throw new Error('请输入6位A股代码或公司名称');
    var code = m[1];
    var prefix = 'SH';
    if (code[0] === '0' || code[0] === '3') prefix = 'SZ';
    else if (code[0] === '4' || code[0] === '8' || code[0] === '9') prefix = 'SH';
    return { code: code, tencent: prefix.toLowerCase() + code };
  }

  // 非快照标的：腾讯公开接口支持 CORS，可实时拿行情与周K线
  async function fallbackCompany(codeRaw) {
    var id = normCode(codeRaw);
    var quoteUrl = 'https://qt.gtimg.cn/q=' + id.tencent;
    var klineUrl = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=' + id.tencent + ',week,,,600,';
    var results = await Promise.allSettled([
      fetch(quoteUrl).then(function (r) { return r.arrayBuffer(); }),
      fetchJson(klineUrl)
    ]);
    if (results[0].status === 'rejected' && results[1].status === 'rejected') {
      throw new Error('数据源暂不可用，请稍后重试');
    }
    var quote = null;
    if (results[0].status === 'fulfilled') {
      var txt = new TextDecoder('gbk').decode(results[0].value);
      var m = txt.match(/="([^"]+)"/);
      if (m) {
        var a = m[1].split('~');
        var ts = a[30] || '';
        quote = {
          name: a[1], code: a[2], price: num(a[3]), prevClose: num(a[4]),
          change: num(a[31]), changePct: num(a[32]), turnoverPct: num(a[38]),
          peTtm: num(a[39]), floatMcap: num(a[44]), totalMcap: num(a[45]),
          pb: num(a[46]), shares: num(a[72]) || num(a[73]),
          high52: num(a[67]), low52: num(a[68]),
          asOf: ts.length >= 14 ? ts.slice(0, 4) + '-' + ts.slice(4, 6) + '-' + ts.slice(6, 8) + ' ' + ts.slice(8, 10) + ':' + ts.slice(10, 12) : ''
        };
      }
    }
    var weekly = [];
    if (results[1].status === 'fulfilled') {
      var d = (results[1].value.data || {})[id.tencent] || {};
      weekly = (d.week || d.qfqweek || []).map(function (r) {
        return { date: r[0], close: num(r[2]), volume: num(r[5]) };
      }).filter(function (r) { return r.close > 0; });
    }
    var shares = (quote && quote.shares) || 0;
    var weeklyMcap = weekly.map(function (w) {
      return { date: w.date, mcap: shares > 0 ? round(w.close * shares / 1e8) : null, price: w.close, volume: w.volume };
    }).filter(function (x) { return x.mcap !== null; });
    return {
      code: id.code,
      name: (quote && quote.name) || id.code,
      industry: '', market: '', quote: quote,
      profile: { industry: '', reportDate: '', roe: 0, revenueYoY: 0, profitYoY: 0, grossMargin: 0, eps: 0 },
      balance: null, ttm: [], weeklyMcap: weeklyMcap, shares: shares,
      sources: [{ name: '腾讯证券行情', detail: '实时行情 / 不复权周K线（静态版实时直连）', asOf: (quote && quote.asOf) || (weeklyMcap.at(-1) || {}).date || '—' }],
      generatedAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
      staticLimited: true
    };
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
    if (p === '/api/universe') return fetchJson(DATA + 'universe.json');
    if (p === '/api/company') {
      var code = (q.get('code') || '').trim();
      if (!code) throw new Error('缺少 code 参数');
      var id = normCode(code).code;
      try { return await fetchJson(DATA + 'companies/' + id + '.json'); }
      catch (_) { return fallbackCompany(code); }
    }
    if (p === '/api/valuation') {
      var vcode = normCode(q.get('code')).code;
      try { return await fetchJson(DATA + 'valuations/' + vcode + '.json'); }
      catch (_) { return { code: vcode, asOf: '', pe: [], pb: [], roe: [], generatedAt: '', staticLimited: true }; }
    }
    throw new Error('静态版不支持该接口：' + p);
  };
})();
