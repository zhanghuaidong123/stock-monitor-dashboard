'use strict';
// 生成 GitHub Pages 静态快照：全市场目录 + 市值 Top N 公司的完整财报/估值数据
const fs = require('fs');
const path = require('path');
const { loadUniverse, loadCompany, loadValuation } = require('../server.js');

const ROOT = path.join(__dirname, '..');
const DOCS = path.join(ROOT, 'docs');
const OUT = path.join(DOCS, 'data');
const TOP_N = Number(process.env.TOP_N || 30);
const CONCURRENCY = 4;

fs.mkdirSync(DOCS, { recursive: true });
for (const f of ['index.html', 'laoa.html', 'echarts.min.js', 'static-adapter.js']) {
  fs.copyFileSync(path.join(ROOT, 'public', f), path.join(DOCS, f));
}

function writeJson(rel, obj) {
  const file = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj), 'utf8');
}

async function pool(items, limit, fn) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (i < items.length) {
      const idx = i++;
      try { out[idx] = await fn(items[idx], idx); }
      catch (e) { console.error('FAIL', items[idx], e.message); out[idx] = null; }
    }
  }));
  return out;
}

(async () => {
  const universe = await loadUniverse();
  writeJson('universe.json', universe);
  console.log('universe:', universe.total, 'companies /', universe.industries.length, 'industries');

  const codes = (universe.allCompanies || []).slice(0, TOP_N).map(x => x.code);
  const ok = [];
  await pool(codes, CONCURRENCY, async (code, idx) => {
    const [company, valuation] = await Promise.all([
      loadCompany(code),
      loadValuation(code).catch(() => null)
    ]);
    if (!company) return;
    writeJson('companies/' + code + '.json', company);
    if (valuation) writeJson('valuations/' + code + '.json', valuation);
    ok.push(code);
    console.log('[' + (idx + 1) + '/' + codes.length + ']', code, company.name, 'balance=' + !!company.balance, 'ttm=' + company.ttm.length, 'val=' + !!valuation);
  });
  writeJson('manifest.json', { generatedAt: new Date().toISOString(), total: universe.total, snapshotCodes: ok });
  console.log('DONE snapshot codes:', ok.length);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
