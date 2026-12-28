/* 导航大地测量单元测试: node tests/geo.test.js */
const Geo = require('../js/geo.js').Geo || globalThis.Geo;
require('../js/planner.js');
const Planner = globalThis.Planner;

let failed = 0;
function assert(cond, msg) {
  if (!cond) { failed++; console.error('  FAIL  ' + msg); }
  else console.log('  ok    ' + msg);
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;

console.log('\n[1] 大圆距离 / 方位 / 目标点');
{
  const beijing = { lat: 39.9042, lon: 116.4074 }, shanghai = { lat: 31.2304, lon: 121.4737 };
  const d = Geo.haversine(beijing, shanghai);
  assert(d > 1055000 && d < 1075000, '北京→上海 大圆距离 ' + (d / 1000).toFixed(1) + ' km (参考 ≈1068 km)');
  const north1 = Geo.haversine({ lat: 39, lon: 116 }, { lat: 40, lon: 116 });
  assert(near(north1, 111195, 120), '1° 纬度弧长 ' + north1.toFixed(0) + ' m (≈111.2 km)');
  assert(near(Geo.haversine({ lat: 0, lon: 0 }, { lat: 100, lon: 0 }), 100 * north1, 1), '100° 纬度 = 100 × 1°');
  assert(near(Geo.bearing({ lat: 0, lon: 0 }, { lat: 0, lon: 1 }), 90, 0.01), '赤道向东方位角 = 90°');
  assert(near(Geo.bearing({ lat: 30, lon: 116 }, { lat: 31, lon: 116 }), 0, 0.01), '正北方位角 = 0°');
  const p = Geo.destination(beijing, 45, 1000);
  assert(near(Geo.haversine(beijing, p), 1000, 0.01) && near(Geo.bearing(beijing, p), 45, 0.2), '沿 45° 前进 1000 m 后距离与方位可逆');
}

console.log('\n[2] 局部 ENU 与经纬度互换');
{
  const o = { lat: 39.9608, lon: 116.3597 };
  const p = Geo.offset(o, 123.4, -567.8);
  const e = Geo.toENU(o, p);
  assert(near(e.x, 123.4, 0.05) && near(e.y, -567.8, 0.05), 'offset → toENU 还原东 ' + e.x.toFixed(3) + ' m / 北 ' + e.y.toFixed(3) + ' m');
  const back = Geo.fromENU(o, e.x, e.y);
  assert(near(back.lat, p.lat, 1e-9) && near(back.lon, p.lon, 1e-9), 'fromENU → 经纬度误差 < 1e-9°');
  assert(near(Geo.haversine(o, p), Math.hypot(123.4, 567.8), 1.5), 'ENU 平面距离与大圆距离一致 (球面 vs 椭球差 ' + (Geo.haversine(o, p) - Math.hypot(123.4, 567.8)).toFixed(2) + ' m)');
  const far = Geo.offset(o, 3000, 4000);
  const ef = Geo.toENU(o, far);
  assert(near(ef.x, 3000, 2) && near(ef.y, 4000, 2), '5 km 处 ENU 往返误差 < 2 m (东 ' + ef.x.toFixed(2) + ', 北 ' + ef.y.toFixed(2) + ')');
  assert(near(Geo.bearing(o, Geo.offset(o, 500, 0)), 90, 0.5), '向东偏移点方位 ≈ 90°');
}

console.log('\n[3] UTM 投影');
{
  const o = { lat: 39.9608, lon: 116.3597 };
  const u = Geo.utm(o.lat, o.lon);
  assert(u.zone === 50 && u.band === 'S' && u.hemisphere === 'N', '北京 39.9608N/116.3597E → 50S 带 (实得 ' + u.zone + u.band + ')');
  assert(u.easting > 444500 && u.easting < 446000 && u.northing > 4423000 && u.northing < 4424200, 'UTM 坐标 ' + Math.round(u.easting) + 'E ' + Math.round(u.northing) + 'N');
  const eq = Geo.utm(0, 3);
  assert(eq.zone === 31 && near(eq.easting, 500000, 0.01) && near(eq.northing, 0, 0.5), '赤道/中央经线 → E=500000, N=0');
  const b = Geo.utmToLatLon(u.zone, u.hemisphere, u.easting, u.northing);
  assert(near(b.lat, o.lat, 1e-6) && near(b.lon, o.lon, 1e-6), 'UTM 反算经纬度误差 < 1e-6°');
  const s = Geo.utm(-33.8688, 151.2093);
  assert(s.zone === 56 && s.hemisphere === 'S' && s.northing > 6240000 && s.northing < 6260000, '南半球 (悉尼) UTM ' + s.zone + s.band + ' ' + Math.round(s.easting) + 'E ' + Math.round(s.northing) + 'N (已含 10,000,000 m 假北)');
  const b2 = Geo.utmToLatLon(s.zone, 'S', s.easting, s.northing);
  assert(near(b2.lat, -33.8688, 1e-6) && near(b2.lon, 151.2093, 1e-6), '南半球 UTM 反算正确');
}

console.log('\n[4] 坐标格式化与解析');
{
  const o = { lat: 39.9608, lon: 116.3597 };
  assert(Geo.formatDD(o, 6) === '39.960800°N 116.359700°E', '十进制格式: ' + Geo.formatDD(o, 6));
  const dms = Geo.formatDMS(o);
  assert(/^39°57'\d\d\.\d"N 116°21'\d\d\.\d"E$/.test(dms), '度分秒格式: ' + dms);
  const a = Geo.parseCoord('39.9608, 116.3597');
  assert(a && near(a.lat, 39.9608, 1e-9) && near(a.lon, 116.3597, 1e-9), '解析 "39.9608, 116.3597"');
  const b = Geo.parseCoord('39.9608N 116.3597E');
  assert(b && near(b.lat, 39.9608, 1e-9) && near(b.lon, 116.3597, 1e-9), '解析 "39.9608N 116.3597E"');
  const c = Geo.parseCoord('N39.9608 E116.3597');
  assert(c && near(c.lat, 39.9608, 1e-9) && near(c.lon, 116.3597, 1e-9), '解析 "N39.9608 E116.3597"');
  const d = Geo.parseCoord('39°57\'38.9"N 116°21\'34.9"E');
  assert(d && near(d.lat, 39.960806, 2e-5) && near(d.lon, 116.359694, 2e-5), '解析度分秒: ' + (d ? d.lat.toFixed(6) + ', ' + d.lon.toFixed(6) : 'null'));
  const e = Geo.parseCoord('-33.8688, 151.2093');
  assert(e && near(e.lat, -33.8688, 1e-9) && near(e.lon, 151.2093, 1e-9), '解析南纬/东经负数');
  assert(Geo.parseCoord('abc') === null && Geo.parseCoord('') === null && Geo.parseCoord('95, 10') === null && Geo.parseCoord('39.9') === null, '非法输入返回 null');
}

console.log('\n[5] 地理围栏与多边形');
{
  const o = { lat: 39.9608, lon: 116.3597 };
  const poly = [Geo.offset(o, 0, 0), Geo.offset(o, 200, 0), Geo.offset(o, 200, 200), Geo.offset(o, 0, 200)];
  const inside = Geo.offset(o, 100, 100);
  const out5 = Geo.offset(o, 204, 100);       // 距东边界 4 m
  const out50 = Geo.offset(o, 250, 100);
  assert(Geo.pointInPolyLL(inside, poly) && !Geo.pointInPolyLL(out50, poly), '多边形内外判定正确');
  assert(near(Geo.distToSegmentM(out5, poly[1], poly[2]), 4, 0.3), '点到线段距离 ' + Geo.distToSegmentM(out5, poly[1], poly[2]).toFixed(2) + ' m ≈ 4 m (垂距, 非到端点距离 ' + Geo.distToSegmentM(out5, poly[1], poly[0]).toFixed(0) + ' m)');
  assert(near(Geo.polyAreaM2(poly), 40000, 400), '200×200 m 多边形面积 ' + Math.round(Geo.polyAreaM2(poly)) + ' m²');
  assert(near(Geo.polyLengthLL(poly.concat([poly[0]])), 800, 2), '周长 ≈ 800 m');
  const fence = { type: 'poly', pts: poly };
  assert(geoOk(fence, inside, 0) && !geoOk(fence, out5, 0), '禁飞区: 内部命中, 外部 4 m 不命中 (margin=0)');
  assert(geoOk(fence, out5, 10) && geoOk(fence, out5, 10), '禁飞区外扩 10 m 后命中 4 m 处的点');
  assert(!Geo.insideFence(out50, fence, 10), '50 m 外不命中');
  const cf = { type: 'circle', lat: inside.lat, lon: inside.lon, r: 30 };
  assert(Geo.insideFence(Geo.offset(inside, 25, 0), cf, 0) && !Geo.insideFence(Geo.offset(inside, 40, 0), cf, 0), '圆形禁飞区半径判定正确');
  assert(Geo.insideFence(Geo.offset(inside, 35, 0), cf, 10), '圆形禁飞区外扩 10 m 后命中 35 m 处');
}
function geoOk(fence, p, m) { return Geo.insideFence(p, fence, m); }

console.log('\n[6] 规划引擎 × 实景世界 (多边形禁飞区 + 自定义 world 范围)');
{
  const o = { lat: 39.9608, lon: 116.3597 };
  const HX = 50, HY = 350, WW = 700, WH = 450;
  const toLL = (p) => Geo.offset(o, p.x - HX, p.y - HY);
  const fenceLL = [toLL({ x: 240, y: 170 }), toLL({ x: 400, y: 170 }), toLL({ x: 400, y: 310 }), toLL({ x: 240, y: 310 })];
  // 栅格平面坐标 (x 东, y 北) 与地理坐标互换: 停机位在栅格 (HX, HY)
  const fenceENU = { type: 'poly', name: '禁飞区', pts: fenceLL.map((p) => { const e = Geo.toENU(o, p); return { x: e.x + HX, y: e.y + HY }; }) };
  const res = Planner.plan({
    start: { x: HX, y: HY }, goal: { x: 650, y: 100 }, obstacles: [fenceENU], margin: 12, cell: 10,
    world: { w: WW, h: WH }
  });
  assert(res.ok && res.grid.cols === 70 && res.grid.rows === 45, '按 world 700×450 生成 70×45 栅格, 找到路径');
  const straight = Planner.dist({ x: HX, y: HY }, { x: 650, y: 100 });
  assert(res.stats.length > straight && res.stats.length < straight * 1.25, '绕行航程 ' + res.stats.length.toFixed(0) + ' m > 直线 ' + straight.toFixed(0) + ' m 且无过度绕远');
  // 平滑后的每个航段按 1 m 采样, 均不得进入禁飞区外扩 12 m 范围
  let breach = 0;
  for (let i = 1; i < res.points.length; i++) {
    const a = res.points[i - 1], b = res.points[i];
    const n = Math.ceil(Planner.dist(a, b) / 1);
    for (let k = 0; k <= n; k++) {
      const t = k / n, x = a.x + (b.x - a.x) * t, y = a.y + (b.y - a.y) * t;
      const ll = toLL({ x: x, y: y });
      if (Geo.insideFence(ll, { type: 'poly', pts: fenceLL }, 12 - 0.3)) breach++;
    }
  }
  assert(breach === 0, '航线全程与地理围栏保持 ≥ 12 m 裕度 (1 m 步长采样, 违规 ' + breach + ' 处)');
  // 整面墙阻断时无解
  const wall = { type: 'poly', pts: [{ x: 350, y: 0 }, { x: 360, y: 0 }, { x: 360, y: WH }, { x: 350, y: WH }] };
  const res2 = Planner.plan({ start: { x: HX, y: HY }, goal: { x: 650, y: 100 }, obstacles: [wall], margin: 12, cell: 10, world: { w: WW, h: WH } });
  assert(res2.ok === false, '禁飞区横贯全图时无解 (ok=false)');
}

console.log('\n' + (failed ? '有 ' + failed + ' 项失败' : '完成。全部通过'));
process.exit(failed ? 1 : 0);
