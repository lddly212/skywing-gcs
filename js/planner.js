/* ============================================================
 * 雁航 SkyWing GCS — 航线规划引擎 (planner.js)
 * 纯函数实现: 栅格化 → 障碍膨胀 → A* / Dijkstra → 视线平滑 → 能耗估算
 * 无任何外部依赖, 可在浏览器与 Node 中直接运行
 * ============================================================ */
(function (global) {
  'use strict';

  const WORLD = { w: 1200, h: 860, cell: 10, origin: { lat: 39.9608, lon: 116.3597 } };
  const BATTERY_WH = 230.9;                 // 6S 10400mAh 双电池组 ≈ 230.9 Wh
  const BATTERY_J = BATTERY_WH * 3600;
  const FULL_MAH = 10400;

  const now = () =>
    (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

  function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }

  function polyLength(pts) {
    let d = 0;
    for (let i = 1; i < pts.length; i++) d += dist(pts[i - 1], pts[i]);
    return d;
  }

  function clonePoints(pts) { return pts.map((p) => ({ x: p.x, y: p.y })); }

  /* ---------------- 几何: 障碍物判定与膨胀 ---------------- */

  // 平面多边形: 点是否在边界内
  function pointInPolyXY(pts, x, y) {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const xi = pts[i].x, yi = pts[i].y, xj = pts[j].x, yj = pts[j].y;
      if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside;
    }
    return inside;
  }

  // 点到线段距离 (平面)
  function distPointSegXY(x, y, a, b) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const L2 = dx * dx + dy * dy;
    let t = L2 > 0 ? ((x - a.x) * dx + (y - a.y) * dy) / L2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    return Math.hypot(x - (a.x + t * dx), y - (a.y + t * dy));
  }

  // 判断点 (x, y) 是否位于障碍物外扩 margin 之后的可通行禁区内
  // 支持 rect(轴对齐矩形) / circle(圆) / poly(任意多边形禁飞区, 支持空域膨胀)
  function obstacleBlocks(o, x, y, margin) {
    const m = margin || 0;
    if (o.type === 'rect') {
      return x > o.x - m && x < o.x + o.w + m && y > o.y - m && y < o.y + o.h + m;
    }
    if (o.type === 'poly') {
      const pts = o.pts || [];
      if (pts.length < 3) return false;
      if (pointInPolyXY(pts, x, y)) return true;
      if (m <= 0) return false;
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        if (distPointSegXY(x, y, pts[j], pts[i]) < m) return true;
      }
      return false;
    }
    const dx = x - o.cx, dy = y - o.cy, r = o.r + m;
    return dx * dx + dy * dy < r * r;
  }

  function pointInAnyObstacle(obstacles, x, y, margin) {
    for (let i = 0; i < obstacles.length; i++) {
      if (obstacleBlocks(obstacles[i], x, y, margin)) return true;
    }
    return false;
  }

  function buildGrid(obstacles, margin, cell, world) {
    const ww = (world && world.w) || WORLD.w, wh = (world && world.h) || WORLD.h;
    const cols = Math.ceil(ww / cell);
    const rows = Math.ceil(wh / cell);
    const blocked = new Uint8Array(cols * rows);
    if (obstacles && obstacles.length) {
      // 先按包围盒裁剪, 只遍历可能受影响的栅格
      for (const o of obstacles) {
        let minX, maxX, minY, maxY;
        if (o.type === 'rect') {
          minX = o.x - margin; maxX = o.x + o.w + margin;
          minY = o.y - margin; maxY = o.y + o.h + margin;
        } else if (o.type === 'poly') {
          if (!o.pts || o.pts.length < 3) continue;
          minX = Infinity; maxX = -Infinity; minY = Infinity; maxY = -Infinity;
          for (const p of o.pts) {
            if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
            if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
          }
          minX -= margin; maxX += margin; minY -= margin; maxY += margin;
        } else {
          minX = o.cx - o.r - margin; maxX = o.cx + o.r + margin;
          minY = o.cy - o.r - margin; maxY = o.cy + o.r + margin;
        }
        const c0 = clamp(Math.floor(minX / cell), 0, cols - 1);
        const c1 = clamp(Math.floor(maxX / cell), 0, cols - 1);
        const r0 = clamp(Math.floor(minY / cell), 0, rows - 1);
        const r1 = clamp(Math.floor(maxY / cell), 0, rows - 1);
        for (let r = r0; r <= r1; r++) {
          const py = r * cell;
          for (let c = c0; c <= c1; c++) {
            const px = c * cell;
            // 保守栅格化: 中心 + 四角任一落入膨胀区, 整格视为不可通行
            if (obstacleBlocks(o, px + cell * 0.5, py + cell * 0.5, margin) ||
                obstacleBlocks(o, px, py, margin) ||
                obstacleBlocks(o, px + cell, py, margin) ||
                obstacleBlocks(o, px, py + cell, margin) ||
                obstacleBlocks(o, px + cell, py + cell, margin)) {
              blocked[r * cols + c] = 1;
            }
          }
        }
      }
    }
    return { cols, rows, cell, blocked, margin, w: ww, h: wh };
  }

  /* ---------------- 最小堆 ---------------- */

  function MinHeap() { this.k = []; this.v = []; }
  MinHeap.prototype.size = function () { return this.v.length; };
  MinHeap.prototype.push = function (key, val) {
    const k = this.k, v = this.v;
    let i = v.length;
    k.push(key); v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= k[i]) break;
      let t = k[p]; k[p] = k[i]; k[i] = t;
      t = v[p]; v[p] = v[i]; v[i] = t;
      i = p;
    }
  };
  MinHeap.prototype.pop = function () {
    const k = this.k, v = this.v;
    const top = v[0];
    const lk = k.pop(), lv = v.pop();
    if (v.length) {
      k[0] = lk; v[0] = lv;
      let i = 0; const n = v.length;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let s = i;
        if (l < n && k[l] < k[s]) s = l;
        if (r < n && k[r] < k[s]) s = r;
        if (s === i) break;
        let tk = k[s]; k[s] = k[i]; k[i] = tk;
        let tv = v[s]; v[s] = v[i]; v[i] = tv;
        i = s;
      }
    }
    return top;
  };

  /* ---------------- 视线检测与路径平滑 ---------------- */

  function lineClear(grid, a, b) {
    const d = Math.hypot(b.x - a.x, b.y - a.y);
    const n = Math.max(1, Math.ceil(d / (grid.cell * 0.35)));
    for (let i = 1; i < n; i++) {
      const t = i / n;
      const x = a.x + (b.x - a.x) * t;
      const y = a.y + (b.y - a.y) * t;
      const c = Math.floor(x / grid.cell), r = Math.floor(y / grid.cell);
      if (c < 0 || r < 0 || c >= grid.cols || r >= grid.rows) return false;
      if (grid.blocked[r * grid.cols + c]) return false;
    }
    return true;
  }

  // 贪心视线平滑 (string pulling), 去掉冗余拐点, 让航迹更短更直
  function smoothPath(grid, pts) {
    if (pts.length <= 2) return pts;
    const out = [pts[0]];
    let i = 0;
    let guard = 0;
    while (i < pts.length - 1 && guard++ < pts.length * 4) {
      let j = pts.length - 1;
      while (j > i + 1 && !lineClear(grid, pts[i], pts[j])) j--;
      out.push(pts[j]);
      i = j;
    }
    return out;
  }

  function countTurns(pts) {
    let turns = 0, prev = null;
    for (let i = 1; i < pts.length; i++) {
      const a = Math.atan2(pts[i].y - pts[i - 1].y, pts[i].x - pts[i - 1].x);
      if (prev !== null) {
        let d = Math.abs(a - prev);
        if (d > Math.PI) d = 2 * Math.PI - d;
        if (d > (12 * Math.PI) / 180) turns++;
      }
      prev = a;
    }
    return turns;
  }

  /* ---------------- 核心: 路径规划 ---------------- */

  /**
   * @param {Object} opts
   *   start, goal  : {x, y} 世界坐标(米)
   *   obstacles    : 障碍数组
   *   margin       : 安全裕度(米)
   *   cell         : 栅格边长(米), 默认 10
   *   heuristic    : true = A*, false = Dijkstra
   *   smooth       : 是否做视线平滑
   */
  function plan(opts) {
    const t0 = now();
    const cell = opts.cell || WORLD.cell;
    const margin = opts.margin == null ? 12 : opts.margin;
    const heuristic = opts.heuristic !== false;
    const smooth = opts.smooth !== false;
    const obstacles = opts.obstacles || [];
    // 实机导航模式下规划区域随任务范围动态变化(见 world 参数), 默认沿用仿真世界
    const world = opts.world || WORLD;
    const W = world.w, H = world.h;

    const start = { x: clamp(opts.start.x, cell, W - cell), y: clamp(opts.start.y, cell, H - cell) };
    const goal = { x: clamp(opts.goal.x, cell, W - cell), y: clamp(opts.goal.y, cell, H - cell) };

    const grid = buildGrid(obstacles, margin, cell, world);
    const cols = grid.cols, rows = grid.rows, blocked = grid.blocked;
    const total = cols * rows;

    const cellOf = (p) => ({
      c: clamp(Math.floor(p.x / cell), 0, cols - 1),
      r: clamp(Math.floor(p.y / cell), 0, rows - 1)
    });
    const s = cellOf(start), g = cellOf(goal);
    const sIdx = s.r * cols + s.c, gIdx = g.r * cols + g.c;

    // 起降点所在栅格始终可通行; 若四点邻域全被安全裕度吞没, 再外扩一圈 3x3
    const carve = (c, r) => {
      blocked[r * cols + c] = 0;
      let free = 0;
      if (c > 0 && !blocked[r * cols + c - 1]) free++;
      if (c < cols - 1 && !blocked[r * cols + c + 1]) free++;
      if (r > 0 && !blocked[(r - 1) * cols + c]) free++;
      if (r < rows - 1 && !blocked[(r + 1) * cols + c]) free++;
      if (free > 0 || c <= 0 || r <= 0 || c >= cols - 1 || r >= rows - 1) return;
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          const cc = c + dc, rr = r + dr;
          if (cc >= 0 && rr >= 0 && cc < cols && rr < rows) blocked[rr * cols + cc] = 0;
        }
      }
    };
    carve(s.c, s.r); carve(g.c, g.r);

    const base = {
      startBlocked: pointInAnyObstacle(obstacles, start.x, start.y, 0),
      goalBlocked: pointInAnyObstacle(obstacles, goal.x, goal.y, 0),
      margin: margin
    };

    if (sIdx === gIdx) {
      const pts = [start, goal];
      return {
        ok: true, points: pts, grid: grid,
        stats: Object.assign({ expanded: 1, ms: now() - t0, length: dist(start, goal), rawLength: dist(start, goal), turns: 0, direct: true }, base)
      };
    }

    const gScore = new Float64Array(total).fill(Infinity);
    const came = new Int32Array(total).fill(-1);
    const closed = new Uint8Array(total);
    const open = new MinHeap();

    const octile = (c1, r1, c2, r2) => {
      const dx = Math.abs(c1 - c2), dy = Math.abs(r1 - r2);
      return (Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy)) * cell;
    };

    gScore[sIdx] = 0;
    open.push(heuristic ? octile(s.c, s.r, g.c, g.r) : 0, sIdx);

    const DX = [1, -1, 0, 0, 1, 1, -1, -1];
    const DY = [0, 0, 1, -1, 1, -1, 1, -1];
    let expanded = 0;
    let found = false;

    while (open.size()) {
      const cur = open.pop();
      if (closed[cur]) continue;
      closed[cur] = 1;
      expanded++;
      if (cur === gIdx) { found = true; break; }

      const cc = cur % cols, cr = (cur / cols) | 0;
      const gc = gScore[cur];

      for (let k = 0; k < 8; k++) {
        const nc = cc + DX[k], nr = cr + DY[k];
        if (nc < 0 || nr < 0 || nc >= cols || nr >= rows) continue;
        const ni = nr * cols + nc;
        if (blocked[ni]) continue;
        if (k >= 4) {
          // 禁止贴角穿越: 两个相邻正交栅格都必须可通行
          if (blocked[cr * cols + nc] || blocked[nr * cols + cc]) continue;
        }
        if (closed[ni]) continue;
        const step = k < 4 ? 1 : Math.SQRT2;
        const ng = gc + step * cell;
        if (ng < gScore[ni]) {
          gScore[ni] = ng;
          came[ni] = cur;
          const f = ng + (heuristic ? octile(nc, nr, g.c, g.r) : 0);
          open.push(f, ni);
        }
      }
    }

    if (!found) {
      return { ok: false, points: [], grid: {}, stats: Object.assign({ expanded: expanded, ms: now() - t0, length: 0, rawLength: 0, turns: 0 }, base) };
    }

    // 回溯栅格路径
    const cells = [];
    let cur = gIdx;
    let guard = 0;
    while (cur !== -1 && guard++ < total + 4) {
      cells.push(cur);
      if (cur === sIdx) break;
      cur = came[cur];
    }
    cells.reverse();

    const raw = cells.map((idx) => ({
      x: ((idx % cols) + 0.5) * cell,
      y: (((idx / cols) | 0) + 0.5) * cell
    }));
    raw[0] = start;
    raw[raw.length - 1] = goal;

    const rawLength = polyLength(raw);
    const pts = smooth ? smoothPath(grid, raw) : raw;
    const length = polyLength(pts);

    return {
      ok: true, points: pts, grid: grid,
      stats: Object.assign({
        expanded: expanded, ms: now() - t0, length: length, rawLength: rawLength,
        turns: countTurns(pts), rawTurns: countTurns(raw), rawPoints: raw
      }, base)
    };
  }

  /* ---------------- 能耗与航时估算 (与仿真内核共用同一模型) ---------------- */

  // 瞬时功率(W): 悬停基础 + 载重 + 气动阻力 + 爬升 + 风扰 + 航电
  function power(st) {
    const payload = st.onboard === false ? 0 : (st.payload || 0);
    const v = st.speed || 0;
    const hover = 372 + 58 * payload;
    const drag = 1.65 * v * v;
    const climb = 9.81 * (2.4 + payload) * Math.max(0, st.vz || 0);
    const windPenalty = 6.5 * (st.wind || 0) * (0.6 + v / 14);
    return hover + drag + climb + windPenalty + 22;
  }

  function estimateMission(m) {
    const vzUp = 2.4, vzDn = 1.8;
    const T = { total: 0 }, E = { total: 0 };
    const add = (sec, p) => { T.total += sec; E.total += sec * p; };
    const P = (speed, vz, onboard) => power({ speed, vz, payload: m.payload, wind: m.wind, onboard });

    add(m.cruiseAlt / vzUp, P(0, vzUp, true));                               // ① 垂直起飞爬升
    add(m.outLen / m.speed + 2.5, P(m.speed, 0, true));                      // ② 去程巡航(含加减速冗余)
    add(Math.max(0, m.cruiseAlt - m.dropAlt) / vzDn, P(0, -vzDn, true));    // ③ 下降至投送高度
    add(3.0, P(0, 0, true));                                                 // ④ 悬停投放
    add(Math.max(0, m.cruiseAlt - m.dropAlt) / vzUp, P(0, vzUp, false));    // ⑤ 爬升回巡航高度
    add(m.retLen / m.speed + 2.5, P(m.speed, 0, false));                     // ⑥ 返航巡航
    add(m.cruiseAlt / vzDn, P(0, -vzDn, false));                             // ⑦ 垂直降落

    return {
      seconds: T.total,
      energyJ: E.total,
      energyPct: Math.min(100, (E.total / BATTERY_J) * 100),
      batteryJ: BATTERY_J
    };
  }

  /* ---------------- 坐标换算 ---------------- */
  function toLatLon(x, y) {
    const lat = WORLD.origin.lat + y / 110540;
    const lon = WORLD.origin.lon + x / (111320 * Math.cos((WORLD.origin.lat * Math.PI) / 180));
    return { lat: lat, lon: lon };
  }

  /* ---------------- 导出 ---------------- */
  global.Planner = {
    WORLD, BATTERY_WH, BATTERY_J, FULL_MAH,
    clamp, dist, polyLength, clonePoints,
    obstacleBlocks, pointInAnyObstacle, buildGrid, pointInPolyXY, distPointSegXY,
    plan, power, estimateMission, toLatLon, smoothPath, lineClear, countTurns
  };
})(typeof window !== 'undefined' ? window : globalThis);
