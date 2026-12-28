/* 浏览器端到端检查: node tests/cdp-check.js  (需要本机 Edge, 通过 CDP 驱动) */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 9333;
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const ROOT = path.resolve(__dirname, '..');
const SHOTS = path.join(__dirname, 'shots');
const URL_ = 'file:///' + path.join(ROOT, 'index.html').replace(/\\/g, '/');

if (!fs.existsSync(SHOTS)) fs.mkdirSync(SHOTS, { recursive: true });
const profile = path.join(__dirname, '.edge-profile');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJSON = (url) => new Promise((resolve, reject) => {
  http.get(url, (res) => {
    let d = '';
    res.on('data', (c) => d += c);
    res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
  }).on('error', reject);
});

async function main() {
  const proc = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=' + PORT, '--user-data-dir=' + profile, '--window-size=1440,900', 'about:blank'
  ], { stdio: 'ignore' });

  let targets = null;
  for (let i = 0; i < 40; i++) {
    await sleep(300);
    try { targets = await getJSON('http://127.0.0.1:' + PORT + '/json/list'); if (targets && targets.some(t => t.type === 'page')) break; } catch (e) { /* retry */ }
  }
  if (!targets) { console.error('无法连接到浏览器调试端口'); proc.kill(); process.exit(1); }
  const page = targets.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let seq = 0;
  const pending = new Map();
  const errors = [];
  const consoleLogs = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id); pending.delete(msg.id);
      if (msg.error) p.reject(new Error(JSON.stringify(msg.error))); else p.resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      errors.push('EXCEPTION: ' + (d.exception && d.exception.description ? d.exception.description : d.text));
    } else if (msg.method === 'Runtime.consoleAPICalled') {
      const txt = msg.params.args.map((a) => a.value !== undefined ? a.value : (a.description || '')).join(' ');
      consoleLogs.push(msg.params.type + ': ' + txt);
      if (msg.params.type === 'error') errors.push('CONSOLE: ' + txt);
    }
  };
  const send = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq; pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params: params || {} }));
  });
  const evalJS = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('eval error: ' + JSON.stringify((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text));
    return r.result.value;
  };
  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SHOTS, name), Buffer.from(r.data, 'base64'));
    console.log('  截图 ' + name);
  };
  const mouse = async (type, x, y, button, buttons) => {
    await send('Input.dispatchMouseEvent', { type, x, y, button: button || 'left', buttons: buttons == null ? (type === 'mouseReleased' ? 0 : 1) : buttons, clickCount: 1 });
  };
  const drag = async (x0, y0, x1, y1) => {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x0, y: y0, buttons: 0 });
    await mouse('mousePressed', x0, y0);
    for (let i = 1; i <= 6; i++) await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x0 + (x1 - x0) * i / 6, y: y0 + (y1 - y0) * i / 6, button: 'left', buttons: 1 });
    await mouse('mouseReleased', x1, y1);
  };
  const phase = () => evalJS('document.getElementById("vPhase").textContent');
  const waitPhase = async (want, timeoutMs) => {
    const t0 = Date.now();
    while (Date.now() - t0 < (timeoutMs || 30000)) {
      const ph = await phase();
      if (want.indexOf(ph) >= 0) return ph;
      await sleep(140);
    }
    return null;
  };
  const waitFor = async (expr, timeoutMs) => {
    const t0 = Date.now();
    while (Date.now() - t0 < (timeoutMs || 30000)) {
      if (await evalJS(expr)) return true;
      await sleep(200);
    }
    return false;
  };
  const start8 = () => evalJS('document.getElementById("speedSeg").querySelector("[data-speed=\\"8\\"]").click(); document.getElementById("btnStart").click();');

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: URL_ });
  await sleep(2500);

  console.log('初始状态:', JSON.stringify(await evalJS('({ title: document.title, wps: document.getElementById("wpCount").textContent, dist: document.getElementById("stDist").textContent, obs: document.getElementById("obsCount").textContent, badge: document.getElementById("planBadge").textContent })')));
  await shot('01-init.png');

  /* ---------- 1) 完整任务 ---------- */
  await start8();
  await sleep(900);
  console.log('  启动后阶段:', await phase(), '| 时钟', await evalJS('document.getElementById("vClock").textContent'));
  const p1 = await waitPhase(['自主巡航'], 15000);
  await sleep(2200);
  console.log('  巡航中: 阶段', await phase(), '高度', await evalJS('document.getElementById("tAlt").textContent'), '地速', await evalJS('document.getElementById("tGs").textContent'), '距目标', await evalJS('document.getElementById("tRem").textContent'), '耗电', await evalJS('document.getElementById("vBatt").textContent'));
  await shot('02-cruise.png');
  const pDe = await waitPhase(['悬停投放', '下降投送'], 30000);
  console.log('  到达投送阶段:', pDe);
  await sleep(700);
  await shot('03-drop.png');
  const done1 = await waitPhase(['任务完成'], 70000);
  console.log('  任务结束:', done1, '| ', JSON.stringify(await evalJS('({ batt: document.getElementById("hudBatt").textContent, mah: document.getElementById("hudMah").textContent, wpDone: document.querySelectorAll("#wpList .wp.done").length, wpAll: document.querySelectorAll("#wpList .wp").length, dist: document.getElementById("stDist").textContent, logs: document.querySelectorAll("#logList .log-row").length })')));
  await shot('04-done.png');

  /* ---------- 2) 手动返航 ---------- */
  await evalJS('document.getElementById("btnReset").click();');
  await sleep(400);
  await start8();
  const p2 = await waitPhase(['自主巡航'], 15000);
  await sleep(1600);
  console.log(' RTH 前:', await phase(), '时钟', await evalJS('document.getElementById("vClock").textContent'), '距目标', await evalJS('document.getElementById("tRem").textContent'));
  await evalJS('document.getElementById("btnRth").click();');
  await sleep(700);
  console.log(' RTH 后:', JSON.stringify(await evalJS('({ phase: document.getElementById("vPhase").textContent, mode: document.getElementById("vMode").textContent, skipped: document.querySelectorAll("#wpList .wp.skipped").length, wps: document.getElementById("wpCount").textContent })')));
  await shot('05-rth.png');
  const done2 = await waitPhase(['任务完成'], 50000);
  console.log('  RTH 结束:', done2, '| done', await evalJS('document.querySelectorAll("#wpList .wp.done").length'), 'skipped', await evalJS('document.querySelectorAll("#wpList .wp.skipped").length'));
  await shot('06-rth-done.png');

  /* ---------- 3) 动态威胁演练 ---------- */
  await evalJS('var s=document.getElementById("presetSel"); s.value="dynamic"; s.dispatchEvent(new Event("change"));');
  await sleep(800);
  console.log(' 动态场景:', JSON.stringify(await evalJS('({ obs: document.getElementById("obsCount").textContent, dyn: document.getElementById("pDynamic").checked, dist: document.getElementById("stDist").textContent, badge: document.getElementById("planBadge").textContent })')));
  await shot('07-dynamic-scene.png');
  await start8();
  const gotDetour = await waitFor('Array.from(document.querySelectorAll("#logList .log-row.warn .log-m")).some(function(e){return e.textContent.indexOf("在线重规划")>=0;})', 70000);
  await sleep(700);
  console.log(' 触发在线重规划:', gotDetour, '|', JSON.stringify(await evalJS('({ phase: document.getElementById("vPhase").textContent, wps: document.getElementById("wpCount").textContent, detour: document.querySelectorAll("#wpList .wp[data-kind=\\"detour\\"]").length, warn: (function(){var a=Array.from(document.querySelectorAll("#logList .log-row.warn .log-m")).map(function(e){return e.textContent;}); return a[a.length-1];})() })')));
  await shot('08-dynamic-replan.png');
  const done3 = await waitPhase(['任务完成'], 80000);
  console.log(' 动态场景结束:', done3, '| 航点:', await evalJS('document.getElementById("wpCount").textContent'));
  await shot('09-dynamic-done.png');

  /* ---------- 4) 切回校园 + 绘制障碍 + 参数联动 ---------- */
  await evalJS('var s=document.getElementById("presetSel"); s.value="campus"; s.dispatchEvent(new Event("change"));');
  await sleep(800);
  const beforeDraw = await evalJS('({ obs: document.getElementById("obsCount").textContent, dist: document.getElementById("stDist").textContent })');
  await evalJS('document.querySelector(".tool[data-tool=\\"rect\\"]").click();');
  await sleep(200);
  const pts = JSON.parse(await evalJS('(function(){ var c=document.getElementById("map"), rc=c.getBoundingClientRect(), W=1200,H=860; var s=Math.min(rc.width/W, rc.height/H)*0.94; var tx=rc.width/2-W/2*s, ty=rc.height/2-H/2*s; function P(x,y){ return {x: rc.left+tx+x*s, y: rc.top+ty+(H-y)*s}; } return JSON.stringify({a:P(355,565), b:P(445,515)}); })()'));
  await drag(pts.a.x, pts.a.y, pts.b.x, pts.b.y);
  await sleep(700);
  console.log(' 绘制障碍后:', JSON.stringify(await evalJS('({ before: "' + JSON.stringify(beforeDraw).replace(/"/g, '\\"') + '", obs: document.getElementById("obsCount").textContent, dist: document.getElementById("stDist").textContent, badge: document.getElementById("planBadge").textContent, tool: document.querySelector(".tool.on").dataset.tool, sel: document.querySelectorAll("#obsList li.sel").length })')));
  await shot('10-add-obstacle.png');

  // 滑块联动 (巡航高度 60 → 90)
  await evalJS('var el=document.getElementById("pAlt"); el.value=90; el.dispatchEvent(new Event("input",{bubbles:true}));');
  await sleep(500);
  console.log(' 巡航高度→90:', JSON.stringify(await evalJS('({ out: document.getElementById("oAlt").textContent, energy: document.getElementById("stEnergy").textContent, time: document.getElementById("stTime").textContent, distance: document.getElementById("stDist").textContent, preset: document.getElementById("presetSel").value })')));
  await evalJS('var el=document.getElementById("pAlt"); el.value=60; el.dispatchEvent(new Event("input",{bubbles:true}));');
  await sleep(500);

  // 安全裕度图层
  await evalJS('document.getElementById("lyMargin").click();');
  await sleep(350);
  await shot('11-margin-layer.png');
  await evalJS('document.getElementById("lyMargin").click();');

  // 删除刚添加的障碍 (列表第一项删除按钮)
  await evalJS('document.querySelector("#obsList li.sel .obs-del") ? document.querySelector("#obsList li.sel .obs-del").click() : null;');
  await sleep(500);
  console.log(' 删除障碍后:', JSON.stringify(await evalJS('({ obs: document.getElementById("obsCount").textContent, dist: document.getElementById("stDist").textContent })')));

  /* ---------- 5) 设计说明弹层 ---------- */
  await evalJS('document.getElementById("btnDesign").click();');
  await sleep(500);
  await shot('12-design-arch.png');
  for (const tab of ['modules', 'proto', 'road']) {
    await evalJS('document.querySelector("#modalTabs [data-tab=\\"' + tab + '\\"]").click();');
    await sleep(300);
    await shot('13-design-' + tab + '.png');
  }
  await evalJS('document.querySelector(".modal-close").click();');

  /* ---------- 汇总 ---------- */
  console.log('\n控制台日志(' + consoleLogs.length + '):');
  consoleLogs.slice(0, 15).forEach((l) => console.log('  ' + l));
  if (errors.length) { console.log('\n发现错误 ' + errors.length + ' 条:'); errors.forEach((e) => console.log('  ' + e)); }
  else console.log('\n无 JS 异常 / 控制台错误 ✓');

  ws.close();
  proc.kill();
  await sleep(300);
}
main().catch((e) => { console.error('脚本失败:', e); process.exit(1); });
