/* 中继桥集成测试: node tests/bridge.test.js
 * 启动 server/mavlink_bridge.py（零依赖 Python），验证:
 *   A. UDP 监听模式: 飞控(UDP) ↔ 桥 ↔ 浏览器(WebSocket) 双向字节转发（含长帧 16-bit 长度）
 *   B. 经桥的端到端实机链路: 虚拟飞控(经 UDP) ←→ FcuClient(经 WebSocket) 完成
 *      连接/心跳/解锁/切换 GUIDED/起飞/返航
 *   C. TCP 上游模式的一次往返
 */
const { spawn } = require('child_process');
const dgram = require('dgram');
const net = require('net');
const path = require('path');
const crypto = require('crypto');

require('../js/geo.js');
require('../js/mavlink.js');
require('../js/vfcu.js');
require('../js/fcu.js');

const MAV = globalThis.MAV;
const VirtualFcu = globalThis.VirtualFcu;
const FcuClient = globalThis.FcuClient;
const WsTransport = globalThis.WsTransport;

const BRIDGE = path.join(__dirname, '..', 'server', 'mavlink_bridge.py');
const PYTHON = process.env.PYTHON || 'python';

let failed = 0;
function assert(cond, msg) {
  if (!cond) { failed++; console.error('  FAIL  ' + msg); }
  else console.log('  ok    ' + msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freeTcpPort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function freeUdpPort() {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket('udp4');
    s.once('error', reject);
    s.bind(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function startBridge(args) {
  const proc = spawn(PYTHON, ['-u', BRIDGE].concat(args), { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('桥启动超时: ' + out)), 6000);
    proc.stdout.on('data', (d) => {
      out += d.toString();
      if (out.indexOf('就绪') >= 0) { clearTimeout(timer); resolve(); }
    });
    proc.stderr.on('data', (d) => { out += d.toString(); });
    proc.once('exit', (code) => { if (out.indexOf('就绪') < 0) { clearTimeout(timer); reject(new Error('桥提前退出 code=' + code + ' ' + out)); } });
  });
  return { proc: proc, ready: ready, log: () => out };
}

function waitWsOpen(ws) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('WebSocket 打开超时')), 4000);
    ws.addEventListener('open', () => { clearTimeout(t); resolve(); });
    ws.addEventListener('error', (e) => { clearTimeout(t); reject(new Error('WebSocket 错误')); });
  });
}

(async function main() {
  console.log('\n[A] UDP 监听模式: 双向字节转发');
  const udpPort = await freeUdpPort();
  const wsPort = await freeTcpPort();
  const bridge = startBridge(['--listen', '127.0.0.1:' + udpPort, '--ws-port', String(wsPort)]);
  await bridge.ready;
  console.log('  ok    桥已启动 ' + bridge.log().split('\n').filter((l) => l.indexOf('就绪') >= 0)[0].trim());

  const fc = dgram.createSocket('udp4');
  const fcRx = [];
  fc.on('message', (msg) => fcRx.push(Buffer.from(msg)));
  await new Promise((r) => fc.bind(0, '127.0.0.1', r));

  const ws = new WebSocket('ws://127.0.0.1:' + wsPort);
  ws.binaryType = 'arraybuffer';
  const rx = [];
  ws.addEventListener('message', (ev) => rx.push(Buffer.from(ev.data)));
  await waitWsOpen(ws);
  assert(true, 'WebSocket 握手完成');

  // 飞控 → 浏览器: 发送 MAVLink 心跳帧, 客户端应原样收到
  const hb = Buffer.from(MAV.frame('HEARTBEAT', { custom_mode: 0, type: 2, autopilot: 3, base_mode: 81, system_status: 4, mavlink_version: 3 }, { seq: 1, sysid: 1, compid: 1 }));
  fc.send(hb, udpPort, '127.0.0.1');
  await sleep(150);
  assert(rx.length >= 1 && rx[0].equals(hb), '飞控→地面站 字节完全一致 (' + hb.length + ' B)');

  // 浏览器 → 飞控: 发送地面站心跳 + 长二进制帧 (2000 B, 触发 16-bit 扩展长度编码)
  fcRx.length = 0;
  const gcsHb = Buffer.from(MAV.frame('HEARTBEAT', { custom_mode: 0, type: 6, autopilot: 8, base_mode: 0, system_status: 4, mavlink_version: 3 }, { seq: 1, sysid: 255, compid: 190 }));
  const big = crypto.randomBytes(2000);
  ws.send(gcsHb);
  ws.send(big);
  await sleep(200);
  assert(fcRx.length >= 2 && fcRx[0].equals(gcsHb), '地面站→飞控 短帧一致 (' + gcsHb.length + ' B)');
  assert(fcRx.some((b) => b.equals(big)), '2000 字节长帧经 WebSocket 16-bit 长度与 UDP 完整转发');

  console.log('\n[B] 经桥端到端: 虚拟飞控(UDP) ↔ 桥 ↔ FcuClient(WebSocket)');
  {
    // 把 Node 侧 UDP 套接字接到虚拟飞控: 收到 GCS 字节喂给 VFCU, VFCU 输出发回桥
    const vfcu = new VirtualFcu({ lat: 39.9608, lon: 116.3597, groundAlt: 50 });
    const fcLink = dgram.createSocket('udp4');
    await new Promise((r) => fcLink.bind(0, '127.0.0.1', r));
    fcLink.on('message', (m) => vfcu.receive(new Uint8Array(m)));
    vfcu.onOutput = (bytes) => { fcLink.send(Buffer.from(bytes), udpPort, '127.0.0.1'); };
    const pump = setInterval(() => vfcu.tick(0.05), 50);

    const transport = new WsTransport('ws://127.0.0.1:' + wsPort);
    const client = new FcuClient(transport);
    const statuses = [];
    client.on('status', (s) => statuses.push(s.text));
    await client.connect();

    // 等待心跳 (最多 4 s)
    for (let i = 0; i < 80 && client.state.hbCount < 2; i++) await sleep(50);
    assert(client.state.link === 'open' && client.state.hbCount >= 2, '经桥收到飞控心跳 hbCount=' + client.state.hbCount + ', 模式 ' + client.state.mode);
    assert(Math.abs(client.state.lat - 39.9608) < 1e-5 && client.state.sats === 14, '经桥遥测位置/卫星数正常');
    assert(client.parser.stats.rxBadCrc === 0, '桥转发未破坏 MAVLink 帧 (badCrc=0, rxFrames=' + client.parser.stats.rxFrames + ')');

    const armRes = await client.arm();
    assert(armRes.ok && client.state.armed, '经桥 解锁成功');
    await client.setMode('GUIDED');
    assert(client.state.mode === 'GUIDED', '经桥 切换 GUIDED 成功');
    await client.takeoff(6);
    let alt = 0;
    for (let i = 0; i < 160; i++) { await sleep(50); alt = Math.max(alt, client.state.relAlt); if (vfcu.behavior.type === 'hover' && client.state.relAlt > 5) break; }
    assert(client.state.relAlt > 5.0 && client.state.relAlt < 6.5, '经桥 起飞到 6 m (遥测高度 ' + client.state.relAlt.toFixed(2) + ' m)');
    await client.setParam('RTL_ALT', 1500);        // 返航高度降到 15 m 以缩短测试时间 (默认 60 m)
    const rtlRes = await client.rtl();
    let landed = false;
    for (let i = 0; i < 440; i++) { await sleep(50); if (!vfcu.armed && client.state.relAlt < 0.2) { landed = true; break; } }
    assert(rtlRes.ok && landed && client.state.mode === 'RTL', '经桥 返航并降落上锁 (mode=' + client.state.mode + ')');
    await sleep(150);   // 等待紧随其后的 STATUSTEXT 帧经 UDP/WS 到达
    assert(statuses.some((s) => /Takeoff complete/.test(s)) && statuses.some((s) => /RTL complete, landed/.test(s)), '经桥 STATUSTEXT 事件完整送达: ' + JSON.stringify(statuses));
    await client.disconnect();
    clearInterval(pump);
    fcLink.close();
  }

  ws.close();
  await sleep(100);
  bridge.proc.kill();

  console.log('\n[C] TCP 上游模式');
  {
    const echoServer = net.createServer((sock) => { sock.on('error', () => {}); sock.on('data', (d) => sock.write(Buffer.concat([Buffer.from('ECHO:'), d]))); });
    await new Promise((r) => echoServer.listen(0, '127.0.0.1', r));
    const tcpPort = echoServer.address().port;
    const wsPort2 = await freeTcpPort();
    const b2 = startBridge(['--tcp', '127.0.0.1:' + tcpPort, '--ws-port', String(wsPort2)]);
    await b2.ready;
    const ws2 = new WebSocket('ws://127.0.0.1:' + wsPort2);
    ws2.binaryType = 'arraybuffer';
    const msgs = [];
    ws2.addEventListener('message', (ev) => msgs.push(Buffer.from(ev.data)));
    await waitWsOpen(ws2);
    ws2.send(Buffer.from([0x11, 0x22, 0x33]));
    await sleep(250);
    assert(msgs.length >= 1 && msgs[0].equals(Buffer.from([0x45, 0x43, 0x48, 0x4f, 0x3a, 0x11, 0x22, 0x33])), 'TCP 上游往返: 收到 ' + (msgs[0] ? msgs[0].toString('latin1') : 'null'));
    ws2.close();
    await sleep(80);
    b2.proc.kill();
    echoServer.close();
  }

  fc.close();
  console.log('\n' + (failed ? '有 ' + failed + ' 项失败' : '完成。全部通过'));
  await sleep(150);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('测试异常:', e); process.exit(1); });
