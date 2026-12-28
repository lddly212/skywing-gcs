/* 补充检查: 导出文件 / 暂停继续 / 多分辨率布局  —— node tests/cdp-extra.js */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 9334;
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const ROOT = path.resolve(__dirname, '..');
const SHOTS = path.join(__dirname, 'shots');
const DL = path.join(SHOTS, 'downloads');
const URL_ = 'file:///' + path.join(ROOT, 'index.html').replace(/\\/g, '/');
const profile = path.join(__dirname, '.edge-profile2');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJSON = (url) => new Promise((resolve, reject) => {
  http.get(url, (res) => { let d = ''; res.on('data', (c) => d += c); res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } }); }).on('error', reject);
});

async function main() {
  if (fs.existsSync(DL)) fs.rmSync(DL, { recursive: true, force: true });
  fs.mkdirSync(DL, { recursive: true });
  const proc = spawn(EDGE, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=' + PORT, '--user-data-dir=' + profile, '--window-size=1440,900', 'about:blank'], { stdio: 'ignore' });
  let targets = null;
  for (let i = 0; i < 40; i++) { await sleep(300); try { targets = await getJSON('http://127.0.0.1:' + PORT + '/json/list'); if (targets && targets.some(t => t.type === 'page')) break; } catch (e) { /* retry */ } }
  const page = targets.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0; const pending = new Map(); const errors = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result); }
    else if (msg.method === 'Runtime.exceptionThrown') { const d = msg.params.exceptionDetails; errors.push(d.exception && d.exception.description || d.text); }
  };
  const send = (method, params) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params: params || {} })); });
  const evalJS = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true }); if (r.exceptionDetails) throw new Error(JSON.stringify((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text)); return r.result.value; };
  const shot = async (name) => { const r = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(SHOTS, name), Buffer.from(r.data, 'base64')); console.log('  截图 ' + name); };

  await send('Runtime.enable'); await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DL });
  await send('Page.navigate', { url: URL_ });
  await sleep(2300);

  /* ---- 1) 导出 ---- */
  await evalJS('document.getElementById("btnExportJson").click();');
  await sleep(500);
  await evalJS('document.getElementById("btnExportWpl").click();');
  await sleep(900);
  const files = fs.readdirSync(DL);
  console.log('下载目录文件:', files);
  for (const f of files) {
    const txt = fs.readFileSync(path.join(DL, f), 'utf8');
    console.log('  --- ' + f + ' (' + txt.length + ' bytes) 前 5 行:');
    txt.split('\n').slice(0, 5).forEach((l) => console.log('     ' + l.slice(0, 120)));
  }
  if (files.some(f => f.endsWith('.json'))) {
    const j = JSON.parse(fs.readFileSync(path.join(DL, files.find(f => f.endsWith('.json'))), 'utf8'));
    console.log('  JSON 校验: waypoints=' + j.waypoints.length + ', legs.out=' + j.legs.outbound.length + ', legs.ret=' + j.legs.return.length + ', stats=' + JSON.stringify(j.stats));
  }

  /* ---- 2) 暂停 / 继续 ---- */
  await evalJS('document.getElementById("btnStart").click();');
  await sleep(1600);
  await evalJS('document.getElementById("btnPause").click();');
  await sleep(350);
  const c1 = await evalJS('document.getElementById("vClock").textContent');
  const st1 = await evalJS('({ p: document.getElementById("vPhase").textContent, m: document.getElementById("vMode").textContent, btn: document.getElementById("btnPauseTxt").textContent, disabled: document.getElementById("pAlt").disabled })');
  await sleep(1100);
  const c2 = await evalJS('document.getElementById("vClock").textContent');
  console.log('暂停:', JSON.stringify(st1), '时钟', c1, '→', c2, c2 === c1 ? '(已冻结 ✓)' : '(未冻结 ✗)');
  await shot('20-paused.png');
  await evalJS('document.getElementById("btnPause").click();');
  await sleep(900);
  const c3 = await evalJS('document.getElementById("vClock").textContent');
  console.log('继续: 时钟', c3, c3 !== c2 ? '(已恢复 ✓)' : '(未恢复 ✗)');
  await evalJS('document.getElementById("btnReset").click();');
  await sleep(300);

  /* ---- 3) 多分辨率布局 ---- */
  for (const [w, h, name] of [[1280, 800, '21-w1280.png'], [1100, 760, '22-w1100.png'], [820, 1100, '23-w820.png']]) {
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await sleep(500);
    const overflow = await evalJS('({ docW: document.documentElement.scrollWidth, winW: window.innerWidth, docH: document.documentElement.scrollHeight, winH: window.innerHeight, headH: document.querySelector(".topbar").offsetHeight, chipsW: document.querySelector(".chips").scrollWidth, chipsCW: document.querySelector(".chips").clientWidth })');
    console.log('  ' + w + '×' + h + ':', JSON.stringify(overflow));
    await shot(name);
  }

  console.log(errors.length ? '错误: ' + errors.join(' | ') : '无 JS 异常 ✓');
  ws.close(); proc.kill(); await sleep(300);
}
main().catch((e) => { console.error('脚本失败:', e); process.exit(1); });
