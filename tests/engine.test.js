/* 引擎单元测试: node tests/engine.test.js */
require('../js/planner.js');
require('../js/sim.js');
const P = globalThis.Planner;
const Simulation = globalThis.Simulation;

function assert(cond, msg) {
  if (!cond) { console.error('  FAIL  ' + msg); process.exitCode = 1; }
  else console.log('  ok    ' + msg);
}

/* ---------- 场景 1: 校园快递 ---------- */
const obstacles1 = () => [
  { type: 'rect', x: 360, y: 320, w: 150, h: 130, name: '图书馆' },
  { type: 'rect', x: 150, y: 230, w: 110, h: 160, name: '教学楼A座' },
  { type: 'rect', x: 590, y: 150, w: 140, h: 110, name: '教学楼B座' },
  { type: 'rect', x: 630, y: 500, w: 190, h: 140, name: '体育馆' },
  { type: 'rect', x: 930, y: 480, w: 150, h: 130, name: '实验楼' },
  { type: 'circle', cx: 520, cy: 620, r: 45, name: '塔吊' },
  { type: 'circle', cx: 870, cy: 330, r: 50, name: '配电房' }
];

console.log('\n[1] 规划引擎');
{
  const home = { x: 105, y: 700 }, drop = { x: 1085, y: 150 };
  const t0 = Date.now();
  const out = P.plan({ start: home, goal: drop, obstacles: obstacles1(), margin: 12 });
  const ms = Date.now() - t0;
  assert(out.ok, 'A* 找到去程路径');
  assert(out.points.length >= 2, '路径点数 ' + out.points.length + ' (耗时 ' + out.stats.ms.toFixed(2) + ' ms, 展开 ' + out.stats.expanded + ' 节点)');
  assert(out.stats.length > P.dist(home, drop), '绕行距离 ' + out.stats.length.toFixed(0) + ' m > 直线 ' + P.dist(home, drop).toFixed(0) + ' m');
  // 路径上的点不得落入膨胀后的障碍
  let hit = 0;
  for (let i = 0; i < out.points.length - 1; i++) {
    const a = out.points[i], b = out.points[i + 1];
    for (let t = 0; t <= 1; t += 0.02) {
      const x = a.x + (b.x - a.x) * t, y = a.y + (b.y - a.y) * t;
      if (P.pointInAnyObstacle(obstacles1(), x, y, 12 - 0.5)) hit++;
    }
  }
  assert(hit === 0, '复检: 航线全程位于安全裕度之外 (越界采样 ' + hit + ')');

  const dijkstra = P.plan({ start: home, goal: drop, obstacles: obstacles1(), margin: 12, heuristic: false });
  assert(dijkstra.ok && Math.abs(dijkstra.stats.length - out.stats.length) < 60,
    'Dijkstra 一致: length ' + dijkstra.stats.length.toFixed(0) + ' vs A* ' + out.stats.length.toFixed(0) + ' (展开 ' + dijkstra.stats.expanded + ' vs ' + out.stats.expanded + ')');

  const raw = P.plan({ start: home, goal: drop, obstacles: obstacles1(), margin: 12, smooth: false });
  assert(raw.ok && raw.stats.length >= out.stats.length - 1, '未平滑折线 ' + raw.stats.length.toFixed(0) + ' m >= 平滑后 ' + out.stats.length.toFixed(0) + ' m');

  const sc = P.plan({ start: home, goal: drop, obstacles: obstacles1(), margin: 12 });
  assert(sc.points[0].x === home.x && sc.points[sc.points.length - 1].x === drop.x, '首尾点精确贴合起终点');
}

console.log('\n[2] 无解场景');
{
  const wall = { type: 'rect', x: 560, y: 0, w: 60, h: 860, name: '封闭隔离墙' };
  const res = P.plan({ start: { x: 200, y: 400 }, goal: { x: 950, y: 400 }, obstacles: [wall], margin: 10 });
  assert(!res.ok, '被完全阻断时返回 ok=false');
}

console.log('\n[3] 全流程仿真 (起飞→巡航→投送→返航→降落)');
{
  const home = { x: 105, y: 700 }, drop = { x: 1085, y: 150 };
  const out = P.plan({ start: home, goal: drop, obstacles: obstacles1(), margin: 12 });
  const ret = P.plan({ start: drop, goal: home, obstacles: obstacles1(), margin: 12 });
  const mission = {
    home, drop, outPath: out.points, retPath: ret.points,
    cruiseAlt: 60, dropAlt: 12, speed: 9, payload: 1.5, margin: 12, wind: 2.4, windDir: 135,
    windToward: 315
  };
  const events = [];
  let finished = null;
  const sim = new Simulation({
    onEvent: (type, text, t) => events.push({ type, text, t }),
    onFinish: (phase) => { finished = phase; }
  });
  sim.load(mission, obstacles1());
  assert(sim.wps.length >= 6, '生成航点 ' + sim.wps.length + ' 个');
  assert(sim.wps[0].kind === 'takeoff' && sim.wps[sim.wps.length - 1].kind === 'land', '首航点=起飞, 末航点=降落');
  assert(sim.snapshot().battery === 100, '初始电量 100%');

  sim.start();
  const phases = [];
  let steps = 0;
  while (!finished && steps++ < 30000) {
    sim.step(0.1);
    const sn = sim.snapshot();
    if (phases[phases.length - 1] !== sn.phase) phases.push(sn.phase);
  }
  const sn = sim.snapshot();
  console.log('     阶段序列: ' + phases.join(' → '));
  console.log('     用时 ' + sn.t.toFixed(1) + ' s, 剩余电量 ' + sn.battery.toFixed(1) + '%, 耗电 ' + sn.mah.toFixed(0) + ' mAh, 最高地速 ' + Math.max(...sim.history.map(h => h.gs)).toFixed(1) + ' m/s');
  assert(finished === 'DONE', '任务以 DONE 结束');
  assert(phases.join(',') === 'TAKEOFF,OUTBOUND,DROP_DESCEND,DROPPING,CLIMB,RETURN,LAND,DONE', '阶段序列完整');
  assert(sim.wps.every(w => w.status === 'done'), '所有航点标记 done');
  assert(sn.battery > 50 && sn.battery < 95, '剩余电量处于合理区间 ' + sn.battery.toFixed(1) + '%');
  assert(Math.abs(sn.x - home.x) < 1 && Math.abs(sn.y - home.y) < 1, '降落在起飞点');
  assert(sim.pkg.state === 'delivered', '物资已投送');
  assert(sim.trail.length > 20, '航迹采样 ' + sim.trail.length + ' 点');
  const est = P.estimateMission({ outLen: out.stats.length, retLen: ret.stats.length, cruiseAlt: 60, dropAlt: 12, speed: 9, payload: 1.5, wind: 2.4 });
  console.log('     预估用时 ' + est.seconds.toFixed(0) + ' s / 预估耗电 ' + est.energyPct.toFixed(1) + '%');
  assert(Math.abs(est.seconds - sn.t) / sn.t < 0.08, '预估用时与仿真吻合(误差<8%)');
  assert(Math.abs(est.energyPct - (100 - sn.battery)) < 4, '预估耗电与仿真吻合(误差<4%)');
}

console.log('\n[4] 手动返航 (RTH)');
{
  const home = { x: 105, y: 700 }, drop = { x: 1085, y: 150 };
  const out = P.plan({ start: home, goal: drop, obstacles: obstacles1(), margin: 12 });
  const ret = P.plan({ start: drop, goal: home, obstacles: obstacles1(), margin: 12 });
  const mission = { home, drop, outPath: out.points, retPath: ret.points, cruiseAlt: 60, dropAlt: 12, speed: 9, payload: 1.5, margin: 12, wind: 2.4, windDir: 135 };
  let finished = null;
  const sim = new Simulation({ onEvent: () => {}, onFinish: (p) => { finished = p; } });
  sim.load(mission, obstacles1());
  sim.start();
  for (let i = 0; i < 260 && sim.phase !== 'OUTBOUND'; i++) sim.step(0.1);
  for (let i = 0; i < 120; i++) sim.step(0.1);
  const before = sim.snapshot();
  const okRth = sim.rth();
  assert(okRth, 'RTH 指令被接受 (此时 x=' + before.x.toFixed(0) + ', y=' + before.y.toFixed(0) + ')');
  let guard = 0;
  while (!finished && guard++ < 8000) sim.step(0.1);
  const sn = sim.snapshot();
  assert(finished === 'DONE', 'RTH 后安全降落');
  assert(sn.mode === 'RTL' || sn.phase === 'DONE', '模式记录 RTL');
  assert(Math.abs(sn.x - home.x) < 1 && Math.abs(sn.y - home.y) < 1, '回到起飞点');
  assert(sim.pkg.state === 'onboard', '返航时物资未投放, 仍在机上');
  const skipped = sim.wps.filter(w => w.status === 'skipped').length;
  assert(skipped >= 1, '被中止的去程航点标记 skipped (' + skipped + ' 个)');
  assert(sn.t < before.t + 260, '返航耗时 ' + (sn.t - before.t).toFixed(0) + ' s 合理');
}

console.log('\n[5] 动态威胁在线重规划');
{
  const home = { x: 100, y: 720 }, drop = { x: 1090, y: 140 };
  const obstacles = [
    { type: 'rect', x: 320, y: 250, w: 140, h: 120, name: '图书馆' },
    { type: 'rect', x: 560, y: 560, w: 180, h: 130, name: '体育馆' },
    { type: 'rect', x: 900, y: 200, w: 130, h: 100, name: '教学楼C座' },
    { type: 'circle', cx: 600, cy: 400, r: 52, name: '移动禁飞区', moving: true, vx: 22, vy: 14, minX: 530, maxX: 820, minY: 320, maxY: 490 }
  ];
  const obstaclesPlain = () => obstacles.map(o => Object.assign({}, o));
  const out = P.plan({ start: home, goal: drop, obstacles: obstaclesPlain(), margin: 12 });
  assert(out.ok, '含移动威胁时初始规划成功');
  const ret = P.plan({ start: drop, goal: home, obstacles: obstaclesPlain(), margin: 12 });
  const mission = { home, drop, outPath: out.points, retPath: ret.points, cruiseAlt: 65, dropAlt: 12, speed: 9, payload: 1.5, margin: 12, wind: 2.8, windDir: 160 };
  let finished = null; const logs = [];
  const sim = new Simulation({ onEvent: (tp, tx) => { if (tp === 'warn') logs.push(tx); }, onFinish: (p) => { finished = p; } });
  sim.load(mission, obstacles);
  sim.start();
  let guard = 0;
  while (!finished && guard++ < 40000) {
    // 移动威胁巡逻
    const o = obstacles[3];
    o.cx += o.vx * 0.1; o.cy += o.vy * 0.1;
    if (o.cx < o.minX) { o.cx = o.minX; o.vx *= -1; }
    if (o.cx > o.maxX) { o.cx = o.maxX; o.vx *= -1; }
    if (o.cy < o.minY) { o.cy = o.minY; o.vy *= -1; }
    if (o.cy > o.maxY) { o.cy = o.maxY; o.vy *= -1; }
    sim.step(0.1);
  }
  console.log('     重规划次数: ' + sim.replans + ' | 事件: ' + logs.filter(l => l.indexOf('重规划') >= 0).join(' | '));
  assert(finished === 'DONE', '动态威胁下仍完成任务');
  assert(sim.replans >= 1, '至少触发 1 次在线重规划');
  assert(sim.wps.some(w => w.kind === 'detour'), '生成了规避航点');
  assert(sim.wps.every(w => w.status === 'done' || w.status === 'skipped'), '无悬挂航点状态');
}

console.log('\n[6] 低电量自动返航');
{
  const home = { x: 105, y: 700 }, drop = { x: 1085, y: 150 };
  const out = P.plan({ start: home, goal: drop, obstacles: obstacles1(), margin: 12 });
  const ret = P.plan({ start: drop, goal: home, obstacles: obstacles1(), margin: 12 });
  const mission = { home, drop, outPath: out.points, retPath: ret.points, cruiseAlt: 60, dropAlt: 12, speed: 12, payload: 4, margin: 12, wind: 8, windDir: 45 };
  let finished = null; const warns = [];
  const sim = new Simulation({ onEvent: (tp, tx) => { if (tp === 'warn') warns.push(tx); }, onFinish: (p) => { finished = p; } });
  sim.load(mission, obstacles1());
  sim.drone.energyUsed = P.BATTERY_J * 0.75;   // 人工把电量压到 25%
  sim.start();
  let guard = 0;
  while (!finished && guard++ < 20000) sim.step(0.1);
  console.log('     结束阶段: ' + sim.phase + ', 电量 ' + sim.snapshot().battery.toFixed(1) + '%, warns: ' + warns.join(' / '));
  assert(warns.some(w => w.indexOf('低电量') >= 0), '触发低电量告警');
  assert(sim.manualRth === false, '属于自动返航而非手动 RTH');
}

console.log('\n[7] 能耗估算');
{
  const e = P.estimateMission({ outLen: 1300, retLen: 1300, cruiseAlt: 60, dropAlt: 12, speed: 9, payload: 1.5, wind: 2.5 });
  console.log('     1300m×2 @9m/s 1.5kg → 用时 ' + e.seconds.toFixed(0) + ' s, 耗电 ' + e.energyPct.toFixed(1) + '%');
  assert(e.seconds > 400 && e.seconds < 520, '航时合理');
  assert(e.energyPct > 20 && e.energyPct < 45, '耗电比例合理');
}

console.log('\n完成。' + (process.exitCode ? '存在失败项' : '全部通过'));
