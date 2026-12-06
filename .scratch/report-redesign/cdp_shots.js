// CDP 截图 + 几何/控制台/网络探针（headless Chrome，独立实例，用完即杀）
// 用法: node cdp_shots.js <url> <width> <height> <outPrefix>
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const [, , url, widthArg, heightArg, outPrefix] = process.argv;
const width = parseInt(widthArg || '1280', 10);
const height = parseInt(heightArg || '900', 10);
const outDir = path.dirname(outPrefix);
fs.mkdirSync(outDir, { recursive: true });
const profile = path.join(outDir, `chrome-profile-${width}-${Date.now()}`);
const port = 9377;

const chromeLog = fs.openSync(path.join(outDir, 'chrome-launch.log'), 'w');
const chrome = spawn(CHROME, [
  '--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  `--window-size=${width},${height}`, 'about:blank',
], { stdio: ['ignore', chromeLog, chromeLog] });
chrome.on('exit', (code) => console.error('chrome exited early, code=' + code));
chrome.on('error', (e) => console.error('chrome spawn error: ' + e.message));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitPort() {
  let lastErr = '';
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); if (r.ok) return; lastErr = 'http ' + r.status; } catch (e) { lastErr = e.message; }
    await sleep(200);
  }
  throw new Error('chrome devtools not up: ' + lastErr);
}

let idc = 0; const pending = new Map(); const events = []; let ws;
function send(method, params = {}) {
  return new Promise((resolve) => { const id = ++idc; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
}

async function main() {
  await waitPort();
  const t = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  const consoleMsgs = [], requests = [], failures = [];
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) { pending.get(d.id)(d.result); pending.delete(d.id); }
    else if (d.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(d.params.type)) {
      consoleMsgs.push(d.params.type + ': ' + d.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    } else if (d.method === 'Runtime.exceptionThrown') {
      consoleMsgs.push('EXCEPTION: ' + (d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text));
    } else if (d.method === 'Network.requestWillBeSent') { requests.push(d.params.request.url); }
    else if (d.method === 'Network.loadingFailed') { failures.push(d.params.errorText); }
    else if (d.method) { events.push(d.method); }
  };
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
  await send('Page.navigate', { url });
  for (let i = 0; i < 100 && !events.includes('Page.loadEventFired'); i++) await sleep(100);
  await sleep(1500);
  const probe = await send('Runtime.evaluate', {
    expression: `(() => { const charts=[...document.querySelectorAll('.chart')]; return JSON.stringify({ docHeight: document.documentElement.scrollHeight, chartCount: charts.length, rendered: charts.filter(c=>c.querySelector('canvas')).length, h2s: [...document.querySelectorAll('h2')].map(h=>h.textContent) }); })()`,
    returnByValue: true,
  });
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(outPrefix + '-viewport.png', Buffer.from(shot.data, 'base64'));
  const full = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  fs.writeFileSync(outPrefix + '-full.png', Buffer.from(full.data, 'base64'));
  console.log(JSON.stringify({
    probe: JSON.parse(probe.result.value),
    consoleMsgs,
    externalRequests: requests.filter((u) => !u.startsWith('file:') && !u.startsWith('data:')),
    failures,
  }, null, 1));
  ws.close();
}
main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => { chrome.kill(); });