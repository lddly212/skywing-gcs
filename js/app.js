/* ============================================================
 * 雁航 SkyWing GCS — 地面站交互、地图渲染与遥测 (app.js)
 * 依赖: planner.js (Planner) · sim.js (Simulation)
 * ============================================================ */
(function () {
  'use strict';

  const P = window.Planner;
  const Sim = window.Simulation;
  const WORLD = P.WORLD;
  const DEG = Math.PI / 180;

  const $ = (id) => document.getElementById(id);
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const r1 = (v) => Math.round(v * 10) / 10;
  const round5 = (v) => Math.round(v / 5) * 5;

  const MONO = '"Cascadia Mono","JetBrains Mono",Consolas,"Courier New",monospace';
  const SANS = '"Segoe UI","Microsoft YaHei","PingFang SC",sans-serif';

  /* ============================================================
   * 1. 预设场景
   * ============================================================ */
  const PRESETS = {
    campus: {
      desc: '西南门起降点 → 东北宿舍区，单票 1.5 kg 快递。航线需绕开教学楼、图书馆与体育馆一侧，从东环路进场投送。',
      home: { x: 105, y: 700 }, drop: { x: 1085, y: 150 },
      params: { cruiseAlt: 60, dropAlt: 12, speed: 9, margin: 12, payload: 1.5, wind: 2.4, windDir: 135, algo: 'astar' },
      obstacles: [
        { type: 'rect', x: 360, y: 320, w: 150, h: 130, name: '图书馆', short: '图书馆' },
        { type: 'rect', x: 150, y: 230, w: 110, h: 160, name: '教学楼 A 座', short: '教学楼A' },
        { type: 'rect', x: 590, y: 150, w: 140, h: 110, name: '教学楼 B 座', short: '教学楼B' },
        { type: 'rect', x: 630, y: 500, w: 190, h: 140, name: '体育馆', short: '体育馆' },
        { type: 'rect', x: 930, y: 480, w: 150, h: 130, name: '实验楼', short: '实验楼' },
        { type: 'circle', cx: 520, cy: 620, r: 45, name: '塔吊施工区（禁飞）', short: '塔吊' },
        { type: 'circle', cx: 870, cy: 330, r: 50, name: '高压配电房（禁飞）', short: '配电房' }
      ],
      threat: { type: 'circle', cx: 470, cy: 748, r: 46, name: '移动禁飞区（巡检无人机）', short: '移动威胁', moving: true, vx: 22, vy: 0, minX: 430, maxX: 880, minY: 748, maxY: 748 },
      decor: {
        roads: [
          { x1: 0, y1: 792, x2: 1200, y2: 792, w: 22 },
          { x1: 1130, y1: 0, x2: 1130, y2: 860, w: 18 },
          { x1: 660, y1: 26, x2: 1200, y2: 26, w: 14 },
          { x1: 40, y1: 700, x2: 1200, y2: 700, w: 10 }
        ],
        greens: [
          { x: 268, y: 706, w: 232, h: 66, r: 20, label: '中心花园' },
          { x: 36, y: 470, w: 86, h: 170, r: 18 }
        ],
        water: [{ x: 36, y: 300, w: 78, h: 130, r: 30, label: '镜湖' }]
      }
    },

    cross: {
      desc: '校医院停机坪 → 东区实验楼，1.2 kg 应急血液样本。航线穿越两栋实验楼之间的连廊通道，并绕行人工湖与塔吊。',
      home: { x: 130, y: 160 }, drop: { x: 1060, y: 700 },
      params: { cruiseAlt: 70, dropAlt: 10, speed: 10, margin: 12, payload: 1.2, wind: 3.0, windDir: 90, algo: 'astar' },
      obstacles: [
        { type: 'rect', x: 380, y: 60, w: 340, h: 210, name: '实验楼群 A 区', short: '实验楼A区' },
        { type: 'rect', x: 380, y: 420, w: 340, h: 220, name: '实验楼群 B 区', short: '实验楼B区' },
        { type: 'circle', cx: 900, cy: 400, r: 100, name: '人工湖（禁飞）', short: '人工湖' },
        { type: 'circle', cx: 250, cy: 470, r: 48, name: '塔吊施工区（禁飞）', short: '塔吊' },
        { type: 'rect', x: 930, y: 110, w: 130, h: 150, name: '学生公寓', short: '学生公寓' }
      ],
      threat: { type: 'circle', cx: 560, cy: 345, r: 38, name: '移动禁飞区（巡检无人机）', short: '移动威胁', moving: true, vx: 24, vy: 0, minX: 560, maxX: 740, minY: 345, maxY: 345 },
      decor: {
        roads: [
          { x1: 340, y1: 345, x2: 760, y2: 345, w: 22 },
          { x1: 0, y1: 812, x2: 1200, y2: 812, w: 20 },
          { x1: 1148, y1: 0, x2: 1148, y2: 860, w: 18 },
          { x1: 40, y1: 90, x2: 1200, y2: 90, w: 10 }
        ],
        greens: [
          { x: 40, y: 250, w: 90, h: 110, r: 18 },
          { x: 760, y: 730, w: 80, h: 70, r: 16, label: '绿地' }
        ],
        water: [{ x: 800, y: 300, w: 200, h: 200, r: 100, label: '明湖' }]
      }
    },

    dynamic: {
      desc: '动态威胁演练：巡检无人机在中央空域往返巡逻，航线被侵入时地面站将在飞行中实时重规划当前航段。',
      home: { x: 100, y: 720 }, drop: { x: 1090, y: 140 },
      params: { cruiseAlt: 65, dropAlt: 12, speed: 9, margin: 12, payload: 1.5, wind: 2.8, windDir: 160, algo: 'astar', dynamic: true },
      obstacles: [
        { type: 'rect', x: 320, y: 250, w: 140, h: 120, name: '图书馆', short: '图书馆' },
        { type: 'rect', x: 560, y: 560, w: 180, h: 130, name: '体育馆', short: '体育馆' },
        { type: 'rect', x: 900, y: 200, w: 130, h: 100, name: '教学楼 C 座', short: '教学楼C' }
      ],
      threat: { type: 'circle', cx: 600, cy: 400, r: 52, name: '移动禁飞区（巡检无人机）', short: '移动威胁', moving: true, vx: 22, vy: 14, minX: 530, maxX: 820, minY: 320, maxY: 490 },
      decor: {
        roads: [
          { x1: 0, y1: 800, x2: 1200, y2: 800, w: 22 },
          { x1: 1136, y1: 0, x2: 1136, y2: 860, w: 18 },
          { x1: 560, y1: 40, x2: 1200, y2: 40, w: 12 }
        ],
        greens: [
          { x: 790, y: 640, w: 210, h: 110, r: 22, label: '中心草坪' },
          { x: 40, y: 420, w: 110, h: 120, r: 18 }
        ],
        water: [{ x: 470, y: 330, w: 80, h: 110, r: 26, label: '荷花池' }]
      }
    }
  };

  /* ============================================================
   * 2. 全局状态
   * ============================================================ */
  let uid = 0;
  const nextId = () => 'ob' + (++uid);

  const state = {
    presetId: 'campus',
    decor: null,
    obstacles: [],
    threatTemplate: null,
    home: { x: 105, y: 700 },
    drop: { x: 1085, y: 150 },
    params: { cruiseAlt: 60, dropAlt: 12, speed: 9, margin: 12, payload: 1.5, wind: 2.4, windDir: 135, algo: 'astar' },
    mission: null,
    view: { zoom: 1, px: 0, py: 0 },
    tool: 'select',
    selectedId: null,
    drag: null,
    pan: null,
    hover: null,
    timeScale: 1,
    layers: { grid: true, margin: false, trail: true, labels: true },
    cache: { key: '', diff: null }
  };

  /* ============================================================
   * 3. 工具函数
   * ============================================================ */
  function simClock(t) {
    const s = Math.floor(9 * 3600 + 41 * 60 + Math.max(0, t));
    const h = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60, ss = s % 60;
    return [h, m, ss].map((v) => String(v).padStart(2, '0')).join(':');
  }
  function fmtDur(sec) {
    sec = Math.max(0, sec);
    let m = Math.floor(sec / 60), s = Math.round(sec % 60);
    if (s === 60) { m++; s = 0; }
    return m + ':' + String(s).padStart(2, '0');
  }
  function isLocked() {
    return sim.running && sim.phase !== 'DONE' && sim.phase !== 'FORCED_LAND';
  }
  function markCustom() {
    if (state.presetId !== 'custom') {
      state.presetId = 'custom';
      $('presetSel').value = 'custom';
      $('presetDesc').textContent = '自定义布局：已手动调整参数或障碍，航线随参数实时重规划。';
    }
  }

  /* ============================================================
   * 4. 提示与日志
   * ============================================================ */
  let toastTimer = null;
  function toast(msg, warn) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.toggle('warn', !!warn);
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
  }

  let lastLogKey = '';
  function logLine(type, text, t) {
    const key = type + '|' + text;
    if (type === 'mav' && key === lastLogKey) return;   // 去重连续相同报文
    lastLogKey = key;
    const list = $('logList');
    const row = document.createElement('div');
    row.className = 'log-row ' + type;
    const tt = document.createElement('span');
    tt.className = 'log-t';
    tt.textContent = simClock(typeof t === 'number' ? t : sim.t);
    const mm = document.createElement('span');
    mm.className = 'log-m';
    mm.textContent = text;
    row.appendChild(tt); row.appendChild(mm);
    list.appendChild(row);
    while (list.children.length > 160) list.removeChild(list.firstChild);
    list.scrollTop = list.scrollHeight;
  }

  /* ============================================================
   * 5. 仿真实例
   * ============================================================ */
  const sim = new Sim({
    onEvent: (type, text, t) => logLine(type, text, t),
    onFinish: (phase) => {
      if (phase === 'DONE') toast('任务完成：物资已送达并安全返航');
      else toast('电量耗尽，无人机已执行原地迫降', true);
    }
  });

  /* ============================================================
   * 6. 规划与任务生成
   * ============================================================ */
  let planTimer = null;
  function schedulePlan(delay, quiet) {
    clearTimeout(planTimer);
    planTimer = setTimeout(() => planMission({ quiet: quiet !== false }), delay == null ? 120 : delay);
  }

  function planMission(opts) {
    opts = opts || {};
    const pr = state.params;
    const common = {
      obstacles: state.obstacles,
      margin: pr.margin,
      cell: WORLD.cell,
      heuristic: pr.algo !== 'dijkstra',
      smooth: pr.algo !== 'astar_raw'
    };
    const out = P.plan(Object.assign({ start: state.home, goal: state.drop }, common));
    const ret = P.plan(Object.assign({ start: state.drop, goal: state.home }, common));
    const badge = $('planBadge');

    invalidateMarginCache();

    if (!out.ok || !ret.ok) {
      state.mission = null;
      sim.clear();
      badge.className = 'pill err'; badge.textContent = '不可达';
      ['stDist', 'stTime', 'stEnergy', 'stWps', 'stExpanded', 'stMs'].forEach((id) => { $(id).textContent = '--'; });
      renderWps();
      if (!opts.quiet) {
        logLine('danger', '航线规划失败：起终点被障碍完全阻断，请调整障碍或起终点');
        toast('无法规划航线：请移动起终点或减少障碍', true);
      }
      updateControls();
      return false;
    }

    const outLen = out.stats.length, retLen = ret.stats.length;
    const est = P.estimateMission({
      outLen: outLen, retLen: retLen, cruiseAlt: pr.cruiseAlt, dropAlt: pr.dropAlt,
      speed: pr.speed, payload: pr.payload, wind: pr.wind
    });

    const mission = {
      home: { x: state.home.x, y: state.home.y },
      drop: { x: state.drop.x, y: state.drop.y },
      outPath: out.points, retPath: ret.points,
      cruiseAlt: pr.cruiseAlt, dropAlt: pr.dropAlt, speed: pr.speed, payload: pr.payload,
      wind: pr.wind, windDir: pr.windDir, margin: pr.margin,
      stats: {
        outLen, retLen, totalLen: outLen + retLen,
        expanded: out.stats.expanded + ret.stats.expanded,
        ms: out.stats.ms + ret.stats.ms,
        est
      }
    };
    state.mission = mission;

    // 旧路径预告（用于日志）
    sim.load(mission, state.obstacles);

    badge.className = 'pill ok'; badge.textContent = '已规划';
    $('stDist').textContent = Math.round(mission.stats.totalLen) + ' m';
    $('stTime').textContent = fmtDur(est.seconds);
    $('stEnergy').textContent = est.energyPct.toFixed(1) + ' %';
    $('stWps').textContent = String(sim.wps.length);
    $('stExpanded').textContent = String(mission.stats.expanded);
    $('stMs').textContent = mission.stats.ms.toFixed(1) + ' ms';
    $('coordHome').textContent = `E ${state.home.x} · N ${state.home.y}`;
    $('coordDrop').textContent = `E ${state.drop.x} · N ${state.drop.y}`;

    if (!opts.quiet) {
      logLine('mav', `MISSION_PLANNED legs=2 wps=${sim.wps.length} dist=${Math.round(mission.stats.totalLen)}m est=${fmtDur(est.seconds)}`);
    }
    renderWps();
    updateControls();
    if (!opts.quiet && !opts.silent) {
      toast(`航线已更新 · 往返 ${Math.round(mission.stats.totalLen)} m · ${sim.wps.length} 个航点`);
    }
    return true;
  }

  /* ============================================================
   * 7. 场景 / 控制面板同步
   * ============================================================ */
  const SLIDERS = [
    { id: 'pAlt', key: 'cruiseAlt', out: 'oAlt', txt: (v) => v + ' m' },
    { id: 'pDropAlt', key: 'dropAlt', out: 'oDropAlt', txt: (v) => v + ' m' },
    { id: 'pSpeed', key: 'speed', out: 'oSpeed', txt: (v) => Number(v).toFixed(1) + ' m/s' },
    { id: 'pMargin', key: 'margin', out: 'oMargin', txt: (v) => v + ' m' },
    { id: 'pPayload', key: 'payload', out: 'oPayload', txt: (v) => Number(v).toFixed(1) + ' kg' },
    { id: 'pWind', key: 'wind', out: 'oWind', txt: (v) => Number(v).toFixed(1) + ' m/s' }
  ];

  function setSliderFill(el) {
    const min = +el.min, max = +el.max, v = +el.value;
    el.style.setProperty('--fill', (((v - min) / (max - min)) * 100).toFixed(1) + '%');
  }

  function syncControls() {
    const pr = state.params;
    for (const s of SLIDERS) {
      const el = $(s.id);
      el.value = pr[s.key];
      $(s.out).textContent = s.txt(pr[s.key]);
      setSliderFill(el);
    }
    $('pAlgo').value = pr.algo;
    $('pWindDir').value = String(pr.windDir);
    $('pDynamic').checked = state.obstacles.some((o) => o.moving);
    $('presetSel').value = state.presetId;
  }

  function ensureThreat(on) {
    const idx = state.obstacles.findIndex((o) => o.moving);
    if (on) {
      if (idx < 0 && state.threatTemplate) {
        state.obstacles.push(Object.assign({ id: nextId() }, state.threatTemplate));
      }
    } else if (idx >= 0) {
      state.obstacles.splice(idx, 1);
      if (state.selectedId && !state.obstacles.some((o) => o.id === state.selectedId)) state.selectedId = null;
    }
  }

  function loadPreset(id) {
    const pre = PRESETS[id];
    if (!pre) return;
    state.presetId = id;
    state.decor = pre.decor;
    state.obstacles = pre.obstacles.map((o) => Object.assign({ id: nextId() }, o));
    state.threatTemplate = pre.threat ? Object.assign({}, pre.threat) : null;
    if (pre.params && pre.params.dynamic) {
      if (!state.obstacles.some((o) => o.moving) && state.threatTemplate) {
        state.obstacles.push(Object.assign({ id: nextId() }, state.threatTemplate));
      }
    }
    state.home = { x: pre.home.x, y: pre.home.y };
    state.drop = { x: pre.drop.x, y: pre.drop.y };
    Object.assign(state.params, pre.params);
    state.view = { zoom: 1, px: 0, py: 0 };
    state.selectedId = null;
    state.drag = null;
    $('presetSel').value = id;
    $('presetDesc').textContent = pre.desc;
    syncControls();
    renderObstacles();
    planMission({ quiet: true });
    logLine('mav', `WORLD_LOADED preset=${id} obstacles=${state.obstacles.length}`);
  }

  function bindPanel() {
    $('presetSel').addEventListener('change', (e) => {
      const v = e.target.value;
      if (v === 'custom') {
        state.presetId = 'custom';
        $('presetDesc').textContent = '自定义布局：直接在地图上编辑起降点、投送点与障碍，航线随参数实时重规划。';
        logLine('info', '已切换为自定义布局，当前场景保持不变');
        return;
      }
      if (isLocked()) { e.target.value = state.presetId; toast('任务运行中，请先重置后再切换场景', true); return; }
      loadPreset(v);
      const names = { campus: '校园快递投送', cross: '跨区急送', dynamic: '动态威胁演练' };
      toast('已加载场景：' + (names[v] || v));
    });

    for (const s of SLIDERS) {
      const el = $(s.id);
      el.addEventListener('input', () => {
        state.params[s.key] = +el.value;
        $(s.out).textContent = s.txt(+el.value);
        setSliderFill(el);
        markCustom();
        schedulePlan(s.key === 'wind' ? 90 : 70, true);
      });
    }

    $('pAlgo').addEventListener('change', (e) => {
      state.params.algo = e.target.value;
      markCustom();
      planMission({ quiet: true });
      const names = { astar: 'A* + 视线平滑', astar_raw: 'A* 原始折线', dijkstra: 'Dijkstra + 视线平滑' };
      toast('规划算法：' + names[state.params.algo]);
    });

    $('pWindDir').addEventListener('change', (e) => {
      state.params.windDir = +e.target.value;
      markCustom();
      schedulePlan(0, true);
    });

    $('pDynamic').addEventListener('change', (e) => {
      ensureThreat(e.target.checked);
      markCustom();
      renderObstacles();
      planMission({ quiet: true });
      toast(e.target.checked ? '已加入动态威胁区：飞行中将触发在线重规划' : '已移除动态威胁区');
    });

    $('btnPlan').addEventListener('click', () => {
      if (isLocked()) return;
      planMission({});
    });

    $('btnClearLog').addEventListener('click', () => {
      $('logList').innerHTML = '';
      lastLogKey = '';
    });

    $('btnExportJson').addEventListener('click', exportJson);
    $('btnExportWpl').addEventListener('click', exportWpl);

    const seg = $('speedSeg');
    seg.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-speed]');
      if (!b) return;
      state.timeScale = +b.dataset.speed;
      Array.prototype.forEach.call(seg.children, (c) => c.classList.toggle('on', c === b));
    });
  }

  /* ============================================================
   * 8. 运行控制
   * ============================================================ */
  function resetMission() {
    if (!state.mission) return;
    sim.load(state.mission, state.obstacles);
    $('logList').innerHTML = '';
    lastLogKey = '';
    logLine('info', '任务已重置：无人机回到起飞点，遥测归零');
    updateControls();
    renderWps();
  }
  function toggleRun() {
    if (!state.mission) return;
    const terminal = sim.phase === 'DONE' || sim.phase === 'FORCED_LAND';
    if (!sim.running) {
      if (terminal) sim.load(state.mission, state.obstacles);
      $('logList').innerHTML = '';
      lastLogKey = '';
      sim.start();
      updateControls();
      return;
    }
    if (terminal) return;
    sim.setPaused(!sim.paused);
    updateControls();
  }

  function updateControls() {
    const phase = sim.phase, running = sim.running;
    const terminal = phase === 'DONE' || phase === 'FORCED_LAND';
    const lock = running && !terminal;

    const startBtn = $('btnStart');
    startBtn.disabled = !state.mission || lock;
    startBtn.querySelector('span').textContent = terminal ? '再次飞行' : '开始任务';

    $('btnPause').disabled = !lock;
    $('btnPauseTxt').textContent = sim.paused ? '继续' : '暂停';
    $('icoPause').innerHTML = sim.paused
      ? '<path d="M5 3 L12.5 8 L5 13 Z" fill="currentColor"/>'
      : '<rect x="4" y="3.2" width="2.6" height="9.6" rx=".8" fill="currentColor"/><rect x="9.4" y="3.2" width="2.6" height="9.6" rx=".8" fill="currentColor"/>';

    $('btnRth').disabled = !lock || phase === 'RETURN' || phase === 'LAND';

    ['presetSel', 'pAlt', 'pDropAlt', 'pSpeed', 'pMargin', 'pPayload', 'pAlgo', 'pWind', 'pWindDir', 'pDynamic', 'btnPlan'].forEach((id) => {
      const el = $(id);
      if (el) el.disabled = lock;
    });
    $('tools').classList.toggle('locked', lock);
  }

  function bindRunButtons() {
    $('btnStart').addEventListener('click', toggleRun);
    $('btnPause').addEventListener('click', () => {
      if (!sim.running) return;
      sim.setPaused(!sim.paused);
      updateControls();
    });
    $('btnRth').addEventListener('click', () => { sim.rth(); updateControls(); });
    $('btnReset').addEventListener('click', resetMission);
  }

  /* ============================================================
   * 9. 障碍物列表 / 航点列表
   * ============================================================ */
  function renderObstacles() {
    const list = $('obsList');
    $('obsCount').textContent = state.obstacles.length + ' 个';
    if (!state.obstacles.length) {
      list.innerHTML = '<li class="empty">暂无手动障碍，可在地图上绘制</li>';
      return;
    }
    const frag = document.createDocumentFragment();
    for (const o of state.obstacles) {
      const li = document.createElement('li');
      li.dataset.id = o.id;
      if (o.id === state.selectedId) li.classList.add('sel');
      const size = o.type === 'rect'
        ? Math.round(o.w) + '×' + Math.round(o.h) + ' m'
        : (o.moving ? '移动 · ' : '') + 'r ' + Math.round(o.r) + ' m';
      li.innerHTML = '<span class="obs-ico ' + o.type + '"></span>' +
        '<span class="obs-name"></span>' +
        '<span class="obs-meta">' + size + '</span>' +
        '<button class="obs-del" title="删除">×</button>';
      li.querySelector('.obs-name').textContent = o.moving ? o.name + '（动态）' : o.name;
      li.addEventListener('click', (e) => {
        if (e.target.closest('.obs-del')) {
          e.stopPropagation();
          if (isLocked()) { toast('任务运行中，请先重置后再编辑', true); return; }
          removeObstacle(o.id);
          return;
        }
        state.selectedId = o.id;
        renderObstacles();
        if (o.moving) toast('动态威胁区会沿巡逻路线移动，飞行中触发在线重规划');
      });
      frag.appendChild(li);
    }
    list.innerHTML = '';
    list.appendChild(frag);
  }

  function removeObstacle(id) {
    state.obstacles = state.obstacles.filter((o) => o.id !== id);
    if (state.selectedId === id) state.selectedId = null;
    markCustom();
    renderObstacles();
    planMission({ quiet: true });
    toast('已删除障碍物，航线已重新规划');
  }

  function addObstacle(o) {
    o.id = nextId();
    state.obstacles.push(o);
    state.selectedId = o.id;
    markCustom();
    renderObstacles();
    planMission({ quiet: true });
    toast('已添加「' + o.name + '」，航线已重新规划');
  }

  function renderWps() {
    const list = $('wpList');
    if (!sim.wps.length) {
      list.innerHTML = '<li class="empty">尚未规划航线</li>';
      $('wpCount').textContent = '0 个航点';
      return;
    }
    const frag = document.createDocumentFragment();
    for (const w of sim.wps) {
      const li = document.createElement('li');
      li.className = 'wp ' + w.status;
      li.dataset.kind = w.kind;
      li.dataset.id = w.id;
      if (w.id === sim.activeWpId) li.classList.add('active');
      const stTxt = w.status === 'pending' ? '待执行' : w.status === 'active' ? '执行中' : w.status === 'done' ? '已完成' : '已跳过';
      const n = document.createElement('span'); n.className = 'n'; n.textContent = w.idx;
      const main = document.createElement('div'); main.className = 'main';
      const name = document.createElement('div'); name.className = 'name';
      name.textContent = w.label;
      const em = document.createElement('em'); em.textContent = 'WP' + w.idx;
      name.appendChild(em);
      const act = document.createElement('div'); act.className = 'act';
      act.textContent = w.action + ' · ' + Math.round(w.alt) + ' m';
      main.appendChild(name); main.appendChild(act);
      const st = document.createElement('span'); st.className = 'st'; st.textContent = stTxt;
      li.appendChild(n); li.appendChild(main); li.appendChild(st);
      frag.appendChild(li);
    }
    list.innerHTML = '';
    list.appendChild(frag);
    $('wpCount').textContent = sim.wps.length + ' 个航点' + (sim.replans ? ' · 重规划 ' + sim.replans + ' 次' : '');
    const activeEl = list.querySelector('.wp.active');
    if (activeEl) {
      const top = activeEl.offsetTop, bottom = top + activeEl.offsetHeight;
      if (top < list.scrollTop || bottom > list.scrollTop + list.clientHeight) {
        list.scrollTop = top - list.clientHeight / 2 + activeEl.offsetHeight / 2;
      }
    }
  }

  /* ============================================================
   * 10. Canvas 与视图变换
   * ============================================================ */
  const canvas = $('map');
  const ctx = canvas.getContext('2d');
  let CW = 0, CH = 0, DPR = 1;

  function resizeCanvas() {
    DPR = Math.min(2, window.devicePixelRatio || 1);
    CW = canvas.clientWidth; CH = canvas.clientHeight;
    canvas.width = Math.max(1, Math.round(CW * DPR));
    canvas.height = Math.max(1, Math.round(CH * DPR));
  }

  // 世界坐标: x 向东(米), y 向北(米); 屏幕向上为北
  function viewMetrics() {
    const base = Math.min(CW / WORLD.w, CH / WORLD.h) * 0.94;
    const scale = base * state.view.zoom;
    const tx = CW / 2 - (WORLD.w / 2 + state.view.px) * scale;
    const ty = CH / 2 - (WORLD.h / 2 + state.view.py) * scale;
    return { scale, tx, ty };
  }
  function w2s(v, x, y) { return [v.tx + x * v.scale, v.ty + (WORLD.h - y) * v.scale]; }
  function s2w(v, sx, sy) { return { x: (sx - v.tx) / v.scale, y: WORLD.h - (sy - v.ty) / v.scale }; }

  function zoomAt(sx, sy, factor) {
    const v = viewMetrics();
    const w = s2w(v, sx, sy);
    const nz = clamp(state.view.zoom * factor, 0.65, 3.4);
    state.view.zoom = nz;
    const base = Math.min(CW / WORLD.w, CH / WORLD.h) * 0.94;
    const scale = base * nz;
    const tx = sx - w.x * scale;
    const ty = sy - (WORLD.h - w.y) * scale;
    state.view.px = (CW / 2 - tx) / scale - WORLD.w / 2;
    state.view.py = (CH / 2 - ty) / scale - WORLD.h / 2;
  }

  /* ============================================================
   * 11. 地图绘制
   * ============================================================ */
  function rr(c, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    c.beginPath();
    c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r);
    c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r);
    c.arcTo(x, y, x + w, y, r);
    c.closePath();
  }

  function drawLabel(c, x, y, text, color, font, bg) {
    c.save();
    c.font = font;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    const w = c.measureText(text).width + 10;
    if (bg !== false) { rr(c, x - w / 2, y - 8, w, 16, 5); c.fillStyle = 'rgba(6,12,22,0.46)'; c.fill(); }
    c.fillStyle = color;
    c.fillText(text, x, y + 0.5);
    c.restore();
  }

  function drawTag(c, x, y, text, color, bg, border) {
    c.save();
    c.font = '600 10px ' + MONO;
    const w = c.measureText(text).width + 14;
    rr(c, x - w / 2, y - 9, w, 18, 9);
    c.fillStyle = bg; c.fill();
    c.strokeStyle = border; c.lineWidth = 1; c.stroke();
    c.fillStyle = color; c.textAlign = 'center'; c.textBaseline = 'middle';
    c.fillText(text, x, y + 0.5);
    c.restore();
  }

  function drawDecor(c, v) {
    const d = state.decor;
    if (!d) return;
    c.save();
    if (d.greens) {
      for (const g of d.greens) {
        const [x, y] = w2s(v, g.x, g.y + g.h);
        c.fillStyle = 'rgba(56,165,125,0.075)';
        c.strokeStyle = 'rgba(84,195,155,0.15)';
        c.lineWidth = 1;
        rr(c, x, y, g.w * v.scale, g.h * v.scale, (g.r || 14) * v.scale);
        c.fill(); c.stroke();
        if (g.label) {
          const [lx, ly] = w2s(v, g.x + g.w / 2, g.y + g.h / 2);
          drawLabel(c, lx, ly, g.label, 'rgba(124,205,175,0.5)', '600 10px ' + SANS, false);
        }
      }
    }
    if (d.water) {
      for (const wt of d.water) {
        const [x, y] = w2s(v, wt.x, wt.y + wt.h);
        c.fillStyle = 'rgba(50,132,215,0.13)';
        c.strokeStyle = 'rgba(92,172,242,0.22)';
        c.lineWidth = 1;
        rr(c, x, y, wt.w * v.scale, wt.h * v.scale, (wt.r || 16) * v.scale);
        c.fill(); c.stroke();
        if (wt.label) {
          const [lx, ly] = w2s(v, wt.x + wt.w / 2, wt.y + wt.h / 2);
          drawLabel(c, lx, ly, wt.label, 'rgba(130,192,246,0.55)', '600 10px ' + SANS, false);
        }
      }
    }
    if (d.roads) {
      for (const rd of d.roads) {
        const [x1, y1] = w2s(v, rd.x1, rd.y1);
        const [x2, y2] = w2s(v, rd.x2, rd.y2);
        c.lineCap = 'round';
        c.strokeStyle = 'rgba(30,54,86,0.85)';
        c.lineWidth = Math.max(3, rd.w * v.scale);
        c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.stroke();
        c.strokeStyle = 'rgba(150,190,235,0.10)';
        c.lineWidth = 1;
        c.setLineDash([7, 9]);
        c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.stroke();
        c.setLineDash([]);
      }
    }
    c.restore();
  }

  function drawGrid(c, v) {
    const y0 = v.ty, y1 = v.ty + WORLD.h * v.scale;
    const x0 = v.tx, x1 = v.tx + WORLD.w * v.scale;
    c.save();
    for (let x = 0; x <= WORLD.w; x += 50) {
      const sx = Math.round(v.tx + x * v.scale) + 0.5;
      c.strokeStyle = x % 100 === 0 ? 'rgba(120,165,225,0.075)' : 'rgba(120,165,225,0.032)';
      c.lineWidth = 1;
      c.beginPath(); c.moveTo(sx, y0); c.lineTo(sx, y1); c.stroke();
    }
    for (let y = 0; y <= WORLD.h; y += 50) {
      const sy = Math.round(v.ty + (WORLD.h - y) * v.scale) + 0.5;
      c.strokeStyle = y % 100 === 0 ? 'rgba(120,165,225,0.075)' : 'rgba(120,165,225,0.032)';
      c.lineWidth = 1;
      c.beginPath(); c.moveTo(x0, sy); c.lineTo(x1, sy); c.stroke();
    }
    // 坐标标注
    c.font = '9px ' + MONO;
    c.fillStyle = 'rgba(140,170,212,0.5)';
    c.textBaseline = 'top';
    for (let x = 200; x < WORLD.w; x += 200) {
      const sx = v.tx + x * v.scale;
      c.textAlign = 'left';
      c.fillText('E ' + x, sx + 3, y0 + 4);
    }
    for (let y = 200; y < WORLD.h; y += 200) {
      const sy = v.ty + (WORLD.h - y) * v.scale;
      c.textAlign = 'left';
      c.fillText('N ' + y, x0 + 4, sy + 3);
    }
    c.restore();
  }

  /* ---------- 安全裕度图层 (缓存) ---------- */
  function invalidateMarginCache() { state.cache.key = ''; state.cache.diff = null; }

  function getMarginDiff() {
    const key = state.params.margin + '|' + state.obstacles.map((o) => o.id + (o.moving ? Math.round(o.cx) + ',' + Math.round(o.cy) : '')).join(';');
    if (state.cache.key === key && state.cache.diff) return state.cache;
    const g0 = P.buildGrid(state.obstacles, 0, WORLD.cell);
    const g1 = P.buildGrid(state.obstacles, state.params.margin, WORLD.cell);
    const diff = new Uint8Array(g1.blocked.length);
    for (let i = 0; i < diff.length; i++) diff[i] = (g1.blocked[i] && !g0.blocked[i]) ? 1 : 0;
    state.cache = { key: key, diff: diff, cols: g1.cols, cell: g1.cell };
    return state.cache;
  }

  function drawMargin(c, v) {
    const m = getMarginDiff();
    const cell = m.cell, cols = m.cols;
    const sz = cell * v.scale;
    c.save();
    c.fillStyle = 'rgba(255,110,130,0.085)';
    for (let i = 0; i < m.diff.length; i++) {
      if (!m.diff[i]) continue;
      const cx = (i % cols) * cell, cy = ((i / cols) | 0) * cell;
      const sx = v.tx + cx * v.scale, sy = v.ty + (WORLD.h - cy - cell) * v.scale;
      c.fillRect(sx, sy, sz + 0.4, sz + 0.4);
    }
    c.restore();
  }

  /* ---------- 障碍物 ---------- */
  function drawObstacles(c, v, now) {
    for (const o of state.obstacles) {
      const sel = o.id === state.selectedId;
      if (o.type === 'rect') {
        const [x, y] = w2s(v, o.x, o.y + o.h);
        const w = o.w * v.scale, h = o.h * v.scale;
        const rad = Math.min(6, w / 4, h / 4);
        c.save();
        if (sel) { c.shadowColor = 'rgba(79,216,255,0.6)'; c.shadowBlur = 14; }
        const g = c.createLinearGradient(x, y, x, y + h);
        g.addColorStop(0, '#263f61'); g.addColorStop(1, '#172a44');
        rr(c, x, y, w, h, rad);
        c.fillStyle = g; c.fill();
        c.restore();
        rr(c, x, y, w, h, rad);
        c.strokeStyle = sel ? '#6fe4ff' : 'rgba(122,170,232,0.44)';
        c.lineWidth = sel ? 1.6 : 1;
        c.stroke();
        if (w > 24 && h > 20) {
          rr(c, x + 4, y + 4, w - 8, h - 8, Math.max(2, rad - 2));
          c.strokeStyle = 'rgba(155,198,255,0.10)';
          c.lineWidth = 1;
          c.stroke();
        }
        drawLabel(c, x + w / 2, y + h / 2, o.short || o.name, sel ? '#d9f8ff' : 'rgba(214,229,247,0.86)', '600 11px ' + SANS);
      } else {
        drawCircleHazard(c, v, o, now, sel);
      }
    }
  }

  function drawCircleHazard(c, v, o, now, sel) {
    const [cx, cy] = w2s(v, o.cx, o.cy);
    const R = Math.max(4, o.r * v.scale);
    const moving = !!o.moving;
    c.save();
    const g = c.createRadialGradient(cx, cy, R * 0.1, cx, cy, R);
    g.addColorStop(0, moving ? 'rgba(255,98,116,0.22)' : 'rgba(255,98,116,0.15)');
    g.addColorStop(1, 'rgba(255,98,116,0.04)');
    c.beginPath(); c.arc(cx, cy, R, 0, Math.PI * 2);
    c.fillStyle = g; c.fill();

    // 斜线填充
    c.save();
    c.beginPath(); c.arc(cx, cy, R, 0, Math.PI * 2); c.clip();
    c.strokeStyle = 'rgba(255,110,125,0.10)';
    c.lineWidth = 1;
    for (let d = -R * 2; d < R * 2; d += 9) {
      c.beginPath(); c.moveTo(cx + d - R, cy - R); c.lineTo(cx + d + R, cy + R); c.stroke();
    }
    c.restore();

    // 外环
    c.beginPath(); c.arc(cx, cy, R, 0, Math.PI * 2);
    c.strokeStyle = moving ? 'rgba(255,118,134,0.95)' : (sel ? '#ffa3b0' : 'rgba(255,110,125,0.75)');
    c.lineWidth = (moving || sel) ? 1.8 : 1.3;
    c.setLineDash(moving ? [7, 5] : [4, 4]);
    if (moving) c.lineDashOffset = -now / 42;
    c.stroke();
    c.setLineDash([]);
    c.lineDashOffset = 0;

    // 内环
    c.beginPath(); c.arc(cx, cy, Math.max(2, R - 6), 0, Math.PI * 2);
    c.strokeStyle = 'rgba(255,110,125,0.22)';
    c.lineWidth = 1; c.stroke();

    if (moving) {
      const p = (now / 1500) % 1;
      c.beginPath(); c.arc(cx, cy, R + 4 + p * 14, 0, Math.PI * 2);
      c.strokeStyle = 'rgba(255,110,128,' + (0.5 * (1 - p)).toFixed(3) + ')';
      c.lineWidth = 1.5; c.stroke();
      c.fillStyle = 'rgba(255,150,162,0.92)';
      c.font = '700 11px ' + MONO;
      c.textAlign = 'center'; c.textBaseline = 'middle';
      c.fillText('!', cx, cy - 0.5);
    }

    const label = (o.short || o.name) + ' · ' + Math.round(o.r) + 'm';
    drawLabel(c, cx, cy + R + 12, label, moving ? 'rgba(255,186,196,0.95)' : 'rgba(255,170,182,0.8)', '600 10.5px ' + SANS);
    c.restore();
  }

  /* ---------- 航线 / 航迹 ---------- */
  function strokePath(c, v, pts) {
    c.beginPath();
    for (let i = 0; i < pts.length; i++) {
      const [x, y] = w2s(v, pts[i].x, pts[i].y);
      if (i === 0) c.moveTo(x, y); else c.lineTo(x, y);
    }
  }

  function drawRouteLine(c, v, pts, style, now) {
    if (!pts || pts.length < 2) return;
    c.save();
    c.lineJoin = 'round'; c.lineCap = 'round';
    // 外发光
    strokePath(c, v, pts);
    c.strokeStyle = style.glow; c.lineWidth = 8; c.globalAlpha = 0.2; c.stroke();
    c.globalAlpha = 1;
    // 主线
    strokePath(c, v, pts);
    c.strokeStyle = style.core; c.lineWidth = style.width;
    c.setLineDash(style.dash || []);
    c.stroke();
    c.setLineDash([]);
    // 流动光点
    strokePath(c, v, pts);
    c.strokeStyle = style.flow; c.lineWidth = style.width;
    c.globalAlpha = 0.95;
    c.setLineDash([1.6, 14]);
    c.lineDashOffset = -((now / 1000) * 34) % 15.6;
    c.stroke();
    c.setLineDash([]); c.lineDashOffset = 0; c.globalAlpha = 1;
    c.restore();
  }

  function drawRoute(c, v, now) {
    if (!state.mission || !sim.out || !sim.ret) return;
    const outPts = sim.out.path, retPts = sim.ret.path;
    drawRouteLine(c, v, outPts, { core: 'rgba(79,216,255,0.95)', glow: 'rgba(60,190,255,0.9)', flow: '#e6fbff', width: 2.4 }, now);
    drawRouteLine(c, v, retPts, { core: 'rgba(255,182,77,0.92)', glow: 'rgba(255,170,60,0.8)', flow: '#fff0d6', width: 2.2, dash: [9, 5] }, now);
  }

  function drawTrail(c, v) {
    const tr = sim.trail;
    if (!tr || tr.length < 2) return;
    c.save();
    c.lineJoin = 'round'; c.lineCap = 'round';
    strokePath(c, v, tr);
    c.strokeStyle = 'rgba(130,205,255,0.16)'; c.lineWidth = 5; c.stroke();
    strokePath(c, v, tr);
    c.strokeStyle = 'rgba(236,247,255,0.62)'; c.lineWidth = 1.5; c.stroke();
    c.restore();
  }

  /* ---------- 航点 / 起降点 / 投送点 ---------- */
  function drawWaypoints(c, v, now) {
    const showNum = state.layers.labels;
    for (const w of sim.wps) {
      if (w.kind === 'takeoff' || w.kind === 'land' || w.kind === 'delivery') continue;
      const [x, y] = w2s(v, w.x, w.y);
      if (w.status === 'skipped') {
        c.save();
        c.beginPath(); c.arc(x, y, 5, 0, Math.PI * 2);
        c.strokeStyle = 'rgba(132,152,182,0.45)';
        c.lineWidth = 1; c.setLineDash([2, 2]); c.stroke();
        c.setLineDash([]);
        c.restore();
        continue;
      }
      const isActive = w.status === 'active';
      const isDone = w.status === 'done';
      c.save();
      if (isActive) {
        const p = (now / 1300) % 1;
        c.beginPath(); c.arc(x, y, 8 + p * 11, 0, Math.PI * 2);
        c.strokeStyle = 'rgba(79,216,255,' + (0.55 * (1 - p)).toFixed(3) + ')';
        c.lineWidth = 1.6; c.stroke();
      }
      const rad = isActive ? 8 : 6.5;
      c.beginPath(); c.arc(x, y, rad, 0, Math.PI * 2);
      if (isDone) {
        c.fillStyle = 'rgba(10,40,33,0.95)'; c.fill();
        c.strokeStyle = '#3fe0a2'; c.lineWidth = 1.5; c.stroke();
      } else if (isActive) {
        c.fillStyle = '#4fd8ff'; c.fill();
        c.strokeStyle = '#e2fbff'; c.lineWidth = 1.5; c.stroke();
      } else {
        c.fillStyle = 'rgba(9,19,33,0.95)'; c.fill();
        c.strokeStyle = w.kind === 'detour' ? 'rgba(255,112,128,0.9)'
          : w.kind === 'return' ? 'rgba(255,182,77,0.85)' : 'rgba(79,216,255,0.72)';
        c.lineWidth = 1.4; c.stroke();
      }
      if (showNum) {
        c.font = '700 9px ' + MONO;
        c.textAlign = 'center'; c.textBaseline = 'middle';
        c.fillStyle = isActive ? '#04121f' : isDone ? '#7ff2c6' : '#aec9e8';
        c.fillText(String(w.idx), x, y + 0.5);
      }
      c.restore();
    }
  }

  function drawHomeMarker(c, v, now) {
    const home = state.mission ? state.mission.home : state.home;
    const [x, y] = w2s(v, home.x, home.y);
    const active = sim.phase === 'TAKEOFF' || sim.phase === 'LAND';
    c.save();
    if (active) {
      const p = (now / 1300) % 1;
      c.beginPath(); c.arc(x, y, 16 + p * 12, 0, Math.PI * 2);
      c.strokeStyle = 'rgba(79,216,255,' + (0.5 * (1 - p)).toFixed(3) + ')';
      c.lineWidth = 1.6; c.stroke();
    }
    c.beginPath(); c.arc(x, y, 15, 0, Math.PI * 2);
    c.fillStyle = 'rgba(8,18,32,0.92)'; c.fill();
    c.strokeStyle = '#4fd8ff'; c.lineWidth = 1.8; c.stroke();
    c.beginPath(); c.arc(x, y, 19, 0, Math.PI * 2);
    c.strokeStyle = 'rgba(79,216,255,0.26)'; c.lineWidth = 1; c.stroke();
    c.fillStyle = '#c4efff';
    c.font = '700 13px ' + MONO;
    c.textAlign = 'center'; c.textBaseline = 'middle';
    c.fillText('H', x, y + 0.5);
    drawLabel(c, x, y + 33, '起飞 / 返航点', 'rgba(172,226,255,0.92)', '600 10px ' + SANS);
    c.restore();
  }

  function drawDropMarker(c, v, now) {
    const drop = state.mission ? state.mission.drop : state.drop;
    const [x, y] = w2s(v, drop.x, drop.y);
    const dw = sim.wps.find((w) => w.kind === 'delivery');
    const st = dw ? dw.status : 'pending';
    const delivered = sim.pkg && sim.pkg.state === 'delivered';
    const ringColor = delivered ? '#3fe0a2' : '#ffb64d';
    c.save();
    if (st === 'active') {
      const p = (now / 1200) % 1;
      c.beginPath(); c.arc(x, y, 16 + p * 12, 0, Math.PI * 2);
      c.strokeStyle = 'rgba(255,182,77,' + (0.55 * (1 - p)).toFixed(3) + ')';
      c.lineWidth = 1.6; c.stroke();
    }
    c.beginPath(); c.arc(x, y, 15, 0, Math.PI * 2);
    c.fillStyle = 'rgba(10,18,30,0.92)'; c.fill();
    c.strokeStyle = ringColor; c.lineWidth = 1.8; c.stroke();
    c.beginPath(); c.arc(x, y, 19, 0, Math.PI * 2);
    c.strokeStyle = delivered ? 'rgba(63,224,162,0.26)' : 'rgba(255,182,77,0.26)'; c.lineWidth = 1; c.stroke();
    // 包裹图标
    c.strokeStyle = ringColor; c.lineWidth = 1.4;
    c.strokeRect(x - 5.5, y - 4.5, 11, 9);
    c.beginPath(); c.moveTo(x, y - 4.5); c.lineTo(x, y + 4.5); c.moveTo(x - 5.5, y - 1.6); c.lineTo(x + 5.5, y - 1.6); c.stroke();
    if (delivered) {
      c.beginPath(); c.arc(x + 12, y - 12, 6.5, 0, Math.PI * 2);
      c.fillStyle = '#3fe0a2'; c.fill();
      c.strokeStyle = '#06301f'; c.lineWidth = 1.6;
      c.beginPath(); c.moveTo(x + 9.4, y - 12); c.lineTo(x + 11.4, y - 10); c.lineTo(x + 14.8, y - 14); c.stroke();
    }
    drawLabel(c, x, y + 33, '物资投送点', delivered ? 'rgba(127,242,198,0.95)' : 'rgba(255,205,130,0.95)', '600 10px ' + SANS);
    c.restore();
  }

  /* ---------- 无人机 / 包裹 ---------- */
  function drawBox(c, cx, cy, s, color) {
    c.save();
    c.translate(cx, cy);
    c.fillStyle = 'rgba(8,15,26,0.94)';
    c.fillRect(-s / 2, -s / 2, s, s);
    c.strokeStyle = color; c.lineWidth = 1.5;
    c.strokeRect(-s / 2, -s / 2, s, s);
    c.beginPath();
    c.moveTo(0, -s / 2); c.lineTo(0, s / 2);
    c.moveTo(-s / 2, -s / 6); c.lineTo(s / 2, -s / 6);
    c.stroke();
    c.restore();
  }

  function drawPackage(c, v) {
    const pkg = sim.pkg;
    if (!pkg || pkg.state === 'onboard') return;
    const drop = state.mission ? state.mission.drop : state.drop;
    const [dx, dy] = w2s(v, drop.x, drop.y);
    if (pkg.state === 'dropping') {
      const p = sim.drone;
      const prog = clamp((sim.t - pkg.t0) / pkg.dur, 0, 1);
      const alt = sim.dropAlt * (1 - prog);
      const [gx, gy] = w2s(v, p.x, p.y);
      const lift = p.alt * v.scale * 0.26 + (p.alt > 0.3 ? 4 : 0);
      const ax = gx, ay = gy - lift + 8;
      const bx = dx, by = gy - alt * v.scale * 0.26 - 4;
      c.save();
      c.beginPath(); c.moveTo(ax, ay); c.lineTo(bx, by - 4);
      c.strokeStyle = 'rgba(255,192,110,0.8)'; c.lineWidth = 1.2; c.stroke();
      drawBox(c, bx, by, 10, '#ffb64d');
      c.restore();
    } else if (pkg.state === 'delivered') {
      c.save();
      c.beginPath(); c.arc(dx + 17, dy - 10, 12, 0, Math.PI * 2);
      c.strokeStyle = 'rgba(63,224,162,0.3)'; c.lineWidth = 1; c.stroke();
      drawBox(c, dx + 17, dy - 10, 8, '#3fe0a2');
      c.restore();
    }
  }

  function drawDrone(c, v, now) {
    const p = sim.drone;
    if (!p) return;
    const [gx, gy] = w2s(v, p.x, p.y);
    const lift = p.alt * v.scale * 0.26 + (p.alt > 0.3 ? 4 : 0);
    const x = gx, y = gy - lift;

    c.save();
    // 地面投影
    c.beginPath();
    c.ellipse(gx, gy, Math.max(5, 10 - p.alt * 0.035), 3.6, 0, 0, Math.PI * 2);
    c.fillStyle = 'rgba(0,0,0,0.5)'; c.fill();
    // 高度投影线
    if (p.alt > 0.5) {
      c.beginPath(); c.moveTo(gx, gy); c.lineTo(x, y + 9);
      c.strokeStyle = 'rgba(120,200,255,0.24)'; c.lineWidth = 1;
      c.setLineDash([2, 3]); c.stroke(); c.setLineDash([]);
    }
    // 脉冲圈
    const pulse = (now / 1600) % 1;
    c.beginPath(); c.arc(x, y, 12 + pulse * 16, 0, Math.PI * 2);
    c.strokeStyle = 'rgba(79,216,255,' + (0.4 * (1 - pulse)).toFixed(3) + ')';
    c.lineWidth = 1.4; c.stroke();

    // 四旋翼
    c.save();
    c.translate(x, y);
    c.rotate(p.heading * DEG);
    const arm = 11;
    const quads = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    c.strokeStyle = '#3b80b3'; c.lineWidth = 2.2;
    for (const q of quads) {
      c.beginPath(); c.moveTo(0, 0); c.lineTo(q[0] * arm, q[1] * arm); c.stroke();
    }
    for (const q of quads) {
      c.beginPath(); c.arc(q[0] * arm, q[1] * arm, 3.8, 0, Math.PI * 2);
      c.strokeStyle = 'rgba(150,228,255,0.9)'; c.lineWidth = 1.3; c.stroke();
    }
    c.beginPath(); c.arc(0, 0, 7.2, 0, Math.PI * 2);
    c.fillStyle = '#0c1e33'; c.fill();
    c.strokeStyle = '#5fe0ff'; c.lineWidth = 1.8; c.stroke();
    c.beginPath(); c.moveTo(0, -5.6); c.lineTo(3.2, -0.8); c.lineTo(-3.2, -0.8); c.closePath();
    c.fillStyle = '#8cecff'; c.fill();
    c.restore();

    // 标签 (仅离地后显示, 避免与起降点标注重叠)
    if (p.alt > 0.5) drawTag(c, x, y - 25, '雁-01  ' + p.alt.toFixed(0) + ' m', '#cdf3ff', 'rgba(6,14,26,0.88)', 'rgba(79,216,255,0.42)');
    c.restore();
  }

  /* ---------- 绘制工具预览 ---------- */
  function drawToolPreview(c, v) {
    const d = state.drag;
    if (d && (d.type === 'rect' || d.type === 'circle')) {
      c.save();
      if (d.type === 'rect') {
        const x0 = Math.min(d.x0, d.x1), x1 = Math.max(d.x0, d.x1);
        const y0 = Math.min(d.y0, d.y1), y1 = Math.max(d.y0, d.y1);
        const [sx, sy] = w2s(v, x0, y1);
        const sw = (x1 - x0) * v.scale, sh = (y1 - y0) * v.scale;
        c.fillStyle = 'rgba(255,98,116,0.12)'; c.fillRect(sx, sy, sw, sh);
        c.strokeStyle = 'rgba(255,122,136,0.95)'; c.lineWidth = 1.4; c.setLineDash([5, 4]);
        c.strokeRect(sx, sy, sw, sh); c.setLineDash([]);
        drawTag(c, sx + sw / 2, sy - 13, Math.round(x1 - x0) + ' × ' + Math.round(y1 - y0) + ' m', '#ffd2d8', 'rgba(30,10,14,0.86)', 'rgba(255,122,136,0.5)');
      } else {
        const [cx, cy] = w2s(v, d.x0, d.y0);
        const R = Math.max(1, Math.hypot(d.x1 - d.x0, d.y1 - d.y0)) * v.scale;
        c.beginPath(); c.arc(cx, cy, R, 0, Math.PI * 2);
        c.fillStyle = 'rgba(255,98,116,0.12)'; c.fill();
        c.strokeStyle = 'rgba(255,122,136,0.95)'; c.lineWidth = 1.4; c.setLineDash([5, 4]); c.stroke(); c.setLineDash([]);
        drawTag(c, cx, cy - R - 13, 'r = ' + Math.round(R / v.scale) + ' m', '#ffd2d8', 'rgba(30,10,14,0.86)', 'rgba(255,122,136,0.5)');
      }
      c.restore();
      return;
    }
    if (!state.hover) return;
    const [hx, hy] = w2s(v, state.hover.x, state.hover.y);
    c.save();
    if (state.tool === 'home' || state.tool === 'drop') {
      const col = state.tool === 'home' ? 'rgba(79,216,255,0.9)' : 'rgba(255,182,77,0.95)';
      c.beginPath(); c.arc(hx, hy, 15, 0, Math.PI * 2);
      c.strokeStyle = col; c.lineWidth = 1.4; c.setLineDash([4, 3]); c.stroke(); c.setLineDash([]);
      c.beginPath();
      c.moveTo(hx - 22, hy); c.lineTo(hx + 22, hy);
      c.moveTo(hx, hy - 22); c.lineTo(hx, hy + 22);
      c.strokeStyle = 'rgba(180,215,250,0.32)'; c.lineWidth = 1; c.stroke();
      drawTag(c, hx, hy + 34, state.tool === 'home' ? '点击放置起飞点' : '点击放置投送点', '#d8f3ff', 'rgba(8,18,32,0.86)', 'rgba(79,216,255,0.35)');
    } else if (state.tool === 'rect' || state.tool === 'circle') {
      c.beginPath();
      c.moveTo(hx - 8, hy); c.lineTo(hx + 8, hy);
      c.moveTo(hx, hy - 8); c.lineTo(hx, hy + 8);
      c.strokeStyle = 'rgba(180,215,250,0.45)'; c.lineWidth = 1; c.stroke();
    }
    c.restore();
  }

  function drawScaleBar(c, v, now) {
    const opts = [50, 100, 200, 300, 500, 1000];
    let pick = 50;
    for (const m of opts) if (m * v.scale <= 150) pick = m;
    const len = pick * v.scale;
    const x = CW / 2 - len / 2, y = CH - 24;
    c.save();
    c.strokeStyle = 'rgba(205,228,250,0.72)'; c.lineWidth = 1.4;
    c.beginPath();
    c.moveTo(x, y - 4); c.lineTo(x, y); c.lineTo(x + len, y); c.lineTo(x + len, y - 4);
    c.stroke();
    c.font = '600 10px ' + MONO;
    c.fillStyle = 'rgba(205,228,250,0.85)';
    c.textAlign = 'center'; c.textBaseline = 'bottom';
    c.fillText(pick + ' m', x + len / 2, y - 4);
    c.restore();
  }

  function drawCompass(c, now) {
    const cx = CW - 50, cy = CH - 150, R = 18;
    c.save();
    c.beginPath(); c.arc(cx, cy, R + 8, 0, Math.PI * 2);
    c.fillStyle = 'rgba(8,16,29,0.82)'; c.fill();
    c.strokeStyle = 'rgba(140,180,230,0.24)'; c.lineWidth = 1; c.stroke();

    for (let a = 0; a < 360; a += 30) {
      const long = a % 90 === 0;
      const r1 = R - (long ? 4 : 1.5), r2 = R;
      c.beginPath();
      c.moveTo(cx + Math.sin(a * DEG) * r1, cy - Math.cos(a * DEG) * r1);
      c.lineTo(cx + Math.sin(a * DEG) * r2, cy - Math.cos(a * DEG) * r2);
      c.strokeStyle = long ? 'rgba(180,212,248,0.7)' : 'rgba(150,185,235,0.3)';
      c.lineWidth = long ? 1.3 : 1; c.stroke();
    }
    c.font = '700 8px ' + MONO;
    c.fillStyle = '#8de8ff';
    c.textAlign = 'center'; c.textBaseline = 'middle';
    c.fillText('N', cx, cy - R - 12);

    // 航向指针
    const h = sim.drone ? sim.drone.heading : 0;
    c.save();
    c.translate(cx, cy);
    c.rotate(h * DEG);
    c.beginPath(); c.moveTo(0, -R + 4); c.lineTo(4.6, 3.4); c.lineTo(0, 1); c.lineTo(-4.6, 3.4); c.closePath();
    c.fillStyle = '#4fd8ff'; c.fill();
    c.beginPath(); c.moveTo(0, R - 5); c.lineTo(3.6, 0.8); c.lineTo(0, 3); c.lineTo(-3.6, 0.8); c.closePath();
    c.fillStyle = 'rgba(140,170,210,0.5)'; c.fill();
    c.restore();
    c.restore();
  }

  function renderMap(now) {
    if (canvas.clientWidth !== CW || canvas.clientHeight !== CH) resizeCanvas();
    if (!CW || !CH) return;

    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, CW, CH);
    ctx.lineJoin = 'round';

    // 舞台底纹
    ctx.save();
    const bg0 = ctx.createLinearGradient(0, 0, 0, CH);
    bg0.addColorStop(0, '#060d19'); bg0.addColorStop(1, '#050a13');
    ctx.fillStyle = bg0; ctx.fillRect(0, 0, CW, CH);
    ctx.fillStyle = 'rgba(122,160,220,0.10)';
    for (let y = 12; y < CH; y += 26) {
      for (let x = 12; x < CW; x += 26) ctx.fillRect(x, y, 1.4, 1.4);
    }
    ctx.restore();

    const v = viewMetrics();
    const X0 = v.tx, Y0 = v.ty, MW = WORLD.w * v.scale, MH = WORLD.h * v.scale;

    // 牌匾投影
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.55)';
    ctx.shadowBlur = 34;
    ctx.shadowOffsetY = 12;
    rr(ctx, X0, Y0, MW, MH, 12);
    ctx.fillStyle = '#0a1524';
    ctx.fill();
    ctx.restore();

    ctx.save();
    rr(ctx, X0, Y0, MW, MH, 12);
    ctx.clip();
    const plate = ctx.createLinearGradient(X0, Y0, X0 + MW, Y0 + MH);
    plate.addColorStop(0, '#0b1829'); plate.addColorStop(0.5, '#0a1524'); plate.addColorStop(1, '#0a1a2b');
    ctx.fillStyle = plate;
    ctx.fillRect(X0, Y0, MW, MH);

    drawDecor(ctx, v);
    if (state.layers.grid) drawGrid(ctx, v);
    if (state.layers.margin) drawMargin(ctx, v);
    drawObstacles(ctx, v, now);
    drawRoute(ctx, v, now);
    if (state.layers.trail && state.mission) drawTrail(ctx, v);
    if (state.mission) {
      drawWaypoints(ctx, v, now);
      drawPackage(ctx, v);
      drawHomeMarker(ctx, v, now);
      drawDropMarker(ctx, v, now);
      drawDrone(ctx, v, now);
    }
    drawToolPreview(ctx, v);
    ctx.restore();

    // 牌匾边框
    ctx.save();
    rr(ctx, X0 + 0.5, Y0 + 0.5, MW - 1, MH - 1, 12);
    ctx.strokeStyle = 'rgba(120,170,240,0.2)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();

    drawScaleBar(ctx, v, now);
    drawCompass(ctx, now);
  }

  /* ============================================================
   * 12. 遥测面板与曲线
   * ============================================================ */
  let hudSig = '', lastWpRev = -1, lastPhase = '';

  function refreshHud(now) {
    const sn = sim.snapshot();
    if (sim.wpRev !== lastWpRev) { lastWpRev = sim.wpRev; renderWps(); }
    const sig = sim.phase + '|' + sim.running + '|' + sim.paused + '|' + (state.mission ? 1 : 0) + '|' + (state.obstacles.some((o) => o.moving) ? 1 : 0);
    if (sig !== hudSig) { hudSig = sig; updateControls(); }
    lastPhase = sn.phase;

    const terminal = sn.phase === 'DONE' || sn.phase === 'FORCED_LAND';
    let tone = '';
    if (sn.phase === 'DONE') tone = 'ok';
    else if (sn.phase === 'FORCED_LAND') tone = 'danger';
    else if (sn.running) tone = sim.paused ? 'warn' : 'run';
    $('chipPhase').dataset.tone = tone;

    const phaseLabel = sim.paused ? '已暂停' : sn.label;
    $('vPhase').textContent = phaseLabel;
    $('hudPhase').textContent = phaseLabel;
    $('vMode').textContent = sim.paused ? 'HOLD' : sn.mode;
    $('hudTag').textContent = sim.paused ? 'HOLD' : sn.mode;
    $('vLink').textContent = sn.link + '%';
    $('vBatt').textContent = sn.battery.toFixed(0) + '%';
    $('vClock').textContent = simClock(sn.t);

    $('hudPayload').textContent = sn.payloadKg > 0 ? sn.payloadKg.toFixed(1) + ' kg' : '已投放（0 kg）';
    $('hudBatt').textContent = sn.battery.toFixed(1) + '%';
    $('hudBatt').className = sn.battery < 20 ? 'low' : sn.battery < 35 ? 'warn' : '';
    const fill = $('hudBattFill');
    fill.style.width = Math.max(0, Math.min(100, sn.battery)) + '%';
    fill.className = 'battery-fill' + (sn.battery < 20 ? ' low' : sn.battery < 35 ? ' warn' : '');
    $('hudVolt').textContent = sn.voltage.toFixed(2) + ' V';
    $('hudMah').textContent = Math.round(sn.mah) + ' mAh';
    if (sim.running && !terminal) {
      const Pw = P.power({ speed: sn.airspeed, vz: sn.vz, payload: sim.payload, wind: sim.wind, onboard: sim.pkg.state === 'onboard' });
      $('hudPwr').textContent = Math.round(Pw) + ' W';
    } else if (sn.phase === 'DONE') {
      $('hudPwr').textContent = '0 W · 已上锁';
    } else {
      $('hudPwr').textContent = '待命';
    }

    $('tAlt').textContent = sn.alt.toFixed(1);
    $('tGs').textContent = sn.gs.toFixed(1);
    $('tVz').textContent = (sn.vz >= 0 ? '+' : '') + sn.vz.toFixed(1);
    $('tHdg').textContent = String(Math.round(sn.heading) % 360).padStart(3, '0');
    $('tRem').textContent = Math.round(sn.rem);
    $('tEta').textContent = sn.eta == null ? '--' : Math.round(sn.eta);
    $('tSats').textContent = sn.sats;
    $('tLat').textContent = sn.latency;

    // 朝向环
    const orb = $('hudOrb');
    orb.classList.toggle('warn', sn.battery < 35 && sn.battery >= 20);
    orb.classList.toggle('low', sn.battery < 20);
    $('hudOrbArrow').style.transform = 'rotate(' + sn.heading.toFixed(1) + 'deg)';
    const circ = 119.4;
    const ring = $('hudOrbRing');
    ring.setAttribute('stroke-dashoffset', (circ * (1 - sn.battery / 100)).toFixed(1));
    ring.setAttribute('stroke', sn.battery < 20 ? '#ff6274' : sn.battery < 35 ? '#ffb64d' : 'currentColor');
  }

  function drawCharts() {
    const cv = $('chart');
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) return;
    const W = Math.round(w * dpr), H = Math.round(h * dpr);
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
    const c = cv.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);

    const hist = sim.history;
    const tNow = sim.t;
    const span = Math.min(120, Math.max(24, tNow));
    const tMin = Math.max(0, tNow - span);
    const L = 30, R = 34;
    const p1 = { top: 10, bottom: 54 };
    const p2 = { top: 80, bottom: 130 };
    const xOf = (t) => L + ((t - tMin) / span) * (w - L - R);

    c.save();
    c.font = '9px ' + MONO;
    c.lineWidth = 1;

    // ---- 分栏分隔与基线
    c.strokeStyle = 'rgba(122,162,220,0.10)';
    c.beginPath(); c.moveTo(L, 66.5); c.lineTo(w - R, 66.5); c.stroke();
    c.beginPath(); c.moveTo(L, p1.bottom + 0.5); c.lineTo(w - R, p1.bottom + 0.5); c.stroke();
    c.beginPath(); c.moveTo(L, p2.bottom + 0.5); c.lineTo(w - R, p2.bottom + 0.5); c.stroke();

    // ---- 电量栏网格
    for (const pv of [0, 50, 100]) {
      const y = p1.bottom - (pv / 100) * (p1.bottom - p1.top);
      c.strokeStyle = 'rgba(122,162,220,0.075)';
      c.beginPath(); c.moveTo(L, Math.round(y) + 0.5); c.lineTo(w - R, Math.round(y) + 0.5); c.stroke();
      c.fillStyle = 'rgba(124,142,168,0.8)';
      c.textAlign = 'right'; c.textBaseline = 'middle';
      c.fillText(String(pv), L - 6, y);
    }
    // 20% 低电量警戒线
    const y20 = p1.bottom - 0.2 * (p1.bottom - p1.top);
    c.setLineDash([3, 4]);
    c.strokeStyle = 'rgba(255,98,116,0.38)';
    c.beginPath(); c.moveTo(L, y20); c.lineTo(w - R, y20); c.stroke();
    c.setLineDash([]);

    // ---- 电量曲线
    const d1 = [];
    for (const p of hist) if (p.t >= tMin - 0.4) d1.push(p);
    if (d1.length >= 2) {
      const yOf = (v) => p1.bottom - (clamp(v, 0, 100) / 100) * (p1.bottom - p1.top);
      c.beginPath();
      c.moveTo(xOf(d1[0].t), p1.bottom);
      for (const p of d1) c.lineTo(xOf(p.t), yOf(p.batt));
      c.lineTo(xOf(d1[d1.length - 1].t), p1.bottom);
      c.closePath();
      const g = c.createLinearGradient(0, p1.top, 0, p1.bottom);
      g.addColorStop(0, 'rgba(63,224,162,0.30)');
      g.addColorStop(1, 'rgba(63,224,162,0.02)');
      c.fillStyle = g; c.fill();

      c.beginPath();
      d1.forEach((p, i) => { const x = xOf(p.t), y = yOf(p.batt); if (i) c.lineTo(x, y); else c.moveTo(x, y); });
      c.strokeStyle = '#3fe0a2'; c.lineWidth = 1.8; c.lineJoin = 'round'; c.stroke();

      const last = d1[d1.length - 1];
      const ex = xOf(last.t), ey = yOf(last.batt);
      c.beginPath(); c.arc(ex, ey, 2.6, 0, Math.PI * 2); c.fillStyle = '#c5ffe9'; c.fill();
      c.font = '600 10px ' + MONO;
      c.fillStyle = '#7ff2c6'; c.textAlign = 'left'; c.textBaseline = 'middle';
      c.fillText(last.batt.toFixed(0) + '%', w - R + 6, ey);
    } else {
      c.fillStyle = 'rgba(124,142,168,0.6)';
      c.textAlign = 'center'; c.textBaseline = 'middle';
      c.fillText('待命 · 电量 100%', (L + w - R) / 2, (p1.top + p1.bottom) / 2);
    }

    // ---- 高度 / 地速 双轴
    const mission = state.mission;
    let maxAlt = Math.max(80, (mission ? mission.cruiseAlt : 60) * 1.25);
    let maxGs = Math.max(12, (mission ? mission.speed : 9) * 1.7);
    for (const p of hist) {
      if (p.t < tMin - 0.4) continue;
      if (p.alt > maxAlt) maxAlt = p.alt * 1.08;
      if (p.gs > maxGs) maxGs = p.gs * 1.08;
    }
    maxAlt = Math.ceil(maxAlt / 10) * 10;
    maxGs = Math.ceil(maxGs / 2) * 2;

    for (const pv of [0, 0.5, 1]) {
      const y = p2.bottom - pv * (p2.bottom - p2.top);
      c.strokeStyle = 'rgba(122,162,220,0.075)';
      c.beginPath(); c.moveTo(L, Math.round(y) + 0.5); c.lineTo(w - R, Math.round(y) + 0.5); c.stroke();
      c.fillStyle = 'rgba(255,182,77,0.78)';
      c.textAlign = 'right'; c.textBaseline = 'middle';
      c.fillText(String(Math.round(maxAlt * pv)), L - 6, y);
      c.fillStyle = 'rgba(79,216,255,0.78)';
      c.textAlign = 'left';
      c.fillText(String(Math.round(maxGs * pv)), w - R + 6, y);
    }

    const d2 = [];
    for (const p of hist) if (p.t >= tMin - 0.4) d2.push(p);
    if (d2.length >= 2) {
      const yAlt = (v) => p2.bottom - (clamp(v, 0, maxAlt) / maxAlt) * (p2.bottom - p2.top);
      const yGs = (v) => p2.bottom - (clamp(v, 0, maxGs) / maxGs) * (p2.bottom - p2.top);

      // 高度面积
      c.beginPath();
      c.moveTo(xOf(d2[0].t), p2.bottom);
      for (const p of d2) c.lineTo(xOf(p.t), yAlt(p.alt));
      c.lineTo(xOf(d2[d2.length - 1].t), p2.bottom);
      c.closePath();
      const ga = c.createLinearGradient(0, p2.top, 0, p2.bottom);
      ga.addColorStop(0, 'rgba(255,182,77,0.20)');
      ga.addColorStop(1, 'rgba(255,182,77,0.01)');
      c.fillStyle = ga; c.fill();

      // 高度线
      c.beginPath();
      d2.forEach((p, i) => { const x = xOf(p.t), y = yAlt(p.alt); if (i) c.lineTo(x, y); else c.moveTo(x, y); });
      c.strokeStyle = '#ffb64d'; c.lineWidth = 1.6; c.stroke();

      // 地速线
      c.beginPath();
      d2.forEach((p, i) => { const x = xOf(p.t), y = yGs(p.gs); if (i) c.lineTo(x, y); else c.moveTo(x, y); });
      c.strokeStyle = '#4fd8ff'; c.lineWidth = 1.6; c.stroke();

      const last = d2[d2.length - 1];
      c.beginPath(); c.arc(xOf(last.t), yAlt(last.alt), 2.4, 0, Math.PI * 2); c.fillStyle = '#ffd79a'; c.fill();
      c.beginPath(); c.arc(xOf(last.t), yGs(last.gs), 2.4, 0, Math.PI * 2); c.fillStyle = '#9beaff'; c.fill();
    } else {
      c.fillStyle = 'rgba(124,142,168,0.55)';
      c.textAlign = 'center'; c.textBaseline = 'middle';
      c.fillText('任务待命 · 曲线将随飞行实时绘制', (L + w - R) / 2, (p2.top + p2.bottom) / 2);
    }

    // 时间轴
    c.fillStyle = 'rgba(124,142,168,0.75)';
    c.font = '9px ' + MONO;
    c.textBaseline = 'top';
    c.textAlign = 'left';
    c.fillText(simClock(tMin), L, p2.bottom + 6);
    c.textAlign = 'right';
    c.fillText(simClock(tNow), w - R, p2.bottom + 6);

    c.restore();
  }

  /* ============================================================
   * 13. 画布交互
   * ============================================================ */
  function evPos(e) {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  function hitMarker(v, pt) {
    const [hx, hy] = w2s(v, state.home.x, state.home.y);
    if (Math.hypot(pt.x - hx, pt.y - hy) <= 17) return 'home';
    const [dx, dy] = w2s(v, state.drop.x, state.drop.y);
    if (Math.hypot(pt.x - dx, pt.y - dy) <= 17) return 'drop';
    return null;
  }

  function hitObstacle(wx, wy) {
    for (let i = state.obstacles.length - 1; i >= 0; i--) {
      const o = state.obstacles[i];
      if (o.type === 'rect') {
        if (wx >= o.x && wx <= o.x + o.w && wy >= o.y && wy <= o.y + o.h) return o;
      } else if (Math.hypot(wx - o.cx, wy - o.cy) <= o.r) return o;
    }
    return null;
  }

  function updateCursorInfo(w) {
    const wx = clamp(w.x, 0, WORLD.w), wy = clamp(w.y, 0, WORLD.h);
    const ll = P.toLatLon(wx, wy);
    $('sbCursor').textContent = '光标 E ' + String(Math.round(wx)).padStart(4, '0') + ' · N ' + String(Math.round(wy)).padStart(4, '0') +
      '  |  ' + ll.lat.toFixed(6) + '°N ' + ll.lon.toFixed(6) + '°E';
  }

  let pointReplanTimer = null;
  function schedulePointReplan() {
    clearTimeout(pointReplanTimer);
    pointReplanTimer = setTimeout(() => {
      if (state.mission) planMission({ quiet: true });
    }, 90);
  }

  function onPointerDown(e) {
    const pt = evPos(e);
    if (e.button === 2 || e.button === 1) {
      state.pan = { sx: pt.x, sy: pt.y, px: state.view.px, py: state.view.py };
      canvas.style.cursor = 'grabbing';
      e.preventDefault();
      return;
    }
    if (e.button !== 0) return;
    if (state.uiLocked) return;
    const v = viewMetrics();
    const w = s2w(v, pt.x, pt.y);

    if (isLocked()) { toast('任务运行中，请先重置后再编辑场景', true); return; }

    if (state.tool === 'rect' || state.tool === 'circle') {
      const wx = clamp(w.x, 0, WORLD.w), wy = clamp(w.y, 0, WORLD.h);
      state.drag = { type: state.tool, x0: wx, y0: wy, x1: wx, y1: wy };
      try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      return;
    }
    if (state.tool === 'home' || state.tool === 'drop') {
      const kind = state.tool;
      state[kind] = { x: round5(clamp(w.x, 5, WORLD.w - 5)), y: round5(clamp(w.y, 5, WORLD.h - 5)) };
      state.selectedId = null;
      markCustom();
      renderObstacles();
      setTool('select');
      planMission({ quiet: true });
      toast(kind === 'home' ? '起飞点已移动，航线已重新规划' : '投送点已移动，航线已重新规划');
      return;
    }

    // select 工具
    const hit = hitMarker(v, pt);
    if (hit) {
      state.drag = { type: hit, x0: w.x, y0: w.y, moved: false };
      state.selectedId = null;
      renderObstacles();
      canvas.style.cursor = 'grabbing';
      try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      return;
    }
    const o = hitObstacle(w.x, w.y);
    state.selectedId = o ? o.id : null;
    renderObstacles();
  }

  function onPointerMove(e) {
    const pt = evPos(e);
    state.mouse = pt;
    const v = viewMetrics();
    const w = s2w(v, pt.x, pt.y);
    state.hover = w;
    updateCursorInfo(w);

    if (state.pan) {
      state.view.px = state.pan.px - (pt.x - state.pan.sx) / v.scale;
      state.view.py = state.pan.py - (pt.y - state.pan.sy) / v.scale;
      return;
    }
    if (state.drag) {
      const d = state.drag;
      const wx = clamp(w.x, 0, WORLD.w), wy = clamp(w.y, 0, WORLD.h);
      if (d.type === 'home' || d.type === 'drop') {
        const nx = round5(clamp(wx, 5, WORLD.w - 5)), ny = round5(clamp(wy, 5, WORLD.h - 5));
        if (nx !== state[d.type].x || ny !== state[d.type].y) {
          if (!d.moved) { d.moved = true; markCustom(); }
          state[d.type] = { x: nx, y: ny };
          schedulePointReplan();
        }
      } else {
        d.x1 = wx; d.y1 = wy;
      }
      return;
    }
    if (!state.uiLocked) {
      if (state.tool === 'select') canvas.style.cursor = hitMarker(v, pt) ? 'grab' : 'default';
      else canvas.style.cursor = 'crosshair';
    }
  }

  function onPointerUp(e) {
    if (state.pan) { state.pan = null; canvas.style.cursor = ''; return; }
    const d = state.drag;
    if (!d) return;
    state.drag = null;
    canvas.style.cursor = '';

    if (d.type === 'rect') {
      const x = Math.min(d.x0, d.x1), y = Math.min(d.y0, d.y1);
      const w = Math.abs(d.x1 - d.x0), h = Math.abs(d.y1 - d.y0);
      if (w < 14 || h < 14) { toast('矩形太小，已取消'); return; }
      const n = state.obstacles.filter((o) => o.type === 'rect').length + 1;
      setTool('select');
      addObstacle({ type: 'rect', x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h), name: '新增建筑 ' + n, short: '建筑' + n });
    } else if (d.type === 'circle') {
      const r = Math.hypot(d.x1 - d.x0, d.y1 - d.y0);
      if (r < 12) { toast('半径太小，已取消'); return; }
      const n = state.obstacles.filter((o) => o.type === 'circle' && !o.moving).length + 1;
      setTool('select');
      addObstacle({ type: 'circle', cx: Math.round(d.x0), cy: Math.round(d.y0), r: Math.round(clamp(r, 12, 280)), name: '新增禁飞区 ' + n, short: '禁飞区' + n });
    } else if (d.type === 'home' || d.type === 'drop') {
      if (d.moved) {
        clearTimeout(pointReplanTimer);
        planMission({ quiet: true });
        const kind = d.type === 'home' ? '起飞点' : '投送点';
        toast(kind + '已移动至 E' + state[d.type].x + ' · N' + state[d.type].y + '，航线已重新规划');
      }
    }
  }

  function setTool(tool) {
    state.tool = tool;
    Array.prototype.forEach.call($('tools').querySelectorAll('.tool'), (b) => {
      b.classList.toggle('on', b.dataset.tool === tool);
    });
    if (!state.uiLocked) canvas.style.cursor = tool === 'select' ? 'default' : 'crosshair';
    if (tool === 'rect' || tool === 'circle') {
      toast(tool === 'rect' ? '在地图上按住拖动，绘制矩形建筑障碍' : '在地图上按住拖动，绘制圆形禁飞区');
    } else if (tool === 'home') {
      toast('点击地图放置新的起飞点');
    } else if (tool === 'drop') {
      toast('点击地图放置新的投送点');
    }
  }

  function bindCanvas() {
    canvas.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const pt = evPos(e);
      zoomAt(pt.x, pt.y, Math.exp(-e.deltaY * 0.0012));
    }, { passive: false });

    $('tools').addEventListener('click', (e) => {
      const b = e.target.closest('.tool');
      if (!b) return;
      if (isLocked()) { toast('任务运行中，请先重置后再编辑场景', true); return; }
      setTool(b.dataset.tool);
    });
    $('zoomIn').addEventListener('click', () => zoomAt(CW / 2, CH / 2, 1.22));
    $('zoomOut').addEventListener('click', () => zoomAt(CW / 2, CH / 2, 1 / 1.22));
    $('zoomReset').addEventListener('click', () => { state.view = { zoom: 1, px: 0, py: 0 }; });

    $('lyGrid').addEventListener('change', (e) => { state.layers.grid = e.target.checked; });
    $('lyMargin').addEventListener('change', (e) => { state.layers.margin = e.target.checked; });
    $('lyTrail').addEventListener('change', (e) => { state.layers.trail = e.target.checked; });
    $('lyLabels').addEventListener('change', (e) => { state.layers.labels = e.target.checked; });
  }

  function bindKeys() {
    window.addEventListener('keydown', (e) => {
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
        if (e.key === 'Escape') e.target.blur();
        return;
      }
      if (tag === 'BUTTON' && e.key === ' ') return;
      const modalOpen = $('designModal').classList.contains('open');
      const k = e.key.toLowerCase();
      if (k === 'escape') {
        if (modalOpen) { closeModal(); return; }
        setTool('select');
        return;
      }
      if (modalOpen) return;
      if (k === ' ') { e.preventDefault(); toggleRun(); }
      else if (k === 'h') { if (sim.rth()) updateControls(); }
      else if (k === 'r') resetMission();
      else if (k === 'v') setTool('select');
      else if (k === 'd') setTool('drop');
      else if (k === 'b') setTool('rect');
      else if (k === 'c') setTool('circle');
      else if (k === '1' || k === '2' || k === '3') {
        if (isLocked()) { toast('任务运行中，请先重置后再切换场景', true); return; }
        loadPreset({ '1': 'campus', '2': 'cross', '3': 'dynamic' }[k]);
      }
    });
  }

  /* ============================================================
   * 14. 设计说明弹层
   * ============================================================ */
  function openModal() {
    $('designModal').classList.add('open');
    $('designModal').setAttribute('aria-hidden', 'false');
  }
  function closeModal() {
    $('designModal').classList.remove('open');
    $('designModal').setAttribute('aria-hidden', 'true');
  }
  function bindModal() {
    $('btnDesign').addEventListener('click', openModal);
    $('designModal').addEventListener('click', (e) => {
      if (e.target.hasAttribute && e.target.hasAttribute('data-close')) closeModal();
    });
    $('modalTabs').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-tab]');
      if (!b) return;
      Array.prototype.forEach.call($('modalTabs').children, (x) => x.classList.toggle('on', x === b));
      Array.prototype.forEach.call(document.querySelectorAll('.tab-pane'), (p) => {
        p.classList.toggle('on', p.dataset.pane === b.dataset.tab);
      });
    });
  }

  /* ============================================================
   * 15. 导出
   * ============================================================ */
  function download(filename, text, mime) {
    try {
      const blob = new Blob([text], { type: (mime || 'text/plain') + ';charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 500);
      toast('已导出 ' + filename);
    } catch (err) {
      toast('导出失败：' + err.message, true);
    }
  }

  function exportJson() {
    if (!state.mission) { toast('尚未规划航线', true); return; }
    const m = state.mission;
    const ll = (x, y) => P.toLatLon(x, y);
    const data = {
      format: 'skywing-mission/1.0',
      project: '自主巡航低空无人机物资输送系统 · SkyWing GCS',
      generated: new Date().toISOString(),
      frame: 'LOCAL_ENU_METERS (origin = ' + WORLD.origin.lat + ', ' + WORLD.origin.lon + ')',
      home: { x: m.home.x, y: m.home.y, lat: +ll(m.home.x, m.home.y).lat.toFixed(7), lon: +ll(m.home.x, m.home.y).lon.toFixed(7) },
      drop: { x: m.drop.x, y: m.drop.y, lat: +ll(m.drop.x, m.drop.y).lat.toFixed(7), lon: +ll(m.drop.x, m.drop.y).lon.toFixed(7) },
      params: {
        cruiseAltM: m.cruiseAlt, dropAltM: m.dropAlt, cruiseSpeedMs: m.speed, payloadKg: m.payload,
        safetyMarginM: m.margin, windMs: m.wind, windFromDeg: m.windDir, algorithm: state.params.algo
      },
      stats: {
        outboundLenM: Math.round(m.stats.outLen), returnLenM: Math.round(m.stats.retLen), totalLenM: Math.round(m.stats.totalLen),
        estSeconds: Math.round(m.stats.est.seconds), estEnergyPct: +m.stats.est.energyPct.toFixed(1),
        nodesExpanded: m.stats.expanded, planMs: +m.stats.ms.toFixed(2)
      },
      obstacles: state.obstacles.map((o) => {
        const c = Object.assign({}, o);
        delete c.id;
        return c;
      }),
      waypoints: sim.wps.map((w) => {
        const c = ll(w.x, w.y);
        return { idx: w.idx, kind: w.kind, label: w.label, action: w.action, x: r1(w.x), y: r1(w.y), lat: +c.lat.toFixed(7), lon: +c.lon.toFixed(7), altM: w.alt, status: w.status };
      }),
      legs: { outbound: m.outPath, return: m.retPath }
    };
    download('skywing_mission_' + Date.now() + '.json', JSON.stringify(data, null, 2), 'application/json');
    logLine('mav', 'MISSION_EXPORT format=JSON waypoints=' + sim.wps.length);
  }

  function exportWpl() {
    if (!state.mission) { toast('尚未规划航线', true); return; }
    const m = state.mission;
    const lines = ['QGC WPL 110'];
    let seq = 0;
    const row = (current, frame, cmd, p1, p2, p3, p4, x, y, z, cont) => {
      const c = P.toLatLon(x, y);
      lines.push([seq++, current, frame, cmd, p1, p2, p3, p4, c.lat.toFixed(7), c.lon.toFixed(7), z.toFixed(1), cont == null ? 1 : cont].join('\t'));
    };
    // 0: 家点
    row(1, 0, 16, 0, 0, 0, 0, m.home.x, m.home.y, 0);
    // 1: 垂直起飞
    row(0, 3, 22, 0, 0, 0, 0, m.home.x, m.home.y, m.cruiseAlt);
    // 去程航点 (跳过起点自身)
    for (let i = 1; i < m.outPath.length; i++) {
      const p = m.outPath[i];
      row(0, 3, 16, 0, 0, 0, 0, p.x, p.y, m.cruiseAlt);
    }
    // 投放点: 释放舵机 (SERVO9 → 1900 PWM)
    row(0, 3, 183, 9, 1900, 0, 0, m.drop.x, m.drop.y, m.dropAlt);
    // 返程航点 (跳过投送点自身)
    for (let i = 1; i < m.retPath.length; i++) {
      const p = m.retPath[i];
      row(0, 3, 16, 0, 0, 0, 0, p.x, p.y, m.cruiseAlt);
    }
    // 降落
    row(0, 3, 21, 0, 0, 0, 0, m.home.x, m.home.y, 0);
    download('skywing_mission_' + Date.now() + '.waypoints', lines.join('\n') + '\n', 'text/plain');
    logLine('mav', 'MISSION_EXPORT format=QGC_WPL_110 items=' + (seq - 1));
  }

  /* ============================================================
   * 16. 主循环与初始化
   * ============================================================ */
  function moveThreats(dt) {
    for (const o of state.obstacles) {
      if (!o.moving) continue;
      o.cx += (o.vx || 0) * dt;
      o.cy += (o.vy || 0) * dt;
      if (o.cx < o.minX) { o.cx = o.minX; o.vx = Math.abs(o.vx); }
      if (o.cx > o.maxX) { o.cx = o.maxX; o.vx = -Math.abs(o.vx); }
      if (o.cy < o.minY) { o.cy = o.minY; o.vy = Math.abs(o.vy); }
      if (o.cy > o.maxY) { o.cy = o.maxY; o.vy = -Math.abs(o.vy); }
    }
  }

  let lastNow = performance.now();
  let lastHud = 0, lastChart = 0;

  function frame(now) {
    const rdt = Math.min(0.05, Math.max(0, (now - lastNow) / 1000));
    lastNow = now;

    if (!sim.paused) moveThreats(sim.running ? rdt * state.timeScale : rdt);
    if (sim.running && !sim.paused) {
      const locked = isLocked();
      state.uiLocked = locked;
      sim.step(rdt * state.timeScale);
      if (locked && !isLocked()) { state.uiLocked = false; updateControls(); }
    } else {
      state.uiLocked = false;
    }

    if (now - lastHud > 70) { lastHud = now; refreshHud(now); }
    if (now - lastChart > 140) { lastChart = now; drawCharts(); }

    renderMap(now);
    requestAnimationFrame(frame);
  }

  function updateCursorDefault() {
    $('sbCursor').textContent = '光标 E 0000 · N 0000  |  39.960800°N 116.359700°E';
  }

  function init() {
    resizeCanvas();
    bindPanel();
    bindRunButtons();
    bindCanvas();
    bindKeys();
    bindModal();

    logLine('mav', 'GCS READY · SimBridge (SITL-emulated) udp://127.0.0.1:14550', 0);
    loadPreset('campus');
    logLine('info', '就绪：在地图上拖动起降点 / 投送点或绘制障碍，航线会自动重规划；点击「开始任务」执行全流程仿真', 0);
    updateCursorDefault();
    updateControls();
    refreshHud(performance.now());
    drawCharts();
    requestAnimationFrame(frame);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
