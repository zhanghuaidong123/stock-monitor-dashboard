'use strict';
// Vercel Serverless Function：复用 server.js 的数据聚合逻辑，对外提供 /api/* 接口
const { loadCompany, loadUniverse, loadValuation, searchCompanies, normalizeCode } = require('../server.js');

module.exports = async function handler(req, res) {
  const u = new URL(req.url || '/', 'http://' + (req.headers.host || 'localhost'));
  const send = (status, obj) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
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
    return send(404, { error: 'Not found' });
  } catch (e) {
    return send(500, { error: e.message || '服务器错误' });
  }
};
