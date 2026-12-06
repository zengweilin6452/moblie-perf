// 交互验收：事件折叠展开、KPI 锚点跳转、scroll-spy、resize 重绘
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const port = 9377;
const profile = fs.mkdtempSync('chrome-interact-');
const chrome = spawn(CHROME, ['--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let idc = 0; const pending = new Map(); let ws;
function send(method, params = {}) { return new Promise((res) => { const id = ++idc; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); }); }
async function evaljs(expression) { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); return r.result && r.result.value; }
(async () => {
  for (let i = 0; i < 100; i++) { try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); if (r.ok) break; } catch {} await sleep(200); }
  const t = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d.result); pending.delete(d.id); } };
  await send('Page.enable'); await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: 'file:///D:/workspace/claudecode-test/moblie-xn/runs/trainapp-fullflow-v1-run2-172530/report.html' });
  await sleep(3500);
  const out = {};
  // 1. 事件折叠展开
  out.events = await evaljs(`(() => {
    const d = document.querySelector('details.event-list');
    if (!d) return 'missing';
    d.querySelector('summary').click();
    const rows = d.querySelectorAll('tr').length;
    return JSON.stringify({ open: d.open, rows, firstRowText: d.querySelector('tr td:last-child').textContent.slice(0, 40) });
  })()`);
  // 2. 产物折叠展开
  out.artifacts = await evaljs(`(() => {
    const d = document.querySelector('details.artifact-list');
    if (!d) return 'missing';
    d.querySelector('summary').click();
    return JSON.stringify({ open: d.open, links: d.querySelectorAll('a').length });
  })()`);
  // 3. KPI 锚点跳转（点 PSS 内存卡 → #chart-mem_pss_mb）
  out.kpiJump = await evaljs(`(() => {
    const kpis = [...document.querySelectorAll('a.kpi')];
    const target = kpis.find((a) => a.getAttribute('href') === '#chart-mem_pss_mb');
    if (!target) return 'missing';
    target.click();
    return JSON.stringify({ hash: location.hash });
  })()`);
  await sleep(1200);
  out.afterJump = await evaljs(`JSON.stringify({ scrollY: Math.round(scrollY), activeNav: (document.querySelector('.toc-inner a.active') || {}).textContent || null })`);
  // 4. resize 后图表 canvas 宽度跟随
  out.resize = await evaljs(`(() => {
    const el = document.getElementById('chart-mem_pss_mb');
    const before = el.querySelector('canvas').width;
    window.__perfCharts.forEach((c) => c.resize());
    return JSON.stringify({ canvasBefore: before, charts: window.__perfCharts.length });
  })()`);
  console.log(JSON.stringify(out, null, 1));
  ws.close(); chrome.kill(); process.exit(0);
})().catch((e) => { console.error(e); chrome.kill(); process.exit(1); });
