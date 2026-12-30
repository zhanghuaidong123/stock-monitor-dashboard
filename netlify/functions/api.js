'use strict';
// Netlify Function：复用 server.js 数据聚合逻辑，对外提供 /api/*
const { loadCompany, loadUniverse, loadValuation, searchCompanies, normalizeCode } = require('../../server.js');

exports.handler = async function (event) {
  const rawUrl = event.rawUrl || event.path || '/';
  let pathname = '';
  try { pathname = new URL(rawUrl, 'https://localhost').pathname; } catch (_) { pathname = String(event.path || ''); }
  // 兼容 rewrite 后的原始路径 /api/xxx 与函数路径 /.netlify/functions/api[/xxx]
  let ep = pathname;
  if (ep.startsWith('/.netlify/functions/api')) ep = ep.slice('/.netlify/functions/api'.length);
  else if (ep.startsWith('/api')) ep = ep.slice('/api'.length);
  else ep = '';
  ep = '/' + ep.replace(/^\/+/, '');

  const q = event.queryStringParameters || {};
  const send = (statusCode, obj) => ({
    statusCode,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' },
    body: JSON.stringify(obj)
  });
  try {
    if (ep === '/search') {
      const kw = (q.q || '').trim();
      if (!kw) return send(400, { error: '请输入公司名称或代码' });
      return send(200, { data: await searchCompanies(kw) });
    }
    if (ep === '/company') {
      const code = (q.code || '').trim();
      if (!code) return send(400, { error: '缺少 code 参数' });
      return send(200, { data: await loadCompany(code, (q.period || '').trim()) });
    }
    if (ep === '/universe') return send(200, { data: await loadUniverse() });
    if (ep === '/valuation') {
      const code = (q.code || '').trim();
      if (!code) return send(400, { error: '缺少 code 参数' });
      return send(200, { data: await loadValuation(normalizeCode(code).code) });
    }
    if (ep === '/health') return send(200, { ok: true, time: new Date().toISOString() });
    return send(404, { error: 'Not found: ' + ep });
  } catch (e) {
    return send(500, { error: e.message || '服务器错误' });
  }
};
