// 基于 cdp_shots.js 的启动方式，专查窄屏横向溢出
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const port = 9377;
const profile = fs.mkdtempSync('chrome-overflow-');
const chrome = spawn(CHROME, ['--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--window-size=375,812', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let idc = 0; const pending = new Map(); let ws;
function send(method, params = {}) { return new Promise((res) => { const id = ++idc; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); }); }
(async () => {
  for (let i = 0; i < 100; i++) { try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); if (r.ok) break; } catch {} await sleep(200); }
  const t = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d.result); pending.delete(d.id); } };
  await send('Page.enable'); await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: true });
  await send('Page.navigate', { url: 'file:///D:/workspace/claudecode-test/moblie-xn/runs/trainapp-fullflow-v1-run2-172530/report.html' });
  await sleep(4000);
  const { result } = await send('Runtime.evaluate', { expression: `(() => {
    const docW = document.documentElement.clientWidth;
    const bad = [];
    document.querySelectorAll('body *').forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.width > docW + 1 && bad.length < 30) {
        bad.push({ tag: el.tagName, cls: String(el.className && el.className.baseVal === undefined ? el.className : '').slice(0, 50), id: el.id, w: Math.round(r.width) });
      }
    });
    return JSON.stringify({ docW, scrollW: document.documentElement.scrollWidth, bad });
  })()`, returnByValue: true });
  console.log(result.value);
  ws.close(); chrome.kill(); process.exit(0);
})().catch((e) => { console.error(e); chrome.kill(); process.exit(1); });
