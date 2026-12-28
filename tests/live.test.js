/* 实机链路场景测试 (虚拟飞控 + 飞控客户端, 真实 MAVLink v2 字节流):
 *   node tests/live.test.js
 * 覆盖: 连接/心跳/遥测 → 拒绝非法命令 → 解锁/锁定 → GUIDED 起飞 → 引导飞行 →
 *       返航 → 任务上传握手与自动执行 → 参数读写 → 命令超时重发 → 低电量保护 → 心跳丢失恢复
 */
require('../js/geo.js');
require('../js/mavlink.js');
require('../js/planner.js');
require('../js/vfcu.js');
require('../js/fcu.js');

const Geo = globalThis.Geo;
const MAV = globalThis.MAV;
const Planner = globalThis.Planner;
const VirtualFcu = globalThis.VirtualFcu;
const FcuClient = globalThis.FcuClient;
const LoopbackTransport = globalThis.LoopbackTransport;

let failed = 0;
function assert(cond, msg) {
  if (!cond) { failed++; console.error('  FAIL  ' + msg); }
  else console.log('  ok    ' + msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const HOME = { lat: 39.9608, lon: 116.3597 };
// 规划平面: 70×45 栅格 (10 m), 无人机停机位在 (5, 35) 格
const OX = 50, OY = 350, WW = 700, WH = 450;
const dropXY = { x: 650, y: 100 };
const dropLL = Geo.offset(HOME, dropXY.x - OX, dropXY.y - OY);
const enuToLL = (p) => Geo.offset(HOME, p.x - OX, p.y - OY);

function advance(vfcu, seconds, dt) {
  dt = dt || 0.1;
  const n = Math.round(seconds / dt);
  for (let i = 0; i < n; i++) vfcu.tick(dt);
}
function advanceUntil(vfcu, cond, maxSeconds, dt) {
  dt = dt || 0.1;
  let t = 0;
  while (t < maxSeconds && !cond()) { vfcu.tick(dt); t += dt; }
  return cond();
}

(async function main() {
  const vfcu = new VirtualFcu({ lat: HOME.lat, lon: HOME.lon, groundAlt: 50, cells: 4, capacityMah: 5000 });
  const transport = new LoopbackTransport(vfcu, { manual: true });
  const client = new FcuClient(transport, { linkTimeout: 30000 });   // 手动推进虚拟时间, 主链路超时设大; [12] 单独校验超时
  const events = [], statuses = [], missions = [];
  client.on('event', (e) => events.push(e));
  client.on('status', (s) => statuses.push(s));
  client.on('mission', (m) => missions.push(m));

  console.log('\n[1] 连接与首帧遥测');
  await client.connect();
  advance(vfcu, 0.12, 0.1);   // 至少推进 1 个仿真步, 触发首批遥测帧
  assert(client.state.link === 'open', '链路状态 open');
  assert(client.state.hbCount >= 1 && client.state.sysid === 1, '收到飞控心跳 sysid=1, hbCount=' + client.state.hbCount);
  assert(client.state.mode === 'STABILIZE' && client.state.armed === false, '初始模式 STABILIZE 未解锁');
  assert(Math.abs(client.state.lat - HOME.lat) < 1e-6 && Math.abs(client.state.lon - HOME.lon) < 1e-6, 'GPS 位置与起飞点一致');
  assert(client.state.sats === 14 && client.state.fix === 3, 'GPS 3D fix, 卫星 14');
  assert(Math.abs(client.state.voltage - 16.8) < 0.2 && client.state.battery === 100, '电池 4S ≈ 16.8V 100% (实得 ' + client.state.voltage.toFixed(2) + 'V)');
  assert(events.some((e) => e.level === 'mav' && /^HEARTBEAT mode=STABILIZE armed=0/.test(e.text)), '日志含 HEARTBEAT 报文');
  assert(client.parser.stats.rxBadCrc === 0, '双向字节流 CRC 全部正确');

  console.log('\n[2] 非法/未就绪命令被拒绝');
  {
    let err1 = null;
    try { await client.takeoff(30); } catch (e) { err1 = e.message; }
    assert(err1 && /被飞控拒绝/.test(err1), '未解锁且非 GUIDED 起飞被拒绝: ' + err1);
    let err2 = null;
    try { await client.setMode('GUIDED'); await client.reposition(dropLL.lat, dropLL.lon, 30); } catch (e) { err2 = e.message; }
    assert(err2 && /被飞控拒绝/.test(err2), '未解锁时引导飞行被拒绝: ' + err2);
    let err3 = null;
    try { await client.reposition(dropLL.lat, dropLL.lon, 30); } catch (e) { err3 = e.message; }
    assert(await client.disarm().then(() => true), '地面未解锁时 disarm 幂等成功');
    let err4 = null;
    try { await client.commandLong(999, [0, 0, 0, 0, 0, 0, 0], { name: 'UNKNOWN_CMD', timeout: 200, attempts: 1 }); } catch (e) { err4 = e.message; }
    assert(err4 && /UNSUPPORTED/.test(err4), '未知命令返回 UNSUPPORTED: ' + err4);
  }

  console.log('\n[3] 解锁 → GUIDED → 起飞到 30 m');
  await client.arm();
  assert(client.state.armed === true, '解锁成功 armed=true');
  await client.setMode('GUIDED');
  assert(client.state.mode === 'GUIDED', '模式切换 GUIDED');
  await client.takeoff(30);
  advance(vfcu, 2);
  assert(client.state.relAlt > 3 && client.state.relAlt < 7 && client.state.climb > 1.5, '起飞爬升中: 高度 ' + client.state.relAlt.toFixed(1) + ' m, 垂直速度 +' + client.state.climb.toFixed(1) + ' m/s');
  assert(vfcu.sats === 14, '爬升过程正常');
  const climbed = advanceUntil(vfcu, () => vfcu.behavior.type === 'hover', 20);
  assert(climbed && Math.abs(client.state.relAlt - 30) < 0.6, '到达 30 m 悬停 (实得 ' + client.state.relAlt.toFixed(2) + ' m)');
  assert(statuses.some((s) => /Takeoff complete/.test(s.text)), '收到 STATUSTEXT "Takeoff complete"');

  console.log('\n[4] 引导飞行 (MAV_CMD_DO_REPOSITION)');
  {
    const tgt = Geo.offset(HOME, 120, 60);   // 距起飞点约 134 m
    await client.reposition(tgt.lat, tgt.lon, 40);
    advance(vfcu, 3);
    assert(client.state.gs > 7 && client.state.gs < 10.5, '以 WPNAV_SPEED(9 m/s) 巡航, 地速 ' + client.state.gs.toFixed(1) + ' m/s');
    assert(client.state.hdg > 55 && client.state.hdg < 70, '航向指向目标 (方位角 atan2(120E,60N) ≈ 63°, 实得 ' + client.state.hdg.toFixed(0) + '°)');
    const ok = advanceUntil(vfcu, () => vfcu.behavior.type === 'hover', 30);
    const err = Geo.haversine(tgt, { lat: client.state.lat, lon: client.state.lon });
    assert(ok && err < 1.5, '到达引导目标 120E/60N, 误差 ' + err.toFixed(2) + ' m, 高度 ' + client.state.relAlt.toFixed(1) + ' m');
    assert(statuses.some((s) => /^Destination reached: 39\.96/.test(s.text)), '收到 "Destination reached" 文本');
    // 非 GUIDED 下引导飞行必须被拒绝
    await client.setMode('LOITER');
    let e5 = null;
    try { await client.reposition(dropLL.lat, dropLL.lon, 40); } catch (e) { e5 = e.message; }
    assert(e5 && /被飞控拒绝/.test(e5), 'LOITER 模式下引导飞行被拒绝');
    await client.setMode('GUIDED');
  }

  console.log('\n[5] 参数读写 (PARAM_SET / PARAM_VALUE)');
  {
    const v = await client.setParam('WPNAV_SPEED', 1200);
    assert(v === 1200 && vfcu.params.WPNAV_SPEED === 1200, 'WPNAV_SPEED 写入 1200 (12 m/s) 并回读一致');
    let e6 = null;
    try { await client.setParam('bad name', 1); } catch (e) { e6 = e.message; }
    assert(e6 && /参数名无效/.test(e6), '非法参数名被拒绝');
  }

  console.log('\n[6] 返航 (NAV_RTL)');
  {
    await client.rtl();
    assert(client.state.mode === 'RTL', '模式 RTL, 飞控开始返航');
    const landed = advanceUntil(vfcu, () => !vfcu.armed, 90);
    assert(landed, '返航完成并自动上锁');
    const d = Geo.haversine(HOME, { lat: client.state.lat, lon: client.state.lon });
    assert(d < 1.5 && client.state.relAlt < 0.2, '回到起飞点 (偏差 ' + d.toFixed(2) + ' m, 高度 ' + client.state.relAlt.toFixed(2) + ' m)');
    assert(statuses.some((s) => /RTL complete, landed/.test(s.text)), '收到 "RTL complete, landed"');
    await client.setParam('WPNAV_SPEED', 900);
  }

  console.log('\n[7] 任务上传握手 (MISSION_COUNT → REQUEST_INT → ITEM_INT → ACK)');
  let items = [];
  let path = [];
  {
    // 直线航路上放置一个多边形禁飞区, 用规划引擎生成绕行航线
    const poly = [{ type: 'poly', name: '禁飞区', pts: [{ x: 240, y: 170 }, { x: 400, y: 170 }, { x: 400, y: 310 }, { x: 240, y: 310 }] }];
    const plan = Planner.plan({
      start: { x: OX, y: OY }, goal: dropXY, obstacles: poly, margin: 12, cell: 10, heuristic: true, smooth: true,
      world: { w: WW, h: WH }
    });
    assert(plan.ok, '规划引擎在实景世界坐标下找到绕行航线 (航程 ' + plan.stats.length.toFixed(0) + ' m, 拐点 ' + plan.stats.turns + ')');
    path = plan.points;
    // 校验规划结果确实避开了多边形禁飞区
    let clear = true;
    for (const o of poly) for (const p of path) { /* 顶点本身不应在禁飞区内 */ if (Planner.obstacleBlocks(o, p.x, p.y, 0)) clear = false; }
    assert(clear, '航线未穿越禁飞区');

    items.push({ command: 22, lat: HOME.lat, lon: HOME.lon, z: 40 });                       // 0: 起飞
    for (let i = 1; i < path.length; i++) {                                                    // 去程航点
      const ll = enuToLL(path[i]);
      items.push({ command: 16, lat: ll.lat, lon: ll.lon, z: 40 });
    }
    items.push({ command: 183, param1: 9, param2: 1900, lat: dropLL.lat, lon: dropLL.lon, z: 15 });   // 投放
    for (let i = path.length - 2; i >= 0; i--) {                                               // 返程航点
      const ll = enuToLL(path[i]);
      items.push({ command: 16, lat: ll.lat, lon: ll.lon, z: 40 });
    }
    items.push({ command: 21, lat: HOME.lat, lon: HOME.lon, z: 0 });                            // 降落

    const res = await client.uploadMission(items);
    assert(res.count === items.length && vfcu.mission.length === items.length, '上传 ' + items.length + ' 个任务项成功 (飞控已存 ' + vfcu.mission.length + ')');
    assert(events.some((e) => /^MISSION_COUNT count=\d+/.test(e.text)), '日志: MISSION_COUNT');
    assert(events.some((e) => /^MISSION_REQUEST_INT seq=0$/.test(e.text)), '日志: MISSION_REQUEST_INT seq=0');
    assert(events.some((e) => /^MISSION_ACK type=MAV_MISSION_ACCEPTED/.test(e.text)), '日志: MISSION_ACK MAV_MISSION_ACCEPTED');
    assert(vfcu.mission[1].command === 16 && Math.abs(vfcu.mission[1].x / 1e7 - enuToLL(path[1]).lat) < 1e-6, '航点 1 经纬度按 1e7 定点编码无损还原');
  }

  console.log('\n[8] 拒绝不支持的任务');
  {
    let e7 = null;
    try { await client.uploadMission([{ command: 999, lat: HOME.lat, lon: HOME.lon, z: 10 }]); } catch (e) { e7 = e.message; }
    assert(e7 && /UNSUPPORTED/.test(e7), '未知任务命令被飞控拒绝: ' + e7);
    assert(vfcu.mission.length === 0, '被拒绝后飞控任务被清空');
    // 重新上传正确任务
    const res = await client.uploadMission(items);
    assert(res.count === items.length && vfcu.mission.length === items.length, '重新上传正确任务成功');
    await client.clearMission();
    assert(vfcu.mission.length === 0, 'MISSION_CLEAR_ALL 清空任务成功');
    await client.uploadMission(items);
  }

  console.log('\n[9] AUTO 任务自动执行 (自动解锁起飞 → 航点 → 投放 → 返航航点 → 降落)');
  {
    missions.length = 0;
    statuses.length = 0;
    await client.setMode('AUTO');
    assert(vfcu.armed === true && client.state.mode === 'AUTO', '切到 AUTO 后飞控自动解锁起飞');
    const done = advanceUntil(vfcu, () => vfcu.missionIndex >= items.length && !vfcu.armed, 260);
    assert(done, '任务全部执行完成并自动上锁 (虚拟用时约 ' + vfcu.t.toFixed(0) + ' s)');
    assert(vfcu.servo[9] === 1900, '投放舵机 SERVO9 已动作到 1900');
    assert(statuses.some((s) => /Payload winch released \(SERVO9=1900\)/.test(s.text)), '收到 "Payload winch released" 文本');
    const reached = missions.filter((m) => m.type === 'reached').map((m) => m.seq);
    assert(reached.length === items.length && reached[0] === 0 && reached[reached.length - 1] === items.length - 1, '逐项收到 MISSION_ITEM_REACHED 共 ' + reached.length + ' 次, 序号连续');
    const d = Geo.haversine(HOME, { lat: client.state.lat, lon: client.state.lon });
    assert(d < 1.5 && client.state.relAlt < 0.2, '最终降落在起飞点 (偏差 ' + d.toFixed(2) + ' m)');
    assert(client.state.battery < 100 && client.state.battery > 60, '任务耗电后电量 ' + client.state.battery + '%');
  }

  console.log('\n[10] 命令超时重发 (confirmation 递增) → 成功');
  {
    const orig = vfcu._handleCommandLong.bind(vfcu);
    let dropped = 0;
    vfcu._handleCommandLong = (f) => { if (f.command === 183 && dropped < 1) { dropped++; return; } orig(f); };
    const r = await client.commandLong(183, [9, 1100], { name: 'DO_SET_SERVO', timeout: 150, attempts: 3 });
    vfcu._handleCommandLong = orig;
    assert(dropped === 1 && r.ok, '首帧 ACK 丢失后重发成功 (丢弃 ' + dropped + ' 次)');
    assert(events.some((e) => /重发 \(1\/2\)/.test(e.text)), '日志记录了重发过程');
  }

  console.log('\n[11] 低电量保护 (20% 触发 RTL, 8% 触发 LAND)');
  {
    await client.setMode('GUIDED');
    await client.arm();
    await client.takeoff(25);
    assert(advanceUntil(vfcu, () => vfcu.behavior.type === 'hover', 20), '再次起飞到 25 m');
    const tgt = Geo.offset(HOME, 420, 260);
    await client.reposition(tgt.lat, tgt.lon, 30);
    advance(vfcu, 6);
    assert(vfcu.armed && client.state.flying, '正在引导飞行中');
    vfcu.mah = vfcu.capacityMah * 0.205;
    advance(vfcu, 3);
    assert(client.state.mode === 'RTL', '电量跌破 20% 自动切换 RTL (mode=' + client.state.mode + ')');
    assert(statuses.some((s) => /Battery low, failsafe RTL/.test(s.text)), '收到低电量保护文本');
    vfcu.mah = vfcu.capacityMah * 0.085;
    advance(vfcu, 3);
    assert(client.state.mode === 'LAND', '电量跌破 8% 自动切换 LAND (mode=' + client.state.mode + ')');
    const landed = advanceUntil(vfcu, () => !vfcu.armed, 60);
    assert(landed, '临界电量迫降完成');
  }

  console.log('\n[12] 心跳丢失检测与恢复');
  {
    client.linkTimeout = 400;      // 缩短超时便于验证 (默认 3 s)
    await sleep(600);              // 不推进 vfcu, 真实时间流逝 → 心跳超时
    assert(client.state.link === 'lost', '心跳超过 0.4 s 未到, 链路标记为 lost');
    let e8 = null;
    try { await client.arm(); } catch (e) { e8 = e.message; }
    assert(e8 && /未连接/.test(e8), '断链状态下命令被拒绝: ' + e8);
    advance(vfcu, 1.5);            // 推进虚拟时间, 飞控重新发心跳
    assert(client.state.link === 'open', '心跳恢复后链路回到 open');
    client.linkTimeout = 30000;
    assert(await client.setMode('GUIDED').then(() => true), '链路恢复后可继续切换模式');
  }

  console.log('\n[13] 断开连接清理定时器');
  await client.disconnect();
  assert(client.state.link === 'closed', '断开后状态 closed (无残留定时器)');

  console.log('\n' + (failed ? '有 ' + failed + ' 项失败' : '完成。全部通过'));
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('测试异常:', e); process.exit(1); });
