/* 浏览器端到端检查: 实机操控视图 (node tests/cdp-live.js)
 * 覆盖: 视图切换 / 瓦片加载 / 虚拟飞控回环连接 / 拒绝未解锁起飞 / 解锁+起飞 /
 *       引导飞行 / 参数读写 / 返航降落 / 上传任务 / AUTO 自动执行全程 / 断开 / 切回仿真
 * 环境变量 LIVE_TEST=smoke 时只跑到起飞与引导，不跑完整任务。
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 9334;
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const ROOT = path.resolve(__dirname, '..');
const SHOTS = path.join(__dirname, 'shots');
const URL_ = 'file:///' + path.join(ROOT, 'index.html').replace(/\\/g, '/');
const MODE = process.env.LIVE_TEST || 'full';

if (!fs.existsSync(SHOTS)) fs.mkdirSync(SHOTS, { recursive: true });
const profile = path.join(__dirname, '.edge-profile-live');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJSON = (url) => new Promise((resolve, reject) => {
  http.get(url, (res) => {
    let d = '';
    res.on('data', (c) => d += c);
    res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
  }).on('error', reject);
});

let failures = 0;
function check(cond, msg, extra) {
  if (cond) console.log('  ok    ' + msg);
  else { failures++; console.log('  FAIL  ' + msg + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}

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
    await send('Input.dispatchMouseEvent', { type, x, y, button: button || 'none', buttons: buttons == null ? 0 : buttons, clickCount: 1 });
  };
  const clickAt = async (x, y) => {
    await mouse('mouseMoved', x, y);
    await mouse('mousePressed', x, y, 'left', 1);
    await mouse('mouseReleased', x, y, 'left', 0);
  };
  const waitFor = async (expr, timeoutMs, label) => {
    const t0 = Date.now();
    while (Date.now() - t0 < (timeoutMs || 20000)) {
      let v = false;
      try { v = await evalJS(expr); } catch (e) { v = false; }
      if (v) return v;
      await sleep(200);
    }
    console.log('  (超时 ' + (label || expr) + ')');
    return false;
  };
  const click = (id) => evalJS('document.getElementById("' + id + '").click(); true');
  const snapshot = () => evalJS('(function(){var s=SkyLive.state,t=s.fcu?s.fcu.state:null;return {hud:document.getElementById("lvHudTitle").textContent,sub:document.getElementById("lvHudSub").textContent,mode:t?t.mode:"-",armed:t?t.armed:false,relAlt:t?+t.relAlt.toFixed(1):null,gs:t?+t.gs.toFixed(1):null,hb:t?t.hbCount:0,link:t?t.link:"closed"};})()');
  const logTail = (n) => evalJS('Array.from(document.querySelectorAll("#lvLogList .log-row .log-m")).slice(-' + (n || 6) + ').map(function(e){return e.textContent;}).join(" | ")');
  const logHas = (substr) => evalJS('Array.from(document.querySelectorAll("#lvLogList .log-m")).some(function(e){return e.textContent.indexOf(' + JSON.stringify(substr) + ')>=0;})');

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: URL_ });
  await sleep(2200);

  console.log('== 1. 加载与进入实机视图');
  check(await evalJS('!!(window.SkyLive && SkyLive.state.ready)'), 'SkyLive 初始化完成');
  check(await evalJS('!!SkyLive.state.mission && SkyLive.state.mission.items.length >= 4'), '默认起降点 + 示例围栏已生成预览航线', await evalJS('SkyLive.state.mission ? SkyLive.state.mission.items.length : null'));
  await click('btnLive');
  await sleep(700);
  check(await evalJS('document.body.classList.contains("live")'), 'body.live 已激活');
  check(await evalJS('getComputedStyle(document.getElementById("liveApp")).display === "grid" && getComputedStyle(document.getElementById("app")).display === "none"'), '实机视图显示 / 仿真视图隐藏');
  check(await evalJS('(function(){var c=document.getElementById("lvMap");return c.width>600 && c.height>300;})()'), '地图 canvas 已按容器尺寸初始化', await evalJS('(function(){var c=document.getElementById("lvMap");return {w:c.width,h:c.height};})()'));
  await waitFor('(function(){var c=SkyLive.state.map.countErrors();return c.ok>=4;})()', 9000, '等待瓦片加载');
  const tileInfo = await evalJS('SkyLive.state.map.countErrors()');
  console.log('  瓦片: ' + JSON.stringify(tileInfo));
  check(tileInfo.ok >= 4, 'Esri 瓦片已加载（在线底图可用）', tileInfo);
  check(await evalJS('document.getElementById("lvStDist").textContent.indexOf("m")>=0 && document.getElementById("lvPlanBadge").textContent === "已规划"'), '规划统计已显示（往返航程 / 已规划）', await evalJS('({dist:document.getElementById("lvStDist").textContent, wps:document.getElementById("lvStWps").textContent, time:document.getElementById("lvStTime").textContent})'));
  console.log('  预览: ' + JSON.stringify(await evalJS('({dist:document.getElementById("lvStDist").textContent, wps:document.getElementById("lvStWps").textContent, time:document.getElementById("lvStTime").textContent, ms:document.getElementById("lvStMs").textContent})')));
  check(await evalJS('document.querySelectorAll("#lvMissionList .wp").length >= 4'), '任务序列列表已渲染');
  check(await evalJS('document.querySelectorAll("#lvFenceList .lv-fence").length === 1'), '示例围栏列表已渲染');
  await shot('live-01-init.png');

  console.log('== 2. 地图工具: 搜索定位 / 图层 / 定位飞机');
  await evalJS('document.getElementById("lvSearch").value="39.9640, 116.3650"; document.getElementById("lvBtnSearch").click(); true');
  await sleep(400);
  check(await evalJS('Math.abs(SkyLive.state.map.center.lat-39.964)<1e-6 && Math.abs(SkyLive.state.map.center.lon-116.365)<1e-6'), '坐标搜索定位生效', await evalJS('SkyLive.state.map.center'));
  check(await evalJS('document.getElementById("lvCenterDD").textContent.indexOf("39.96400")>=0'), '左栏地图中心坐标已更新', await evalJS('document.getElementById("lvCenterDD").textContent'));
  await evalJS('document.querySelector("#lvLayerSeg button[data-layer=street]").click(); true');
  await waitFor('(function(){var m=SkyLive.state.map;return m.layerId==="street" && m.countErrors().ok>=4;})()', 9000, '等待街道瓦片');
  const streetTiles = await evalJS('SkyLive.state.map.countErrors()');
  check(await evalJS('SkyLive.state.map.layerId === "street"') && streetTiles.ok >= 4, '底图切换为街道（暗色路网瓦片已加载）', streetTiles);
  await sleep(600);
  await shot('live-02-street.png');
  await evalJS('document.querySelector("#lvLayerSeg button[data-layer=sat]").click(); document.getElementById("lvBtnFit").click(); true');
  await sleep(900);

  console.log('== 3. 连接虚拟飞控（回环）');
  await click('lvBtnConnect');
  await sleep(450);
  check(await evalJS('document.getElementById("connModal").classList.contains("open")'), '连接弹窗已打开');
  check(await evalJS('document.getElementById("connSimPos").textContent.indexOf("°N")>=0'), '弹窗显示虚拟飞控起飞点', await evalJS('document.getElementById("connSimPos").textContent'));
  await shot('live-03-conn-modal.png');
  await click('connGo');
  const hbOk = await waitFor('SkyLive.state.fcu && SkyLive.state.fcu.state.link === "open" && SkyLive.state.fcu.state.hbCount > 0', 8000, '等待首帧心跳');
  check(hbOk, '虚拟飞控链路已打开并收到 HEARTBEAT');
  check(await evalJS('!document.getElementById("connModal").classList.contains("open")'), '连接成功后弹窗关闭');
  await sleep(900);
  console.log('  状态: ' + JSON.stringify(await snapshot()));
  check(await evalJS('document.getElementById("lvStateTxt").textContent === "地面待命" && document.getElementById("lvModeTxt").textContent === "STABILIZE"'), 'HUD 显示 地面待命 / STABILIZE', await snapshot());
  check(await evalJS('document.getElementById("lvConnTxt").textContent.indexOf("虚拟飞控")>=0'), '连接行显示链路类型', await evalJS('document.getElementById("lvConnTxt").textContent'));
  check(await evalJS('document.getElementById("lvParamWPNAV_SPEED").value === "900" && document.getElementById("lvParamRTL_ALT").value === "6000"'), '飞控参数已请求并回填 WPNAV_SPEED / RTL_ALT', await evalJS('({w:document.getElementById("lvParamWPNAV_SPEED").value, r:document.getElementById("lvParamRTL_ALT").value, l:document.getElementById("lvParamLAND_SPEED").value})'));
  check(await evalJS('document.getElementById("lvBtnConnectTxt").textContent === "断开连接"'), '连接按钮切换为「断开连接」');
  await shot('live-04-connected.png');

  console.log('== 4. 未解锁起飞应被飞控拒绝');
  await evalJS('document.getElementById("lvTakeoffAlt").value="25"; true');
  await click('lvBtnTakeoff');
  const rej = await waitFor('Array.from(document.querySelectorAll("#lvLogList .lg, #lvLogList .log-row.danger .log-m")).some(function(e){return e.textContent.indexOf("被飞控拒绝")>=0;})', 9000, '等待拒绝');
  check(rej, '未解锁时 TAKEOFF 被飞控拒绝并写入错误日志（已自动先切 GUIDED）', await logTail(4));
  check(await evalJS('SkyLive.state.fcu.state.mode === "GUIDED" && SkyLive.state.fcu.state.armed === false'), '模式已切到 GUIDED，仍为锁定状态', await snapshot());

  console.log('== 5. 解锁 + 起飞 25 m');
  await click('lvBtnArm');
  const armed = await waitFor('SkyLive.state.fcu.state.armed === true', 6000, '等待解锁');
  check(armed, '解锁成功（ARMED）', await snapshot());
  await sleep(400);
  await click('lvBtnTakeoff');
  const climbed = await waitFor('SkyLive.state.fcu.state.relAlt >= 24 && SkyLive.state.fcu.state.gs < 0.6', 30000, '等待起飞到 25 m');
  const s1 = await snapshot();
  check(climbed, '起飞爬升到 25 m 并悬停', s1);
  check(await evalJS('document.getElementById("lvTAlt").textContent.length>0 && parseFloat(document.getElementById("lvTAlt").textContent) >= 24'), '遥测高度显示同步', await evalJS('document.getElementById("lvTAlt").textContent'));
  check(await evalJS('document.getElementById("lvHudTitle").textContent === "引导悬停" || document.getElementById("lvHudTitle").textContent === "引导飞行"'), 'HUD 状态切换为引导阶段', await evalJS('document.getElementById("lvHudTitle").textContent'));
  await shot('live-05-takeoff.png');

  console.log('== 6. 引导飞行 (DO_REPOSITION)');
  await click('lvBtnGuide');
  await sleep(250);
  const target = await evalJS('(function(){var r=document.getElementById("lvMap").getBoundingClientRect();var s=SkyLive.state;var ll=Geo.offset(s.home, 150, 70);var p=s.map.latLonToScreen(ll.lat, ll.lon);return {x:r.left+p.x, y:r.top+p.y, px:p.x, py:p.y, w:r.width, h:r.height};})()');
  check(target.px > 40 && target.py > 40 && target.px < target.w - 40 && target.py < target.h - 40, '引导目标点位于地图可视区域内', target);
  await clickAt(target.x, target.y);
  const guided = await waitFor('!!SkyLive.state.guide', 6000, '等待引导指令生效');
  check(guided, '点击地图后下发引导目标（GUIDED + DO_REPOSITION）', await logTail(3));
  const moving = await waitFor('SkyLive.state.fcu.state.gs > 1.2', 6000, '等待开始移动');
  check(moving, '无人机开始向目标点移动', await snapshot());
  const altOk = await waitFor('Math.abs(SkyLive.state.fcu.state.relAlt - 40) <= 1.2', 12000, '等待爬升到巡航高度 40 m');
  check(altOk, '引导飞行爬升并保持在巡航高度 40 m', await snapshot());
  await sleep(1500);
  const s2 = await snapshot();
  console.log('  引导中: ' + JSON.stringify(s2) + ' | 航迹点 ' + await evalJS('SkyLive.state.trail.length'));
  check(s2.relAlt >= 38.5 && s2.relAlt <= 41.5, '引导飞行爬升并保持在巡航高度 40 m', s2.relAlt);
  check(await evalJS('SkyLive.state.trail.length >= 3'), '飞行航迹已记录', await evalJS('SkyLive.state.trail.length'));
  check(await evalJS('document.getElementById("lvHudTitle").textContent === "引导飞行"'), 'HUD 显示「引导飞行」', await evalJS('document.getElementById("lvHudTitle").textContent'));
  await shot('live-06-guide.png');
  if (MODE === 'smoke') { await finish(); return; }

  console.log('== 7. 参数读写');
  await evalJS('(function(){var m={lvParamWPNAV_SPEED:"1800", lvParamRTL_ALT:"1200", lvParamLAND_SPEED:"250"}; for (var k in m) document.getElementById(k).value = m[k];})(); true');
  await click('lvBtnWriteParams');
  const paramOk = await waitFor('SkyLive.state.fcu.params.WPNAV_SPEED === 1800 && SkyLive.state.fcu.params.RTL_ALT === 1200 && SkyLive.state.fcu.params.LAND_SPEED === 250', 6000, '等待参数写入');
  check(paramOk, '参数写入并经 PARAM_VALUE 回读确认', await evalJS('SkyLive.state.fcu.params'));
  check(await logHas('PARAM WPNAV_SPEED = 1800'), '日志记录 PARAM WPNAV_SPEED = 1800');

  console.log('== 8. 舵机投放（单独测试）');
  await click('lvBtnDrop');
  const servoOk = await waitFor('SkyLive.state.fcu.params && true', 1000);
  await sleep(700);
  check(await logHas('SERVO9 = 1900'), '舵机指令已确认：SERVO9 = 1900', await logTail(3));
  await click('lvBtnDropReset');
  await sleep(600);
  check(await logHas('SERVO9 = 1100'), '舵机复位指令已确认：SERVO9 = 1100');

  console.log('== 9. 返航 RTL 并降落');
  await click('lvBtnRtl');
  const rtlStarted = await waitFor('SkyLive.state.fcu.state.mode === "RTL"', 6000, '等待 RTL 模式');
  check(rtlStarted, '已进入 RTL 模式', await snapshot());
  const landed = await waitFor('SkyLive.state.fcu.state.mode === "RTL" && SkyLive.state.fcu.state.armed === false && SkyLive.state.fcu.state.relAlt < 0.05', 90000, '等待 RTL 降落');
  const s3 = await snapshot();
  check(landed, 'RTL 返航并自动降落上锁', s3);
  await sleep(500);
  check(await logHas('Landed') || await logHas('RTL complete'), '日志记录降落完成', await logTail(4));
  check(await evalJS('document.getElementById("lvHudTitle").textContent === "地面待命"'), 'HUD 回到「地面待命」', await evalJS('document.getElementById("lvHudTitle").textContent'));
  await shot('live-07-rtl-landed.png');

  console.log('== 10. 调整滑块并上传航线');
  await evalJS('var el=document.getElementById("lvAlt"); el.value=30; el.dispatchEvent(new Event("input",{bubbles:true})); true');
  await sleep(900);
  check(await evalJS('document.getElementById("oLvAlt").textContent === "30 m" && SkyLive.state.mission && SkyLive.state.mission.items[0].z === 30'), '巡航高度滑块联动：任务项高度 30 m', await evalJS('document.getElementById("oLvAlt").textContent'));
  await click('lvBtnUpload');
  const uploaded = await waitFor('!!(SkyLive.state.uploadedSig && SkyLive.state.mission && SkyLive.state.uploadedSig === SkyLive.state.mission.sig)', 8000, '等待任务上传');
  check(uploaded, 'MISSION_COUNT → ITEM_INT → ACK 握手完成，任务已上传');
  check(await evalJS('document.getElementById("lvMissionNote").textContent.indexOf("已上传")>=0'), '任务序列标注「已上传」', await evalJS('document.getElementById("lvMissionNote").textContent'));
  check(await logHas('MISSION_ACK type=MAV_MISSION_ACCEPTED'), '日志记录 MISSION_ACK ACCEPTED');
  console.log('  任务项: ' + await evalJS('document.querySelectorAll("#lvMissionList .wp").length'));
  await shot('live-08-uploaded.png');

  console.log('== 11. 「上传并执行」AUTO 自动任务全程');
  await click('lvBtnAuto');
  const auto = await waitFor('SkyLive.state.fcu.state.mode === "AUTO" && SkyLive.state.fcu.state.armed === true', 10000, '等待 AUTO 解锁');
  check(auto, 'AUTO 模式启动并自动解锁', await snapshot());
  await waitFor('SkyLive.state.fcu.state.relAlt > 12', 30000, '等待爬升');
  await sleep(3500);
  check(await evalJS('document.getElementById("lvHudTitle").textContent === "自动任务"'), 'HUD 显示「自动任务」', await evalJS('document.getElementById("lvHudTitle").textContent'));
  check(await evalJS('document.querySelectorAll("#lvMissionList .wp.done, #lvMissionList .wp.active").length >= 1'), '任务列表出现执行状态', await evalJS('({done:document.querySelectorAll("#lvMissionList .wp.done").length, active:document.querySelectorAll("#lvMissionList .wp.active").length})'));
  await shot('live-09-auto-cruise.png');
  const allDone = await waitFor('SkyLive.state.fcu.state.armed === false && SkyLive.state.fcu.state.relAlt < 0.05 && Object.keys(SkyLive.state.reached).length >= SkyLive.state.mission.items.length', 200000, '等待任务全程结束');
  await sleep(700);
  const reachedN = await evalJS('Object.keys(SkyLive.state.reached).length');
  const itemN = await evalJS('SkyLive.state.mission.items.length');
  check(reachedN >= itemN, '全部任务项均已到达（MISSION_ITEM_REACHED）', { reachedN, itemN });
  check(await logHas('Payload winch released'), '任务中触发投放机构释放（SERVO9 → 1900）', await logTail(5));
  check(await evalJS('SkyLive.state.fcu.state.battery < 100 && SkyLive.state.fcu.state.battery >= 0'), '遥测电池电量已随飞行消耗', await evalJS('SkyLive.state.fcu.state.battery'));
  check(await evalJS('SkyLive.state.trail.length >= 20'), '完整飞行航迹已记录', await evalJS('SkyLive.state.trail.length'));
  const s4 = await snapshot();
  console.log('  结束: ' + JSON.stringify(s4));
  check(await evalJS('document.getElementById("lvHudTitle").textContent === "地面待命"'), '任务完成后 HUD 回到「地面待命」');
  check(await evalJS('document.querySelectorAll("#lvMissionList .wp.done").length === ' + itemN), '任务列表全部标记为已到达');
  await shot('live-10-mission-done.png');

  console.log('== 12. 断开连接与返回仿真视图');
  await click('lvBtnConnect');
  const off = await waitFor('SkyLive.state.fcu === null', 5000, '等待断开');
  check(off, '飞控已断开');
  check(await evalJS('document.getElementById("lvBtnConnectTxt").textContent === "连接飞控" && document.getElementById("lvBtnArm").disabled === true && document.getElementById("lvBtnTakeoff").disabled === true'), '断开后操控按钮全部禁用', await evalJS('({txt:document.getElementById("lvBtnConnectTxt").textContent, arm:document.getElementById("lvBtnArm").disabled, to:document.getElementById("lvBtnTakeoff").disabled})'));
  check(await evalJS('document.getElementById("lvHudTitle").textContent === "未连接"'), 'HUD 回到「未连接」');
  await sleep(300);
  await click('lvBtnBack');
  await sleep(500);
  check(await evalJS('!document.body.classList.contains("live") && getComputedStyle(document.getElementById("app")).display !== "none"'), '已返回任务仿真视图');
  await shot('live-11-back-sim.png');
  // 再次进入验证视图可重复切换
  await click('btnLive');
  await sleep(700);
  check(await evalJS('document.body.classList.contains("live") && SkyLive.state.map.w > 600'), '可再次进入实机视图且地图尺寸保持正常', await evalJS('({w:SkyLive.state.map.w,h:SkyLive.state.map.h})'));
  await click('lvBtnBack');
  await sleep(300);

  await finish();

  async function finish() {
    console.log('\n控制台日志(' + consoleLogs.length + '):');
    consoleLogs.slice(0, 10).forEach((l) => console.log('  ' + l));
    if (errors.length) { console.log('\n发现错误 ' + errors.length + ' 条:'); errors.forEach((e) => console.log('  ' + e)); }
    else console.log('\n无 JS 异常 / 控制台错误 ✓');
    console.log('\n结果: ' + (failures ? ('失败 ' + failures + ' 项') : '全部通过') + '（模式 ' + MODE + '）');
    ws.close();
    proc.kill();
    await sleep(300);
    process.exit(failures || errors.length ? 1 : 0);
  }
}

main().catch((e) => { console.error('脚本失败:', e); process.exit(1); });
