/* ============================================================
 * 雁航 SkyWing GCS — 实机操控视图 (live.js)
 * 真实瓦片地图导航 (NavMap + Geo) + 飞控客户端 (FcuClient)
 * 功能: 地图浏览/定位、实景航线规划、电子围栏、航线上传与执行、
 *       解锁/上锁、模式切换、起飞、引导飞行(DO_REPOSITION)、
 *       返航、降落、舵机投放、参数读写、遥测 HUD 与通信日志
 * ============================================================ */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const Geo = window.Geo, MAV = window.MAV, Planner = window.Planner;
  const NavMap = window.NavMap, NavLayers = window.NavLayers;
  const VirtualFcu = window.VirtualFcu;
  const FcuClient = window.FcuClient, LoopbackTransport = window.LoopbackTransport;
  const SerialTransport = window.SerialTransport, WsTransport = window.WsTransport;

  const TAU = Math.PI * 2;
  const DEG = Math.PI / 180;
  const MAX_RANGE_M = 5000;                    // 单程规划上限
  const MAX_CELLS = 150000;                    // 栅格上限, 超过则放大栅格
  const DEFAULT_CENTER = { lat: 39.9608, lon: 116.3597 };
  const FIX_NAMES = ['无 GPS', '无定位', '2D', '3D', 'DGPS', 'RTK 浮点', 'RTK 固定'];
  const CMD_INFO = {
    16: ['航点', 'WAYPOINT', 'wp'],
    22: ['起飞', 'TAKEOFF', 'takeoff'],
    21: ['降落', 'LAND', 'land'],
    20: ['返航', 'RTL', 'rtl'],
    183: ['投放', 'DO_SET_SERVO', 'delivery']
  };
  const C = {
    cyan: '#4fd8ff', amber: '#ffb64d', red: '#ff6274', green: '#3fe0a2',
    violet: '#a993ff', white: '#e9f0fa', mut: '#7c8ea8'
  };
  const TOOL_HINT = {
    home: '点击地图设置起飞点',
    drop: '点击地图设置投送点',
    guide: '点击地图选择引导目标点',
    circle: '按住并拖动绘制圆形禁飞区',
    poly: '逐点点击绘制多边形，点回起点 / 双击 / Enter 闭合'
  };

  /* ============================================================
   * 状态
   * ============================================================ */
  const st = {
    ready: false, active: false,
    map: null,
    fcu: null, vfcu: null, transport: null, kind: null,
    tele: null,
    uploadedSig: '', uploading: false,
    missionCurrent: -1, reached: {},
    trail: [],
    home: { lat: DEFAULT_CENTER.lat, lon: DEFAULT_CENTER.lon },
    drop: null,
    params: { alt: 40, dropAlt: 15, speed: 6, margin: 12 },
    fences: [], fenceSeq: 0,
    frame: null, mission: null, planErr: '', planTimer: 0, planDirty: false,
    tool: 'select', layer: 'sat',
    show: { route: true, trail: true, fence: true, labels: true },
    drag: null, draw: null,
    cursor: { x: 0, y: 0, inside: false, ll: null },
    guide: null,
    connKind: 'sim',
    tileWarned: false, lastTileCheck: 0,
    uiSig: '',
    viewInit: false,
    lastFrameAt: 0, lastInfoAt: 0
  };

  /* ============================================================
   * 小工具
   * ============================================================ */
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const pad2 = (n) => String(n).padStart(2, '0');

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function fmtDist(m) {
    if (!isFinite(m)) return '--';
    return m >= 1000 ? (m / 1000).toFixed(2) + ' km' : Math.round(m) + ' m';
  }
  function fmtSec(sec) {
    if (!isFinite(sec) || sec <= 0) return '--';
    sec = Math.round(sec);
    return Math.floor(sec / 60) + ':' + pad2(sec % 60);
  }
  function fixName(fix) { return FIX_NAMES[clamp(fix | 0, 0, 6)] || '--'; }
  function kindLabel(kind) {
    return kind === 'sim' ? '虚拟飞控（回环）' : kind === 'serial' ? 'USB 串口' : kind === 'ws' ? '网络中继' : '--';
  }
  function hexA(hex, a) {
    const h = hex.replace('#', '');
    const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
    return 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')';
  }
  function clockNow() {
    const d = new Date();
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }
  function droneLL() {
    const t = st.tele;
    if (!t || !isFinite(t.lat) || !isFinite(t.lon)) return null;
    if (Math.abs(t.lat) > 90 || Math.abs(t.lon) > 180) return null;
    if (t.lat === 0 && t.lon === 0) return null;
    return { lat: t.lat, lon: t.lon };
  }

  /* ============================================================
   * 提示 / 日志
   * ============================================================ */
  let toastTimer = 0;
  function toast(msg, warn) {
    const el = $('lvToast');
    if (!el) return;
    el.textContent = msg;
    el.classList.toggle('warn', !!warn);
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
  }

  function log(type, text) {
    const list = $('lvLogList');
    if (!list) return;
    const stick = list.scrollHeight - list.scrollTop - list.clientHeight < 30;
    const row = document.createElement('div');
    row.className = 'log-row ' + (type || 'info');
    const t = document.createElement('span');
    t.className = 'log-t';
    t.textContent = clockNow();
    const m = document.createElement('span');
    m.className = 'log-m';
    m.textContent = text;
    row.appendChild(t);
    row.appendChild(m);
    list.appendChild(row);
    while (list.children.length > 160) list.removeChild(list.firstChild);
    if (stick || list.children.length <= 2) list.scrollTop = list.scrollHeight;
  }

  /* ============================================================
   * 局部规划坐标系 (以起飞点为原点, 东 x / 北 y; 栅格内再平移 offX/offY)
   * ============================================================ */
  function buildFrame() {
    const pts = [st.home, st.drop];
    for (const f of st.fences) {
      if (f.type === 'circle') {
        pts.push(Geo.offset({ lat: f.lat, lon: f.lon }, f.r * 1.15, f.r * 1.15));
        pts.push(Geo.offset({ lat: f.lat, lon: f.lon }, -f.r * 1.15, -f.r * 1.15));
      } else if (f.pts) {
        for (const p of f.pts) pts.push(p);
      }
    }
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of pts) {
      if (!p) continue;
      const e = Geo.toENU(st.home, p);
      if (e.x < minX) minX = e.x; if (e.x > maxX) maxX = e.x;
      if (e.y < minY) minY = e.y; if (e.y > maxY) maxY = e.y;
    }
    const pad = 60;
    const offX = -minX + pad, offY = -minY + pad;
    let w = Math.max(240, Math.ceil((maxX - minX + pad * 2) / 10) * 10);
    let h = Math.max(240, Math.ceil((maxY - minY + pad * 2) / 10) * 10);
    let cell = 10;
    while (Math.ceil(w / cell) * Math.ceil(h / cell) > MAX_CELLS) cell = cell === 10 ? 15 : cell * 2;
    return { world: { w: w, h: h, cell: cell }, offX: offX, offY: offY };
  }
  function toGrid(p, frame) {
    const e = Geo.toENU(st.home, p);
    return { x: e.x + frame.offX, y: e.y + frame.offY };
  }
  function toLL(g, frame) {
    return Geo.fromENU(st.home, g.x - frame.offX, g.y - frame.offY);
  }
  function fenceObstacles(frame) {
    const out = [];
    for (const f of st.fences) {
      if (f.type === 'circle') {
        const c = toGrid({ lat: f.lat, lon: f.lon }, frame);
        out.push({ type: 'circle', cx: c.x, cy: c.y, r: f.r });
      } else {
        out.push({ type: 'poly', pts: f.pts.map((p) => toGrid(p, frame)) });
      }
    }
    return out;
  }

  function sigOf(items) { return JSON.stringify(items); }

  /* ============================================================
   * 规划
   * ============================================================ */
  function schedulePlan(ms) {
    clearTimeout(st.planTimer);
    st.planTimer = setTimeout(() => { st.planTimer = 0; replan(false); }, ms == null ? 120 : ms);
  }

  function replan(manual) {
    if (!st.home || !st.drop) return;
    const frame = buildFrame();
    st.frame = frame;
    const p0 = toGrid(st.home, frame), p1 = toGrid(st.drop, frame);
    const dist = Geo.haversine(st.home, st.drop);
    if (dist < 40) { setPlan(null, '投送点距起飞点过近（至少 40 m），请重新选点'); return; }
    if (dist > MAX_RANGE_M) { setPlan(null, '投送点距起飞点 ' + (dist / 1000).toFixed(2) + ' km，超过本地面站 ' + (MAX_RANGE_M / 1000) + ' km 的规划范围'); return; }

    const obstacles = fenceObstacles(frame);
    const m = st.params.margin;
    const blockedStart = obstacles.some((o) => Planner.obstacleBlocks(o, p0.x, p0.y, m));
    const blockedGoal = obstacles.some((o) => Planner.obstacleBlocks(o, p1.x, p1.y, m));
    if (blockedStart) { setPlan(null, '起飞点位于电子围栏（含 ' + m + ' m 安全裕度）内，请移出围栏或减小裕度'); return; }
    if (blockedGoal) { setPlan(null, '投送点位于电子围栏（含 ' + m + ' m 安全裕度）内，请移出围栏或减小裕度'); return; }

    let res;
    try {
      res = Planner.plan({
        start: p0, goal: p1, obstacles: obstacles, margin: m,
        cell: frame.world.cell, heuristic: true, smooth: true, world: frame.world
      });
    } catch (e) {
      setPlan(null, '规划出错：' + e.message);
      return;
    }
    if (!res.ok) { setPlan(null, '无法规划：电子围栏（含安全裕度）完全阻断了起飞点与投送点之间的通路，请缩小围栏或调整裕度'); return; }

    const alt = st.params.alt, dropAlt = st.params.dropAlt;
    const outPath = res.points.map((g) => { const ll = toLL(g, frame); return { lat: ll.lat, lon: ll.lon, alt: alt }; });
    const retPath = outPath.slice().reverse();

    const items = [];
    items.push({ command: 22, frame: 3, lat: st.home.lat, lon: st.home.lon, z: alt });                    // 0 起飞
    for (let i = 1; i < outPath.length; i++) items.push({ command: 16, frame: 3, lat: outPath[i].lat, lon: outPath[i].lon, z: alt });
    items.push({ command: 183, frame: 3, param1: 9, param2: 1900, lat: st.drop.lat, lon: st.drop.lon, z: dropAlt }); // 投放
    for (let i = 1; i < retPath.length; i++) items.push({ command: 16, frame: 3, lat: retPath[i].lat, lon: retPath[i].lon, z: alt });
    items.push({ command: 21, frame: 3, lat: st.home.lat, lon: st.home.lon, z: 0 });                      // 降落

    const outLen = res.stats.length, retLen = outLen;
    const spd = Math.max(1, st.params.speed);
    const estSec = alt / 2.3 + outLen / spd + 3 + Math.max(0, alt - dropAlt) / 1.4 + 4
      + Math.max(0, alt - dropAlt) / 1.5 + retLen / spd + 3 + alt / 1.4;

    setPlan({
      frame: frame, items: items, outPath: outPath, retPath: retPath, sig: sigOf(items),
      stats: { outLen: outLen, retLen: retLen, total: outLen + retLen, estSec: estSec, ms: res.stats.ms, points: outPath.length, turns: res.stats.turns, cell: frame.world.cell }
    }, '');
    if (manual) {
      log('ok', '航线已更新：往返 ' + fmtDist(outLen + retLen) + ' · ' + items.length + ' 个任务项 · 栅格 ' + frame.world.cell + ' m');
      toast('航线已规划：往返 ' + fmtDist(outLen + retLen) + '，共 ' + items.length + ' 项');
    }
  }

  function setPlan(mission, err) {
    st.mission = mission;
    st.planErr = err || '';
    if (mission) {
      st.missionCurrent = -1; st.reached = {};
      st.guide = null;
    }
    updatePlanUI();
  }

  /* ============================================================
   * 界面刷新: 规划统计 / 围栏列表 / 任务序列 / 控件状态
   * ============================================================ */
  function updatePlanUI() {
    if (!st.home || !st.drop) return;
    $('lvHomeTxt').textContent = Geo.formatDD(st.home, 5);
    $('lvHomeSub').textContent = Geo.formatUTM(st.home.lat, st.home.lon);
    $('lvDropTxt').textContent = Geo.formatDD(st.drop, 5);
    const dist = Geo.haversine(st.home, st.drop);
    $('lvDropSub').textContent = '距起飞点 ' + fmtDist(dist) + ' · 方位 ' + pad2(Math.round(Geo.bearing(st.home, st.drop)) % 360) + '°';

    const badge = $('lvPlanBadge'), errEl = $('lvPlanErr');
    if (st.mission) {
      const s = st.mission.stats;
      badge.textContent = '已规划'; badge.className = 'pill ok';
      errEl.hidden = true;
      $('lvStDist').textContent = fmtDist(s.total);
      $('lvStTime').textContent = fmtSec(s.estSec);
      $('lvStWps').textContent = st.mission.items.length + ' 项';
      $('lvStMs').textContent = s.ms.toFixed(1) + ' ms';
    } else {
      badge.textContent = st.planErr ? '不可达' : '未规划';
      badge.className = 'pill ' + (st.planErr ? 'err' : 'warn');
      errEl.hidden = !st.planErr;
      errEl.textContent = st.planErr || '';
      $('lvStDist').textContent = '--'; $('lvStTime').textContent = '--';
      $('lvStWps').textContent = '--'; $('lvStMs').textContent = '--';
    }
    updateGuideHint();
    renderMissionList();
    updateControls();
  }

  function updateGuideHint() {
    const el = $('lvGuideHint');
    if (!el) return;
    el.innerHTML = '起飞流程：解锁 → 切 GUIDED → 起飞；引导飞行高度取「巡航高度」<b>' + Math.round(st.params.alt) + ' m</b>，需解锁后进行。';
  }

  const FENCE_ICON = { circle: '○', poly: '△' };
  function renderFenceList() {
    const list = $('lvFenceList');
    if (!list) return;
    if (!st.fences.length) {
      list.innerHTML = '<li class="empty">暂无围栏 —— 用地图左侧工具绘制圆形 / 多边形禁飞区</li>';
      return;
    }
    list.innerHTML = '';
    for (const f of st.fences) {
      const li = document.createElement('li');
      li.className = 'lv-fence';
      li.dataset.id = f.id;
      const meta = f.type === 'circle'
        ? '圆形 · 半径 ' + Math.round(f.r) + ' m · ' + Geo.formatDD({ lat: f.lat, lon: f.lon }, 4)
        : '多边形 · ' + f.pts.length + ' 顶点 · ' + Math.round(Geo.polyAreaM2(f.pts)) + ' m²';
      li.innerHTML = '<span class="ico">' + (FENCE_ICON[f.type] || '◇') + '</span>'
        + '<div class="main"><b>' + esc(f.name) + '</b><em>' + esc(meta) + '</em></div>'
        + '<button class="del" title="删除该围栏" data-del="' + esc(f.id) + '">×</button>';
      list.appendChild(li);
    }
  }

  function describeItem(it) {
    const pos = (isFinite(it.lat) && isFinite(it.lon)) ? Geo.formatDD({ lat: it.lat, lon: it.lon }, 5) : '';
    return (it.z ? '高度 ' + Math.round(it.z) + ' m · ' : '') + pos;
  }

  function renderMissionList() {
    const list = $('lvMissionList');
    if (!list) return;
    const note = $('lvMissionNote');
    const items = st.mission ? st.mission.items : [];
    const uploadedNow = !!(st.mission && st.uploadedSig === st.mission.sig);
    if (note) {
      if (!items.length) note.textContent = '未规划';
      else if (uploadedNow) note.textContent = '已上传 · ' + items.length + ' 项';
      else note.textContent = st.uploadedSig && st.uploadedSig !== st.mission.sig ? '本地已改动 · 待重新上传' : '本地航线 · 未上传';
    }
    list.innerHTML = '';
    if (!items.length) {
      list.innerHTML = '<li class="log-empty">暂无任务项 —— 在左侧规划航线后可上传到飞控</li>';
      return;
    }
    const cur = st.missionCurrent;
    items.forEach((it, i) => {
      const info = CMD_INFO[it.command] || ['任务项', 'CMD ' + it.command, 'wp'];
      let state = 'pending';
      if (uploadedNow) {
        if (st.reached[i] || (cur >= 0 && i < cur)) state = 'done';
        else if (i === cur) state = 'active';
      }
      const li = document.createElement('li');
      li.className = 'wp ' + state;
      li.dataset.kind = info[2];
      const label = it.command === 183
        ? '投放 · SERVO' + Math.round(it.param1 || 9) + '→' + Math.round(it.param2 || 1900)
        : info[0];
      li.innerHTML = '<span class="n">' + i + '</span>'
        + '<div class="main"><div class="name">' + label + ' <em>' + info[1] + '</em></div>'
        + '<div class="act">' + esc(describeItem(it)) + '</div></div>'
        + '<span class="st">' + (state === 'done' ? '已到达' : state === 'active' ? '执行中' : '待执行') + '</span>';
      list.appendChild(li);
    });
  }

  function setDisabled(ids, val) {
    for (const id of ids) { const el = $(id); if (el) el.disabled = !!val; }
  }

  function updateControls() {
    if (!st.fcu) {
      $('lvBtnConnectTxt').textContent = '连接飞控';
      $('lvBtnConnect').classList.add('primary'); $('lvBtnConnect').classList.remove('warn');
      $('lvFcNote').textContent = 'MAVLINK';
    } else {
      $('lvBtnConnectTxt').textContent = '断开连接';
      $('lvBtnConnect').classList.remove('primary'); $('lvBtnConnect').classList.add('warn');
      $('lvFcNote').textContent = st.kind === 'sim' ? 'VIRTUAL FCU' : st.kind === 'serial' ? 'WEB SERIAL' : 'WS BRIDGE';
    }
    const t = st.fcu ? st.fcu.state : null;
    const open = !!(t && t.link === 'open');
    const hb = !!(t && t.hbCount > 0);
    const armed = !!(t && t.armed);

    setDisabled(['lvBtnSetMode', 'lvBtnTakeoff', 'lvBtnGuide', 'lvBtnHover', 'lvBtnRtl', 'lvBtnLand',
      'lvBtnDrop', 'lvBtnDropReset', 'lvBtnReadParams', 'lvBtnWriteParams', 'lvBtnClearMission'], !open);
    setDisabled(['lvBtnArm'], !open || (hb && armed));
    setDisabled(['lvBtnDisarm'], !open || (hb && !armed));
    $('lvModeSel').disabled = !open;

    const upload = $('lvBtnUpload');
    upload.disabled = !open || !st.mission || st.uploading;
    const stale = !!(st.mission && st.uploadedSig && st.uploadedSig !== st.mission.sig);
    upload.textContent = st.uploading ? '上传中…' : stale ? '上传航线 *' : '上传航线';
    upload.title = stale ? '本地航线已改动，需重新上传到飞控' : '上传航线任务到飞控（MISSION_COUNT 握手）';
    $('lvBtnAuto').disabled = !open || !st.mission || st.uploading;

    const exp = $('lvBtnExportWpl');
    if (exp) exp.disabled = !st.mission;
  }

  /* ============================================================
   * 连接 / 断开
   * ============================================================ */
  function prettyErr(e) {
    let msg = (e && e.message) || String(e);
    if (e && e.name === 'NotFoundError') msg = '未选择串口设备（操作已取消）';
    return msg;
  }

  async function startClient(transport, vfcu, kind, label) {
    await disconnectFcu(true);
    const client = new FcuClient(transport, { linkTimeout: 3000 });
    st.fcu = client; st.vfcu = vfcu; st.transport = transport; st.kind = kind;
    st.tele = null; st.uploadedSig = ''; st.missionCurrent = -1; st.reached = {};
    st.trail = []; st.guide = null; st.uploading = false; st.uiSig = '';
    bindClient(client);
    log('info', '正在连接：' + label + ' …');
    try {
      await client.connect();
    } catch (e) {
      st.fcu = null; st.vfcu = null; st.transport = null; st.kind = null;
      try { await client.disconnect(); } catch (e2) { /* ignore */ }
      updateHud(null); updateControls();
      throw e;
    }
    st.tele = client.state;
    log('info', '链路已打开：' + label + ' · GCS sysid ' + client.gcsSysid + ' → FC sysid ' + client.targetSysid);
    updateHud(client.state); updateControls();

    setTimeout(() => {
      if (st.fcu === client && client.state.hbCount === 0) {
        log('warn', '4 秒内未收到飞控心跳：请检查串口 / 波特率、飞控 TELEM 口协议、桥接上游端口或 SITL 是否启动');
        toast('未收到飞控心跳，请检查链路', true);
      }
    }, 4200);
    setTimeout(() => {
      if (st.fcu !== client || client.state.link !== 'open') return;
      try { client.requestParams(); } catch (e) { /* ignore */ }
    }, 600);
    return client;
  }

  async function disconnectFcu(silent) {
    const client = st.fcu;
    st.fcu = null; st.vfcu = null; st.transport = null; st.kind = null;
    st.tele = null; st.uploadedSig = ''; st.missionCurrent = -1; st.reached = {};
    st.guide = null; st.uploading = false; st.uiSig = '';
    if (client) { try { await client.disconnect(); } catch (e) { /* ignore */ } }
    if (!silent) log('info', '已断开飞控连接');
    updateHud(null); renderMissionList(); updateControls();
  }

  function bindClient(client) {
    client.on('link', (s) => {
      if (st.fcu !== client) return;
      updateHud(s);
      if (s.link === 'lost') { toast('链路中断：飞控心跳丢失', true); renderMissionList(); }
    });
    client.on('telemetry', (s) => {
      if (st.fcu !== client) return;
      onTelemetry(s);
    });
    client.on('event', (e) => {
      if (st.fcu !== client) return;
      onClientEvent(e);
    });
    client.on('mission', (m) => {
      if (st.fcu !== client) return;
      onMissionEvent(m);
    });
  }

  function onClientEvent(e) {
    const text = (e && e.text) || '';
    if (/^STATUSTEXT:/.test(text)) {
      const body = text.replace(/^STATUSTEXT:\s*/, '');
      let cls = 'mav';
      if (/winch released/i.test(body)) cls = 'drop';
      else if (/Mission complete|Landed|Mission landing complete|Arming motors|Home position updated/i.test(body)) cls = 'ok';
      else if (/denied|failed|PreArm/i.test(body)) cls = 'warn';
      log(cls, '飞控: ' + body);
      return;
    }
    const lv = e && e.level;
    log(lv === 'err' ? 'danger' : lv === 'warn' ? 'warn' : lv === 'mav' ? 'mav' : 'info', text);
  }

  function onMissionEvent(m) {
    if (m.type === 'current') {
      st.missionCurrent = m.seq;
      renderMissionList();
      updateHud(st.tele);
      return;
    }
    if (m.type === 'reached') {
      st.reached[m.seq] = true;
      const it = st.mission && st.mission.items[m.seq];
      const nm = it ? ((CMD_INFO[it.command] || ['任务项'])[0]) : '任务项';
      log('ok', '到达任务项 #' + m.seq + ' · ' + nm);
      renderMissionList();
      if (m.seq === 0) toast('起飞完成');
      if (st.mission && m.seq === st.mission.items.length - 1) toast('任务序列执行完毕');
    }
  }

  function onTelemetry(s) {
    st.tele = s;
    const ll = droneLL();
    // 航迹
    if (ll && s.flying) {
      const last = st.trail[st.trail.length - 1];
      if (!last || Geo.haversine(last, ll) > 1.2) {
        st.trail.push({ lat: s.lat, lon: s.lon, alt: s.relAlt, t: Date.now() });
        if (st.trail.length > 1500) st.trail.shift();
      }
    }
    // 引导目标到达判定
    if (st.guide && ll) {
      const d = Geo.haversine(ll, st.guide);
      if (d < 3.5 && s.gs < 0.7) {
        log('ok', '已到达引导目标点（' + Geo.formatDD(st.guide, 6) + '）');
        toast('已到达引导目标点');
        st.guide = null;
      }
    }
    updateHud(s);
  }

  /* ============================================================
   * 遥测面板
   * ============================================================ */
  function hudState(t) {
    if (!st.fcu || !t) return ['未连接', '选择链路并连接飞控', 'idle'];
    if (t.link === 'lost') return ['链路中断', '心跳丢失 · 检查数传 / 串口 / 桥接', 'danger'];
    if (t.link !== 'open') return ['未连接', '选择链路并连接飞控', 'idle'];
    if (!t.hbCount) return ['等待心跳', '链路已打开 · 等待 HEARTBEAT', 'warn'];
    const armTag = t.armed ? 'ARMED' : 'DISARMED';
    if (t.armed) {
      if (t.relAlt < 0.3) return ['已解锁', armTag + ' · ' + t.mode + ' · 待起飞', 'warn'];
      if (t.mode === 'AUTO') return ['自动任务', armTag + ' · AUTO · 任务项 #' + Math.max(0, t.missionCurrent), 'run'];
      if (t.mode === 'RTL' || t.mode === 'SMART_RTL') return ['自动返航', armTag + ' · RTL · 返回起飞点', 'warn'];
      if (t.mode === 'LAND') return ['下降着陆', armTag + ' · LAND', 'warn'];
      if (t.mode === 'GUIDED') return [t.gs > 0.8 || Math.abs(t.vU) > 0.25 ? '引导飞行' : '引导悬停', armTag + ' · GUIDED · ' + Math.round(t.relAlt) + ' m', 'run'];
      if (t.mode === 'LOITER') return ['悬停等待', armTag + ' · LOITER', 'run'];
      return ['飞行中', armTag + ' · ' + t.mode, 'run'];
    }
    return ['地面待命', 'DISARMED · ' + t.mode, 'ok'];
  }

  function updateParamInputs(force) {
    if (!st.fcu) return;
    for (const k of ['WPNAV_SPEED', 'RTL_ALT', 'LAND_SPEED']) {
      const el = $('lvParam' + k);
      if (!el) continue;
      if (!force && document.activeElement === el) continue;
      const v = st.fcu.params[k];
      if (v == null) continue;
      const s = String(Math.round(v * 100) / 100);
      if (el.value !== s) el.value = s;
    }
  }

  function updateHud(t) {
    const s = (st.fcu && t) ? t : null;
    const hs = hudState(s);
    $('lvHudTitle').textContent = hs[0];
    $('lvHudSub').textContent = hs[1];
    const chip = $('lvChipState');
    chip.dataset.tone = hs[2];
    $('lvStateTxt').textContent = hs[0];
    $('lvModeTxt').textContent = s && s.hbCount ? s.mode : '--';
    $('lvArmTxt').textContent = s && s.hbCount ? (s.armed ? '已解锁' : '锁定') : '--';
    $('lvBattTxt').textContent = s && s.battery >= 0 ? s.battery + '%' : '--';
    $('lvSatsTxt').textContent = s && s.hbCount ? (s.sats + ' · ' + fixName(s.fix)) : '--';

    const hdg = s && isFinite(s.hdg) ? s.hdg : 0;
    $('lvOrbArrow').style.transform = 'rotate(' + hdg.toFixed(1) + 'deg)';
    const orb = $('lvOrb');
    const batt = s && s.battery >= 0 ? s.battery : 0;
    orb.className = 'hud-orb' + (batt > 0 && batt <= 15 ? ' low' : batt > 0 && batt <= 30 ? ' warn' : '');
    $('lvOrbRing').style.strokeDashoffset = String(119.4 * (1 - clamp(batt, 0, 100) / 100));

    const bEl = $('lvHudBatt'), fill = $('lvBattFill');
    if (s && s.battery >= 0) {
      bEl.textContent = s.battery + '%';
      bEl.className = s.battery <= 15 ? 'low' : s.battery <= 30 ? 'warn' : '';
      fill.style.width = clamp(s.battery, 0, 100) + '%';
      fill.className = 'battery-fill' + (s.battery <= 15 ? ' low' : s.battery <= 30 ? ' warn' : '');
    } else {
      bEl.textContent = '--'; bEl.className = '';
      fill.style.width = '0%'; fill.className = 'battery-fill';
    }
    $('lvVolt').textContent = s && s.voltage > 0 ? s.voltage.toFixed(2) + ' V' : '-- V';
    $('lvCurr').textContent = s && s.current >= 0 ? s.current.toFixed(1) + ' A' : '-- A';
    $('lvRate').textContent = s ? (s.rxRate || 0).toFixed(1) + ' pkt/s' : '-- pkt/s';

    $('lvTAlt').textContent = s ? s.relAlt.toFixed(1) : '0.0';
    $('lvTGs').textContent = s ? s.gs.toFixed(1) : '0.0';
    $('lvTVz').textContent = s ? s.vU.toFixed(1) : '0.0';
    $('lvTHdg').textContent = pad2(Math.round(hdg) % 360);
    $('lvTSats').textContent = s ? String(s.sats) : '0';
    $('lvTFix').textContent = s && s.hbCount ? fixName(s.fix) : '--';
    $('lvTCurr').textContent = s && s.current >= 0 ? s.current.toFixed(1) : '--';
    $('lvTHb').textContent = s ? String(s.hbCount) : '0';

    const sel = $('lvModeSel');
    if (s && s.hbCount && document.activeElement !== sel) {
      const m = s.mode === 'SMART_RTL' ? 'RTL' : s.mode;
      if (Array.prototype.some.call(sel.options, (o) => o.value === m) && sel.value !== m) sel.value = m;
    }
    updateParamInputs(false);

    const line = $('lvConnLine'), txt = $('lvConnTxt');
    if (!st.fcu || !s) { line.className = 'lv-conn'; txt.textContent = '未连接飞控'; }
    else if (s.link === 'lost') { line.className = 'lv-conn lost'; txt.textContent = '链路中断 · 心跳丢失，等待恢复…'; }
    else if (!s.hbCount) { line.className = 'lv-conn warn'; txt.textContent = '链路已打开 · 等待飞控心跳…'; }
    else { line.className = 'lv-conn on'; txt.textContent = '已连接 · ' + kindLabel(st.kind) + ' · sysid ' + s.sysid + ' · ' + s.mode; }

    const sig = (st.fcu ? 1 : 0) + '|' + (s ? s.link : '') + '|' + (s ? s.armed : '') + '|'
      + (s ? s.mode : '') + '|' + (s && s.hbCount > 0 ? 1 : 0) + '|' + (st.uploading ? 1 : 0);
    if (sig !== st.uiSig) { st.uiSig = sig; updateControls(); }
  }

  /* ============================================================
   * 飞控指令
   * ============================================================ */
  function requireLink() {
    if (!st.fcu) { toast('请先连接飞控', true); return false; }
    if (st.fcu.state.link !== 'open') { toast('链路未就绪（等待心跳或已中断）', true); return false; }
    return true;
  }
  function fail(e) {
    const msg = prettyErr(e);
    log('danger', msg);
    toast(msg, true);
  }

  async function setArmed(arm) {
    if (!requireLink()) return;
    try {
      if (arm) { await st.fcu.arm(); log('ok', '解锁指令已确认（ARM）'); toast('已发送解锁指令'); }
      else { await st.fcu.disarm(); log('ok', '上锁指令已确认（DISARM）'); toast('已发送上锁指令'); }
    } catch (e) { fail(e); }
  }

  async function applyMode(name) {
    if (!requireLink()) return;
    try {
      await st.fcu.setMode(name);
      log('ok', '飞行模式已切换：' + name);
      toast('飞行模式：' + name);
    } catch (e) { fail(e); }
  }

  async function doTakeoff() {
    if (!requireLink()) return;
    let alt = parseFloat($('lvTakeoffAlt').value);
    if (!isFinite(alt)) alt = 30;
    alt = clamp(Math.round(alt), 3, 120);
    $('lvTakeoffAlt').value = String(alt);
    try {
      if (st.fcu.state.mode !== 'GUIDED') {
        await st.fcu.setMode('GUIDED');
        log('info', '已切到 GUIDED 模式');
      }
      await st.fcu.takeoff(alt);
      log('ok', '起飞指令已确认：目标高度 ' + alt + ' m AGL');
      toast('起飞：爬升至 ' + alt + ' m');
      st.guide = null;
    } catch (e) { fail(e); }
  }

  async function guideTo(ll, altRel) {
    if (!requireLink()) return;
    const alt = altRel != null ? altRel : st.params.alt;
    const from = droneLL();
    const dist = from ? Geo.haversine(from, ll) : 0;
    try {
      if (st.fcu.state.mode !== 'GUIDED') {
        await st.fcu.setMode('GUIDED');
        log('info', '已切到 GUIDED 模式');
      }
      await st.fcu.reposition(ll.lat, ll.lon, alt);
      st.guide = { lat: ll.lat, lon: ll.lon, alt: alt, at: Date.now() };
      log('ok', '引导目标：' + Geo.formatDD(ll, 6) + ' · 相对高度 ' + alt + ' m · 距当前 ' + fmtDist(dist));
      toast('引导飞行：前往目标点（' + alt + ' m）');
    } catch (e) { fail(e); }
  }

  async function doRtl() {
    if (!requireLink()) return;
    try {
      await st.fcu.rtl();
      st.guide = null;
      log('ok', '返航指令已确认：RTL');
      toast('返航：返回起飞点并自动降落');
    } catch (e) { fail(e); }
  }
  async function doLand() {
    if (!requireLink()) return;
    try {
      await st.fcu.land();
      st.guide = null;
      log('ok', '降落指令已确认：LAND');
      toast('原地降落');
    } catch (e) { fail(e); }
  }
  async function doServo(pwm) {
    if (!requireLink()) return;
    try {
      await st.fcu.servo(9, pwm);
      log(pwm >= 1500 ? 'drop' : 'ok', '舵机指令已确认：SERVO9 = ' + pwm + (pwm >= 1500 ? '（释放投放机构）' : '（复位锁扣）'));
      toast(pwm >= 1500 ? '投放机构已释放（SERVO9=1900）' : '舵机已复位（SERVO9=1100）');
    } catch (e) { fail(e); }
  }

  async function uploadMission(quiet) {
    if (!requireLink()) return false;
    if (!st.mission) { toast('请先规划航线', true); return false; }
    if (st.uploading) return false;
    st.uploading = true; updateControls();
    try {
      const res = await st.fcu.uploadMission(st.mission.items);
      st.uploadedSig = st.mission.sig;
      st.missionCurrent = -1; st.reached = {};
      log('ok', '航线已上传：' + res.count + ' 个任务项写入飞控（MISSION_ACK ACCEPTED）');
      if (!quiet) toast('航线已上传：' + res.count + ' 个任务项');
      return true;
    } catch (e) {
      fail(e);
      return false;
    } finally {
      st.uploading = false;
      renderMissionList();
      updateControls();
      updateHud(st.tele);
    }
  }

  async function executeMission() {
    if (!requireLink()) return;
    if (!st.mission) { toast('请先规划航线', true); return; }
    if (st.uploadedSig !== st.mission.sig) {
      const ok = await uploadMission(true);
      if (!ok) return;
    }
    try {
      if (!st.fcu.state.armed) {
        try { await st.fcu.arm(); log('ok', '解锁指令已确认（ARM）'); }
        catch (e) { log('warn', '解锁未确认：' + prettyErr(e)); }
      }
      await st.fcu.setMode('AUTO');
      st.missionCurrent = 0; st.reached = {};
      log('ok', '已切换到 AUTO：飞控按任务序列自动飞行（' + st.mission.items.length + ' 项）');
      toast('AUTO 自动任务已启动');
    } catch (e) { fail(e); }
    renderMissionList(); updateControls();
  }

  async function clearMission() {
    if (!requireLink()) return;
    try {
      await st.fcu.clearMission();
      st.uploadedSig = ''; st.missionCurrent = -1; st.reached = {};
      log('ok', '飞控任务已清除（MISSION_CLEAR_ALL）');
      toast('飞控任务已清除');
    } catch (e) { fail(e); }
    renderMissionList(); updateControls(); updateHud(st.tele);
  }

  function readParams() {
    if (!requireLink()) return;
    try { st.fcu.requestParams(); log('info', '已请求参数列表（PARAM_REQUEST_LIST）…'); } catch (e) { fail(e); }
    setTimeout(() => updateParamInputs(true), 500);
  }

  async function writeParams() {
    if (!requireLink()) return;
    let done = 0;
    const bad = [];
    for (const k of ['WPNAV_SPEED', 'RTL_ALT', 'LAND_SPEED']) {
      const el = $('lvParam' + k);
      const v = parseFloat(el.value);
      if (!isFinite(v)) { bad.push(k + ' 数值无效'); log('warn', '参数 ' + k + ' 数值无效，已跳过'); continue; }
      try {
        const got = await st.fcu.setParam(k, v);
        done++;
        log('ok', 'PARAM ' + k + ' = ' + got + '（已由飞控回读确认）');
      } catch (e) { bad.push(k + ': ' + prettyErr(e)); log('danger', k + ' 写入失败：' + prettyErr(e)); }
    }
    if (done) { toast('参数已写入 ' + done + ' 项'); log('ok', '参数写入完成：' + done + ' 项'); }
    if (bad.length) toast(bad[0], true);
    setTimeout(() => updateParamInputs(true), 300);
  }

  /* ============================================================
   * 地图交互
   * ============================================================ */
  function resizeMap() {
    if (!st.map) return;
    const stage = $('lvStage');
    const w = stage.clientWidth, h = stage.clientHeight;
    if (w < 2 || h < 2) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (st.map.w === w && st.map.h === h && st.map.dpr === dpr) return;
    st.map.resize(w, h, dpr);
  }

  function fitAll() {
    if (!st.map) return;
    const pts = [st.home, st.drop];
    for (const f of st.fences) {
      if (f.type === 'circle') {
        const c = { lat: f.lat, lon: f.lon };
        pts.push(Geo.offset(c, f.r, f.r), Geo.offset(c, -f.r, -f.r));
      } else if (f.pts) for (const p of f.pts) pts.push(p);
    }
    const d = droneLL();
    if (d) pts.push(d);
    st.map.fitBounds(pts, 84, 18);
  }

  function focusFence(f) {
    const pts = [];
    if (f.type === 'circle') {
      const c = { lat: f.lat, lon: f.lon };
      pts.push(Geo.offset(c, f.r * 1.5, f.r * 1.5), Geo.offset(c, -f.r * 1.5, -f.r * 1.5));
    } else for (const p of f.pts) pts.push(p);
    st.map.fitBounds(pts, 90, 18);
  }

  function setLayer(id) {
    if (!NavLayers[id] || !st.map) return;
    st.map.setLayer(id);
    st.layer = id;
    document.querySelectorAll('#lvLayerSeg button').forEach((b) => b.classList.toggle('on', b.dataset.layer === id));
    $('lvMapNote').textContent = 'ESRI ' + ({ sat: 'SATELLITE', street: 'DARK GRAY' }[id] || id.toUpperCase());
    const ly = NavLayers[id];
    log('info', '底图切换：' + ly.name + '（' + ly.attribution + '）' + (st.map.zoom > ly.maxZoom ? ' · 原生最大 z' + ly.maxZoom + '，当前超出部分自动放大显示' : ''));
  }

  function canvasPos(e) {
    const rect = $('lvMap').getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }
  function nearMarker(pos, ll, r) {
    if (!ll) return false;
    const p = st.map.latLonToScreen(ll.lat, ll.lon);
    return Math.hypot(p.x - pos.x, p.y - pos.y) <= (r || 15);
  }

  function setTool(tool) {
    if (!st.map) return;
    st.tool = tool;
    document.querySelectorAll('#lvTools .tool').forEach((b) => b.classList.toggle('on', b.dataset.tool === tool));
    if (st.draw && ((st.draw.type === 'poly') !== (tool === 'poly'))) st.draw = null;
    if (st.draw && st.draw.type === 'circle' && tool !== 'circle') st.draw = null;
    $('lvMap').style.cursor = tool === 'select' ? 'grab' : 'crosshair';
    if (TOOL_HINT[tool]) toast(TOOL_HINT[tool] + (tool === 'guide' ? '（高度 ' + Math.round(st.params.alt) + ' m）' : ''));
    $('lvStage').classList.add('tool-' + tool);
  }

  function syncVirtualHome() {
    if (st.vfcu && !st.vfcu.armed) {
      try { st.vfcu.setHome(st.home.lat, st.home.lon); } catch (e) { /* ignore */ }
    }
  }

  function addFence(f) {
    const n = st.fences.filter((x) => x.type === f.type).length + 1;
    f.id = 'f' + (++st.fenceSeq);
    f.name = f.type === 'circle' ? ('圆形禁飞区 ' + n) : ('多边形禁飞区 ' + n);
    st.fences.push(f);
    renderFenceList();
    log('info', '已添加' + f.name + (f.type === 'circle' ? '（半径 ' + Math.round(f.r) + ' m）' : '（' + f.pts.length + ' 个顶点，' + Math.round(Geo.polyAreaM2(f.pts)) + ' m²）'));
    toast('已添加' + f.name);
    replan(false);
  }

  function closePoly() {
    if (!st.draw || st.draw.type !== 'poly' || st.draw.pts.length < 3) {
      toast('多边形至少需要 3 个顶点', true);
      return;
    }
    const pts = st.draw.pts.slice();
    st.draw = null;
    setTool('select');
    addFence({ type: 'poly', pts: pts });
  }

  function handleMapClick(ll, pos, button) {
    if (button !== 0) return;
    switch (st.tool) {
      case 'home':
        st.home = { lat: ll.lat, lon: ll.lon };
        syncVirtualHome();
        setTool('select');
        updatePlanUI(); replan(false);
        log('info', '起飞点已设为 ' + Geo.formatDD(ll, 6) + ' · ' + Geo.formatUTM(ll.lat, ll.lon));
        toast('起飞点已更新');
        break;
      case 'drop':
        st.drop = { lat: ll.lat, lon: ll.lon };
        setTool('select');
        updatePlanUI(); replan(false);
        log('info', '投送点已设为 ' + Geo.formatDD(ll, 6) + '（距起飞点 ' + fmtDist(Geo.haversine(st.home, st.drop)) + '）');
        toast('投送点已更新');
        break;
      case 'guide':
        setTool('select');
        guideTo({ lat: ll.lat, lon: ll.lon });
        break;
      case 'poly': {
        if (!st.draw || st.draw.type !== 'poly') st.draw = { type: 'poly', pts: [] };
        const pts = st.draw.pts;
        if (pts.length >= 3) {
          const p0 = st.map.latLonToScreen(pts[0].lat, pts[0].lon);
          if (Math.hypot(p0.x - pos.x, p0.y - pos.y) <= 12) { closePoly(); break; }
        }
        const last = pts[pts.length - 1];
        if (!last || Geo.haversine(last, ll) > 4) {
          if (pts.length >= 24) { toast('多边形顶点过多（最多 24 个）', true); break; }
          pts.push({ lat: ll.lat, lon: ll.lon });
        }
        break;
      }
      default:
        break;
    }
  }

  function onPointerDown(e) {
    if (!st.map) return;
    const pos = canvasPos(e);
    const isLeft = e.button === 0;
    let d;
    if (isLeft && st.tool === 'select') {
      if (nearMarker(pos, st.home, 16)) d = { mode: 'home' };
      else if (nearMarker(pos, st.drop, 16)) d = { mode: 'drop' };
    }
    if (!d && isLeft && st.tool === 'circle') {
      const ll = st.map.screenToLatLon(pos.x, pos.y);
      st.draw = { type: 'circle', lat: ll.lat, lon: ll.lon, r: 0 };
      d = { mode: 'circle' };
    }
    if (!d) d = { mode: 'pan', button: e.button };
    d.x = pos.x; d.y = pos.y; d.startX = pos.x; d.startY = pos.y; d.moved = false;
    st.drag = d;
    try { $('lvMap').setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    if (e.button === 1) e.preventDefault();
  }

  function onPointerMove(e) {
    if (!st.map) return;
    const pos = canvasPos(e);
    const ll = st.map.screenToLatLon(pos.x, pos.y);
    st.cursor = { x: pos.x, y: pos.y, inside: true, ll: ll };
    const d = st.drag;
    if (!d) return;
    if (!d.moved && Math.hypot(pos.x - d.startX, pos.y - d.startY) > 4) d.moved = true;
    if (d.mode === 'pan') {
      if (d.moved) {
        st.map.panByPixels(pos.x - d.x, pos.y - d.y);
        d.x = pos.x; d.y = pos.y;
        $('lvStage').classList.add('panning');
      }
    } else if (d.mode === 'home' || d.mode === 'drop') {
      if (d.moved) {
        const p = { lat: ll.lat, lon: ll.lon };
        if (d.mode === 'home') { st.home = p; syncVirtualHome(); } else { st.drop = p; }
        d.x = pos.x; d.y = pos.y;
        st.planDirty = true;
        schedulePlan(140);
      }
    } else if (d.mode === 'circle' && st.draw) {
      st.draw.r = Geo.haversine({ lat: st.draw.lat, lon: st.draw.lon }, ll);
    }
  }

  function onPointerUp(e) {
    if (!st.map || !st.drag) return;
    const d = st.drag;
    st.drag = null;
    $('lvStage').classList.remove('panning');
    const pos = canvasPos(e);
    const ll = st.map.screenToLatLon(pos.x, pos.y);
    try { $('lvMap').releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }

    if (d.mode === 'circle') {
      const r = clamp(Math.round(st.draw && st.draw.r > 8 ? st.draw.r : 60), 10, 2000);
      const f = { type: 'circle', lat: st.draw.lat, lon: st.draw.lon, r: r };
      st.draw = null;
      setTool('select');
      addFence(f);
      return;
    }
    if (d.mode === 'pan' && !d.moved) {
      handleMapClick(ll, pos, d.button);
      return;
    }
    if ((d.mode === 'home' || d.mode === 'drop') && d.moved) {
      log('info', (d.mode === 'home' ? '起飞点' : '投送点') + '已移动到 ' + Geo.formatDD(ll, 6));
      updatePlanUI();
      replan(false);
    }
  }

  /* ============================================================
   * 地图绘制 (叠加层)
   * ============================================================ */
  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    if (ctx.roundRect) { ctx.roundRect(x, y, w, h, r); return; }
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  // 胶囊标签: (x, yBottom) 为底边中点或左下角
  function tag(ctx, x, yBottom, text, color, center) {
    const map = st.map;
    ctx.save();
    ctx.font = '600 10.5px "Cascadia Mono","Consolas","Microsoft YaHei",monospace';
    const tw = ctx.measureText(text).width;
    const w = tw + 12, h = 18;
    let tx = center ? x - w / 2 : x;
    tx = clamp(tx, 4, Math.max(4, map.w - w - 4));
    const ty = clamp(yBottom - h, 4, Math.max(4, map.h - h - 4));
    roundRect(ctx, tx, ty, w, h, 6);
    ctx.fillStyle = 'rgba(6,13,24,0.86)'; ctx.fill();
    ctx.strokeStyle = hexA(color, 0.5); ctx.lineWidth = 1; ctx.stroke();
    ctx.fillStyle = color; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillText(text, tx + 6, ty + h / 2 + 0.5);
    ctx.restore();
  }

  function drawFence(ctx, map, f, now, preview) {
    ctx.save();
    if (f.type === 'circle') {
      const p = map.latLonToScreen(f.lat, f.lon);
      const rpx = Math.max(1, f.r / map.metersPerPixel(f.lat));
      ctx.beginPath(); ctx.arc(p.x, p.y, rpx, 0, TAU);
      ctx.fillStyle = preview ? 'rgba(255,98,116,0.07)' : 'rgba(255,98,116,0.10)';
      ctx.fill();
      ctx.setLineDash([7, 5]); ctx.lineDashOffset = -(now / 90) % 12;
      ctx.strokeStyle = 'rgba(255,98,116,0.85)'; ctx.lineWidth = 1.6; ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(p.x - 5, p.y); ctx.lineTo(p.x + 5, p.y);
      ctx.moveTo(p.x, p.y - 5); ctx.lineTo(p.x, p.y + 5);
      ctx.strokeStyle = 'rgba(255,150,162,0.85)'; ctx.lineWidth = 1.2; ctx.stroke();
      if (st.show.labels && rpx > 16) {
        tag(ctx, p.x, p.y - rpx - 5, (f.name || '禁飞区') + ' · R ' + Math.round(f.r) + ' m', C.red, true);
      }
    } else if (f.pts && f.pts.length >= 3) {
      const sp = f.pts.map((q) => map.latLonToScreen(q.lat, q.lon));
      ctx.beginPath();
      ctx.moveTo(sp[0].x, sp[0].y);
      for (let i = 1; i < sp.length; i++) ctx.lineTo(sp[i].x, sp[i].y);
      ctx.closePath();
      ctx.fillStyle = 'rgba(255,98,116,0.10)'; ctx.fill();
      ctx.setLineDash([7, 5]); ctx.lineDashOffset = -(now / 90) % 12;
      ctx.strokeStyle = 'rgba(255,98,116,0.85)'; ctx.lineWidth = 1.6; ctx.stroke();
      ctx.setLineDash([]);
      for (const q of sp) {
        ctx.beginPath(); ctx.arc(q.x, q.y, 2.8, 0, TAU);
        ctx.fillStyle = 'rgba(255,150,162,0.95)'; ctx.fill();
      }
      if (st.show.labels) {
        const c = Geo.polyCentroidLL(f.pts);
        const cp = map.latLonToScreen(c.lat, c.lon);
        tag(ctx, cp.x, cp.y - 3, (f.name || '禁飞区') + ' · ' + Math.round(Geo.polyAreaM2(f.pts)) + ' m²', C.red, true);
      }
    }
    ctx.restore();
  }

  function drawPolyPreview(ctx, map) {
    const d = st.draw;
    const sp = d.pts.map((q) => map.latLonToScreen(q.lat, q.lon));
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(sp[0].x, sp[0].y);
    for (let i = 1; i < sp.length; i++) ctx.lineTo(sp[i].x, sp[i].y);
    ctx.strokeStyle = 'rgba(255,98,116,0.9)'; ctx.lineWidth = 1.6;
    ctx.setLineDash([6, 4]); ctx.stroke(); ctx.setLineDash([]);
    if (st.cursor.inside && st.cursor.ll) {
      const cp = map.latLonToScreen(st.cursor.ll.lat, st.cursor.ll.lon);
      const lastP = sp[sp.length - 1];
      ctx.beginPath(); ctx.moveTo(lastP.x, lastP.y); ctx.lineTo(cp.x, cp.y);
      ctx.strokeStyle = 'rgba(255,150,162,0.6)'; ctx.lineWidth = 1.2;
      ctx.setLineDash([3, 4]); ctx.stroke(); ctx.setLineDash([]);
      if (sp.length >= 3) {
        ctx.beginPath();
        ctx.moveTo(sp[0].x, sp[0].y);
        for (let i = 1; i < sp.length; i++) ctx.lineTo(sp[i].x, sp[i].y);
        ctx.lineTo(cp.x, cp.y); ctx.closePath();
        ctx.fillStyle = 'rgba(255,98,116,0.08)'; ctx.fill();
      }
    }
    sp.forEach((p, i) => {
      ctx.beginPath(); ctx.arc(p.x, p.y, i === 0 ? 5 : 3, 0, TAU);
      ctx.fillStyle = i === 0 ? 'rgba(255,98,116,0.95)' : 'rgba(255,180,190,0.95)'; ctx.fill();
      if (i === 0) { ctx.beginPath(); ctx.arc(p.x, p.y, 8, 0, TAU); ctx.strokeStyle = 'rgba(255,150,162,0.8)'; ctx.lineWidth = 1; ctx.stroke(); }
    });
    ctx.restore();
  }

  function drawPath(ctx, map, pts, color, lw, dashed, now, arrow) {
    if (!pts || pts.length < 2) return;
    const sp = pts.map((p) => map.latLonToScreen(p.lat, p.lon));
    ctx.save();
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    if (dashed) { ctx.setLineDash([7, 6]); ctx.lineDashOffset = -(now / 70) % 13; }
    ctx.beginPath();
    ctx.moveTo(sp[0].x, sp[0].y);
    for (let i = 1; i < sp.length; i++) ctx.lineTo(sp[i].x, sp[i].y);
    ctx.strokeStyle = 'rgba(4,10,20,0.62)'; ctx.lineWidth = lw + 2.6; ctx.stroke();
    ctx.strokeStyle = color; ctx.lineWidth = lw; ctx.stroke();
    ctx.setLineDash([]);
    if (arrow) {
      ctx.fillStyle = color;
      for (let i = 1; i < sp.length; i++) {
        const a = sp[i - 1], b = sp[i];
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        if (len < 64 || len > 2600) continue;
        const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
        if (mx < 10 || my < 10 || mx > map.w - 10 || my > map.h - 10) continue;
        const ang = Math.atan2(b.y - a.y, b.x - a.x);
        ctx.save();
        ctx.translate(mx, my); ctx.rotate(ang);
        ctx.beginPath();
        ctx.moveTo(5, 0); ctx.lineTo(-3.4, 3.4); ctx.lineTo(-1.4, 0); ctx.lineTo(-3.4, -3.4);
        ctx.closePath(); ctx.fill();
        ctx.restore();
      }
    }
    ctx.restore();
  }

  function drawStraightHint(ctx, map) {
    if (!st.home || !st.drop) return;
    const a = map.latLonToScreen(st.home.lat, st.home.lon);
    const b = map.latLonToScreen(st.drop.lat, st.drop.lon);
    ctx.save();
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
    ctx.strokeStyle = 'rgba(140,175,225,0.42)'; ctx.lineWidth = 1.4;
    ctx.setLineDash([4, 6]); ctx.stroke(); ctx.setLineDash([]);
    const d = Geo.haversine(st.home, st.drop);
    if (st.show.labels && Math.hypot(b.x - a.x, b.y - a.y) > 90) {
      tag(ctx, (a.x + b.x) / 2, (a.y + b.y) / 2 - 4, '直线 ' + fmtDist(d) + ' · 未规划', C.mut, true);
    }
    ctx.restore();
  }

  function drawTrail(ctx, map) {
    if (st.trail.length < 2) return;
    ctx.save();
    ctx.beginPath();
    for (let i = 0; i < st.trail.length; i++) {
      const p = map.latLonToScreen(st.trail[i].lat, st.trail[i].lon);
      if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
    }
    ctx.strokeStyle = 'rgba(4,10,20,0.55)'; ctx.lineWidth = 4; ctx.lineJoin = 'round'; ctx.stroke();
    ctx.strokeStyle = 'rgba(232,245,255,0.82)'; ctx.lineWidth = 1.6; ctx.setLineDash([6, 4]); ctx.stroke();
    ctx.restore();
  }

  function drawGuideTarget(ctx, map, now) {
    const g = st.guide;
    const p = map.latLonToScreen(g.lat, g.lon);
    const ll = droneLL();
    if (ll) {
      const d = map.latLonToScreen(ll.lat, ll.lon);
      ctx.save();
      ctx.beginPath(); ctx.moveTo(d.x, d.y); ctx.lineTo(p.x, p.y);
      ctx.strokeStyle = 'rgba(79,216,255,0.55)'; ctx.lineWidth = 1.4;
      ctx.setLineDash([5, 5]); ctx.lineDashOffset = -(now / 60) % 10; ctx.stroke();
      ctx.restore();
    }
    const pulse = 0.5 + 0.5 * Math.sin(now / 260);
    ctx.save();
    ctx.strokeStyle = C.cyan; ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.arc(p.x, p.y, 9 + pulse * 4, 0, TAU); ctx.stroke();
    ctx.beginPath(); ctx.arc(p.x, p.y, 3, 0, TAU); ctx.fillStyle = C.cyan; ctx.fill();
    ctx.beginPath();
    ctx.moveTo(p.x - 16, p.y); ctx.lineTo(p.x - 6, p.y); ctx.moveTo(p.x + 6, p.y); ctx.lineTo(p.x + 16, p.y);
    ctx.moveTo(p.x, p.y - 16); ctx.lineTo(p.x, p.y - 6); ctx.moveTo(p.x, p.y + 6); ctx.lineTo(p.x, p.y + 16);
    ctx.stroke();
    ctx.restore();
    if (st.show.labels) {
      const dist = ll ? ' · 距 ' + fmtDist(Geo.haversine(ll, g)) : '';
      tag(ctx, p.x, p.y - 24, '引导目标 · AGL ' + Math.round(g.alt) + ' m' + dist, C.cyan, true);
    }
  }

  function drawWaypointBadges(ctx, map) {
    if (!st.mission) return;
    const items = st.mission.items;
    const cur = st.missionCurrent;
    const up = st.uploadedSig === st.mission.sig;
    ctx.save();
    ctx.font = '700 9.5px "Cascadia Mono","Consolas",monospace';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    items.forEach((it, i) => {
      if (it.command !== 16) return;
      const p = map.latLonToScreen(it.lat, it.lon);
      if (p.x < -20 || p.y < -20 || p.x > map.w + 20 || p.y > map.h + 20) return;
      const done = up && (st.reached[i] || (cur >= 0 && cur > i));
      const active = up && cur === i;
      ctx.save();
      if (active) { ctx.shadowColor = 'rgba(79,216,255,0.9)'; ctx.shadowBlur = 12; }
      ctx.beginPath(); ctx.arc(p.x, p.y, 8.2, 0, TAU);
      ctx.fillStyle = active ? C.cyan : done ? 'rgba(63,224,162,0.22)' : 'rgba(7,16,30,0.88)';
      ctx.fill();
      ctx.strokeStyle = done ? C.green : active ? C.cyan : 'rgba(79,216,255,0.72)';
      ctx.lineWidth = 1.4; ctx.stroke();
      ctx.shadowBlur = 0;
      ctx.fillStyle = active ? '#04121f' : done ? '#8ff5cd' : '#c8ecff';
      ctx.fillText(String(i), p.x, p.y + 0.6);
      ctx.restore();
    });
    ctx.restore();
  }

  function drawHomeDrop(ctx, map) {
    const h = st.home, d = st.drop;
    if (h) {
      const p = map.latLonToScreen(h.lat, h.lon);
      ctx.save();
      ctx.beginPath(); ctx.arc(p.x, p.y, 10, 0, TAU);
      ctx.fillStyle = 'rgba(7,18,34,0.92)'; ctx.fill();
      ctx.strokeStyle = C.cyan; ctx.lineWidth = 1.8; ctx.stroke();
      ctx.beginPath(); ctx.arc(p.x, p.y, 14.5, 0, TAU);
      ctx.strokeStyle = 'rgba(79,216,255,0.28)'; ctx.lineWidth = 1; ctx.stroke();
      ctx.fillStyle = C.cyan; ctx.font = '700 10px "Cascadia Mono","Consolas",monospace';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('H', p.x, p.y + 0.6);
      ctx.restore();
      if (st.show.labels) {
        const takeoffIdx = 0;
        const landIdx = st.mission ? st.mission.items.length - 1 : -1;
        const txt = st.mission ? ('起飞 #' + takeoffIdx + ' · 降落 #' + landIdx) : '起飞点 / 返航点';
        tag(ctx, p.x, p.y + 40, txt, C.cyan, true);
      }
    }
    if (d) {
      const p = map.latLonToScreen(d.lat, d.lon);
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(Math.PI / 4);
      ctx.fillStyle = 'rgba(34,22,6,0.92)'; ctx.fillRect(-7, -7, 14, 14);
      ctx.strokeStyle = C.amber; ctx.lineWidth = 1.8; ctx.strokeRect(-7, -7, 14, 14);
      ctx.restore();
      if (st.show.labels) {
        let txt = '投送点';
        if (st.mission) {
          let si = -1;
          st.mission.items.forEach((it, i) => { if (it.command === 183) si = i; });
          txt = '投放 #' + si + ' · AGL ' + Math.round(st.params.dropAlt) + ' m';
        }
        tag(ctx, p.x, p.y + 40, txt, C.amber, true);
      }
    }
  }

  function drawDrone(ctx, map, now, ll) {
    const p = map.latLonToScreen(ll.lat, ll.lon);
    const t = st.tele;
    const hdg = t && isFinite(t.hdg) ? t.hdg : 0;
    const connected = !!(t && (t.link === 'open' || t.link === 'lost'));
    const col = connected ? C.cyan : C.mut;
    const pulse = 0.5 + 0.5 * Math.sin(now / 380);
    ctx.save();
    ctx.translate(p.x, p.y);
    const ringR = 14 + pulse * 9;
    ctx.beginPath(); ctx.arc(0, 0, ringR, 0, TAU);
    ctx.strokeStyle = hexA(col, 0.42 * (1 - pulse * 0.65)); ctx.lineWidth = 1.5; ctx.stroke();
    const g = ctx.createRadialGradient(0, 0, 2, 0, 0, 28);
    g.addColorStop(0, hexA(col, 0.30)); g.addColorStop(1, hexA(col, 0));
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(0, 0, 28, 0, TAU); ctx.fill();
    ctx.rotate(hdg * DEG);
    ctx.beginPath();
    ctx.moveTo(0, -11.5); ctx.lineTo(8, 8.5); ctx.lineTo(0, 4.4); ctx.lineTo(-8, 8.5);
    ctx.closePath();
    ctx.fillStyle = col; ctx.fill();
    ctx.strokeStyle = 'rgba(4,10,20,0.88)'; ctx.lineWidth = 1.2; ctx.stroke();
    ctx.restore();
    if (st.show.labels) {
      const alt = t && isFinite(t.relAlt) ? t.relAlt.toFixed(1) + ' m' : '--';
      tag(ctx, p.x, p.y - 23, '雁-01 · AGL ' + alt + ' · ' + pad2(Math.round(hdg) % 360) + '°', col, true);
    }
  }

  function drawOverlay(ctx, map, now) {
    if (st.show.fence) {
      for (const f of st.fences) drawFence(ctx, map, f, now, false);
      if (st.draw && st.draw.type === 'circle') {
        drawFence(ctx, map, { type: 'circle', lat: st.draw.lat, lon: st.draw.lon, r: Math.max(2, st.draw.r), name: '新围栏' }, now, true);
      }
    }
    if (st.draw && st.draw.type === 'poly' && st.draw.pts.length) drawPolyPreview(ctx, map);

    if (st.show.route) {
      if (st.mission) {
        drawPath(ctx, map, st.mission.outPath, C.cyan, 2.2, false, now, true);
        drawPath(ctx, map, st.mission.retPath, C.amber, 1.8, true, now, false);
      } else {
        drawStraightHint(ctx, map);
      }
    }
    if (st.show.trail && st.trail.length > 1) drawTrail(ctx, map);
    if (st.guide) drawGuideTarget(ctx, map, now);
    if (st.show.route) drawWaypointBadges(ctx, map);
    drawHomeDrop(ctx, map);
    const ll = droneLL();
    if (ll) drawDrone(ctx, map, now, ll);
  }

  /* ============================================================
   * 周期信息刷新
   * ============================================================ */
  function updateScaleBar() {
    const mpp = st.map.metersPerPixel();
    const cands = [5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000];
    let d = cands[0];
    for (const c of cands) { if (c / mpp <= 130) d = c; else break; }
    const px = clamp(Math.round(d / mpp), 20, 160);
    $('lvScaleBar').style.width = px + 'px';
    $('lvScaleTxt').textContent = d >= 1000 ? (d / 1000) + ' km' : d + ' m';
    $('lvCenterDD').textContent = Geo.formatDD(st.map.center, 5);
    $('lvCenterDMS').textContent = Geo.formatDMS(st.map.center);
    $('lvCenterUTM').textContent = Geo.formatUTM(st.map.center.lat, st.map.center.lon);
    $('lvCenterScale').textContent = '缩放 z' + st.map.zoom.toFixed(1) + ' · ' + mpp.toFixed(2) + ' m/px';
  }

  function updateCursorInfo() {
    const c = st.cursor;
    if (c.inside && c.ll) {
      const d = Geo.haversine(st.home, c.ll), b = Geo.bearing(st.home, c.ll);
      $('lvSbCursor').textContent = '光标 ' + Geo.formatDD(c.ll, 6) + ' · 距起飞点 ' + fmtDist(d) + ' · 方位 ' + pad2(Math.round(b) % 360) + '°';
    } else {
      $('lvSbCursor').textContent = '中心 ' + Geo.formatDD(st.map.center, 6) + ' · 缩放 ' + st.map.zoom.toFixed(1) + ' · ' + st.map.metersPerPixel().toFixed(2) + ' m/px';
    }
  }

  function updateLinkStats() {
    const el = $('lvSbLink');
    if (!el) return;
    if (st.fcu) el.textContent = 'RX ' + st.fcu.rxPackets + ' · TX ' + st.fcu.txPackets + ' · ' + (st.fcu.state.rxRate || 0).toFixed(1) + ' pkt/s';
    else el.textContent = 'RX 0 · TX 0';
  }

  function checkTiles(now) {
    if (now - st.lastTileCheck < 4000) return;
    st.lastTileCheck = now;
    const c = st.map.countErrors();
    if (c.error >= 3 && c.ok === 0) {
      if (!st.tileWarned) {
        st.tileWarned = true;
        log('warn', '底图瓦片加载失败（' + c.error + ' 张）：当前网络无法访问 Esri 地图服务，已降级为离线网格，导航与飞控功能不受影响');
        toast('地图瓦片离线，已降级为网格底图', true);
      }
    } else if (c.ok > 0 && st.tileWarned) {
      st.tileWarned = false;
      log('info', '底图瓦片已恢复加载');
    }
  }

  function frame(now) {
    requestAnimationFrame(frame);
    if (!st.active || !st.map) return;
    if (st.map.w < 2 || st.map.h < 2) resizeMap();
    st.map.render(now, drawOverlay);
    if (now - st.lastInfoAt > 160) {
      st.lastInfoAt = now;
      updateScaleBar();
      updateCursorInfo();
      updateLinkStats();
      const ck = $('lvClock');
      if (ck) ck.textContent = clockNow();
      checkTiles(now);
    }
  }

  /* ============================================================
   * 视图切换
   * ============================================================ */
  function enterLive() {
    document.body.classList.add('live');
    st.active = true;
    requestAnimationFrame(() => {
      resizeMap();
      if (!st.viewInit && st.map && st.map.w > 2) { st.viewInit = true; fitAll(); }
    });
    updateHud(st.tele);
    renderFenceList();
    renderMissionList();
    updatePlanUI();
    log('info', '进入实机操控 · 真实卫星地图 + MAVLink 操控（与任务仿真视图相互独立）');
    toast('已切换到实机操控');
  }

  function exitLive() {
    if (!document.body.classList.contains('live')) return;
    document.body.classList.remove('live');
    st.active = false;
    st.tool = 'select';
    st.draw = null;
    document.querySelectorAll('#lvTools .tool').forEach((b) => b.classList.toggle('on', b.dataset.tool === 'select'));
    $('lvMap').style.cursor = 'grab';
  }

  /* ============================================================
   * 连接弹窗
   * ============================================================ */
  function selectConnKind(kind) {
    st.connKind = kind;
    document.querySelectorAll('#connOpts .conn-opt').forEach((el) => el.classList.toggle('on', el.dataset.kind === kind));
    document.querySelectorAll('.conn-field').forEach((el) => { el.hidden = el.dataset.for !== kind; });
    const err = $('connErr'); if (err) err.textContent = '';
  }

  function openConn() {
    const serialOpt = document.querySelector('#connOpts .conn-opt[data-kind="serial"]');
    const sup = SerialTransport.supported();
    serialOpt.classList.toggle('disabled', !sup);
    if (!sup) serialOpt.querySelector('.main span').textContent = '当前浏览器不支持 Web Serial（需桌面版 Chrome / Edge）。仍可使用内置虚拟飞控或网络桥接。';
    if (st.map) $('connSimPos').textContent = Geo.formatDD(st.home, 5);
    selectConnKind(st.connKind);
    $('connModal').classList.add('open');
    $('connModal').setAttribute('aria-hidden', 'false');
    log('info', '打开「连接飞控」：可选 内置虚拟飞控 / USB 串口 / 网络桥接');
  }
  function closeConn() {
    $('connModal').classList.remove('open');
    $('connModal').setAttribute('aria-hidden', 'true');
  }

  async function doConnect() {
    const err = $('connErr'), btn = $('connGo');
    err.textContent = '';
    const kind = st.connKind;
    let transport, vfcu = null, label = '';
    try {
      if (kind === 'sim') {
        vfcu = new VirtualFcu({ lat: st.home.lat, lon: st.home.lon });
        transport = new LoopbackTransport(vfcu, { dt: 0.05 });
        label = '内置虚拟飞控（回环）@ ' + Geo.formatDD(st.home, 4);
      } else if (kind === 'serial') {
        const baud = parseInt($('connBaud').value, 10) || 115200;
        transport = new SerialTransport({ baudRate: baud });
        label = 'USB 串口 @' + baud;
      } else {
        const url = ($('connWsUrl').value || '').trim();
        if (!/^wss?:\/\/.+/i.test(url)) throw new Error('中继地址需以 ws:// 或 wss:// 开头，例如 ws://127.0.0.1:8765');
        transport = new WsTransport(url);
        label = '网络桥接 ' + url;
      }
    } catch (e) { err.textContent = prettyErr(e); return; }

    btn.disabled = true; btn.textContent = '连接中…';
    try {
      await startClient(transport, vfcu, kind, label);
      closeConn();
      toast('已连接：' + label);
      log('ok', '飞控已连接：' + label);
    } catch (e) {
      err.textContent = prettyErr(e);
    } finally {
      btn.disabled = false; btn.textContent = '连接';
    }
  }

  /* ============================================================
   * 导出
   * ============================================================ */
  function download(filename, text, mime) {
    try {
      const blob = new Blob([text], { type: (mime || 'text/plain') + ';charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename;
      document.body.appendChild(a); a.click();
      setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 500);
      toast('已导出 ' + filename);
    } catch (e) { toast('导出失败：' + e.message, true); }
  }

  function exportWpl() {
    if (!st.mission) { toast('尚未规划航线', true); return; }
    const lines = ['QGC WPL 110'];
    let seq = 0;
    const h = st.home;
    lines.push([seq++, 1, 0, 16, 0, 0, 0, 0, h.lat.toFixed(7), h.lon.toFixed(7), '0.0', 1].join('\t'));
    for (const it of st.mission.items) {
      lines.push([seq++, 0, it.frame == null ? 3 : it.frame, it.command,
        it.param1 || 0, it.param2 || 0, it.param3 || 0, it.param4 || 0,
        (+it.lat).toFixed(7), (+it.lon).toFixed(7), (+it.z || 0).toFixed(1),
        it.autocontinue == null ? 1 : it.autocontinue].join('\t'));
    }
    download('skywing_live_' + Date.now() + '.waypoints', lines.join('\n') + '\n', 'text/plain');
    log('info', 'MISSION_EXPORT format=QGC_WPL_110 items=' + (seq - 1));
  }

  /* ============================================================
   * 事件绑定
   * ============================================================ */
  const SLIDERS = [
    { id: 'lvAlt', key: 'alt', out: 'oLvAlt', fmt: (v) => Math.round(v) + ' m' },
    { id: 'lvDropAlt', key: 'dropAlt', out: 'oLvDropAlt', fmt: (v) => Math.round(v) + ' m' },
    { id: 'lvSpeed', key: 'speed', out: 'oLvSpeed', fmt: (v) => (+v).toFixed(1) + ' m/s' },
    { id: 'lvMargin', key: 'margin', out: 'oLvMargin', fmt: (v) => Math.round(v) + ' m' }
  ];

  function setSliderFill(el) {
    const min = +el.min, max = +el.max, v = +el.value;
    el.style.setProperty('--fill', (((v - min) / (max - min)) * 100).toFixed(1) + '%');
  }

  function bindSliders() {
    for (const s of SLIDERS) {
      const el = $(s.id);
      const apply = () => {
        st.params[s.key] = +el.value;
        $(s.out).textContent = s.fmt(el.value);
        setSliderFill(el);
        if (s.key === 'alt') updateGuideHint();
        schedulePlan(220);
      };
      el.value = st.params[s.key];
      $(s.out).textContent = s.fmt(el.value);
      setSliderFill(el);
      el.addEventListener('input', apply);
    }
  }

  function bindAll() {
    // 视图切换
    $('btnLive').addEventListener('click', enterLive);
    $('lvBtnBack').addEventListener('click', exitLive);
    $('lvBtnDesign').addEventListener('click', () => { const b = $('btnDesign'); if (b) b.click(); });

    // 地图图层
    $('lvLayerSeg').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-layer]');
      if (b) setLayer(b.dataset.layer);
    });

    // 坐标搜索
    $('lvBtnSearch').addEventListener('click', doSearch);
    $('lvSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doSearch(); } });

    // 定位快捷
    $('lvBtnLocateDrone').addEventListener('click', () => {
      const ll = droneLL();
      if (!ll) { toast('暂无无人机位置：尚未连接或尚未收到遥测', true); return; }
      st.map.setView(ll.lat, ll.lon, Math.max(st.map.zoom, 17));
      log('info', '视图已定位到无人机 ' + Geo.formatDD(ll, 6));
    });
    $('lvBtnLocateHome').addEventListener('click', () => {
      st.map.setView(st.home.lat, st.home.lon, Math.max(st.map.zoom, 17));
    });
    $('lvBtnFit').addEventListener('click', () => { fitAll(); toast('已适配航线与围栏范围'); });

    // 滑块
    bindSliders();

    // 规划 / 任务
    $('lvBtnPlan').addEventListener('click', () => replan(true));
    $('lvBtnUpload').addEventListener('click', () => uploadMission(false));
    $('lvBtnAuto').addEventListener('click', executeMission);
    $('lvBtnClearMission').addEventListener('click', clearMission);
    $('lvBtnExportWpl').addEventListener('click', exportWpl);

    // 围栏
    $('lvFenceList').addEventListener('click', (e) => {
      const del = e.target.closest('[data-del]');
      if (del) {
        const i = st.fences.findIndex((f) => f.id === del.dataset.del);
        if (i >= 0) {
          const f = st.fences.splice(i, 1)[0];
          renderFenceList();
          log('info', '已删除' + f.name);
          replan(false);
        }
        return;
      }
      const li = e.target.closest('.lv-fence');
      if (!li) return;
      const f = st.fences.find((x) => x.id === li.dataset.id);
      if (f) focusFence(f);
    });
    $('lvBtnClearFences').addEventListener('click', () => {
      if (!st.fences.length) { toast('当前没有电子围栏'); return; }
      st.fences = []; st.fenceSeq = 0;
      renderFenceList();
      log('info', '已清空全部电子围栏');
      toast('围栏已清空');
      replan(false);
    });

    // 地图工具与图层开关
    $('lvTools').addEventListener('click', (e) => {
      const b = e.target.closest('.tool');
      if (b) setTool(b.dataset.tool);
    });
    const lyMap = [['lvLyRoute', 'route'], ['lvLyTrail', 'trail'], ['lvLyFence', 'fence'], ['lvLyLabels', 'labels']];
    for (const [id, key] of lyMap) {
      $(id).addEventListener('change', (e) => { st.show[key] = e.target.checked; });
    }

    // 地图交互
    const cv = $('lvMap');
    cv.addEventListener('pointerdown', onPointerDown);
    cv.addEventListener('pointermove', onPointerMove);
    cv.addEventListener('pointerup', onPointerUp);
    cv.addEventListener('pointercancel', () => { st.drag = null; st.draw = st.draw && st.draw.type === 'poly' ? st.draw : null; $('lvStage').classList.remove('panning'); });
    cv.addEventListener('pointerleave', () => { st.cursor.inside = false; });
    cv.addEventListener('contextmenu', (e) => e.preventDefault());
    cv.addEventListener('wheel', (e) => {
      e.preventDefault();
      const pos = canvasPos(e);
      const dz = clamp(-e.deltaY * 0.0032, -1.2, 1.2);
      st.map.zoomAt(pos.x, pos.y, dz);
    }, { passive: false });
    cv.addEventListener('dblclick', (e) => {
      if (st.tool === 'poly') { if (st.draw && st.draw.pts.length >= 3) closePoly(); return; }
      const pos = canvasPos(e);
      st.map.zoomAt(pos.x, pos.y, 1);
    });
    $('lvZoomIn').addEventListener('click', () => st.map.zoomAt(st.map.w / 2, st.map.h / 2, 0.8));
    $('lvZoomOut').addEventListener('click', () => st.map.zoomAt(st.map.w / 2, st.map.h / 2, -0.8));
    $('lvZoomFit').addEventListener('click', fitAll);

    // 飞控指令按钮
    $('lvBtnConnect').addEventListener('click', () => {
      if (st.fcu) {
        if (st.fcu.state.armed) { toast('飞机处于解锁状态，请先上锁 / 降落后再断开链路', true); return; }
        disconnectFcu(false);
        return;
      }
      openConn();
    });
    $('lvBtnSetMode').addEventListener('click', () => applyMode($('lvModeSel').value));
    $('lvBtnArm').addEventListener('click', () => setArmed(true));
    $('lvBtnDisarm').addEventListener('click', () => setArmed(false));
    $('lvBtnTakeoff').addEventListener('click', doTakeoff);
    $('lvBtnGuide').addEventListener('click', () => setTool('guide'));
    $('lvBtnHover').addEventListener('click', () => applyMode('LOITER'));
    $('lvBtnRtl').addEventListener('click', doRtl);
    $('lvBtnLand').addEventListener('click', doLand);
    $('lvBtnDrop').addEventListener('click', () => doServo(1900));
    $('lvBtnDropReset').addEventListener('click', () => doServo(1100));
    $('lvBtnReadParams').addEventListener('click', readParams);
    $('lvBtnWriteParams').addEventListener('click', writeParams);
    $('lvTakeoffAlt').addEventListener('change', (e) => {
      let v = parseFloat(e.target.value); if (!isFinite(v)) v = 30;
      e.target.value = String(clamp(Math.round(v), 3, 120));
    });

    // 日志清空
    $('lvBtnClearLog').addEventListener('click', () => { $('lvLogList').innerHTML = ''; });

    // 连接弹窗
    $('connOpts').addEventListener('click', (e) => {
      const opt = e.target.closest('.conn-opt');
      if (!opt || opt.classList.contains('disabled')) return;
      const radio = opt.querySelector('input[type="radio"]');
      if (radio) radio.checked = true;
      selectConnKind(opt.dataset.kind);
    });
    $('connOpts').addEventListener('change', (e) => {
      if (e.target && e.target.name === 'connKind') selectConnKind(e.target.value);
    });
    $('connGo').addEventListener('click', doConnect);
    $('connModal').addEventListener('click', (e) => {
      if (e.target.hasAttribute && e.target.hasAttribute('data-close-conn')) closeConn();
    });
    $('connModal').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.id !== 'connWsUrl') { e.preventDefault(); doConnect(); }
    });

    // 窗口变化
    window.addEventListener('resize', () => { if (st.active) resizeMap(); });
    if (typeof ResizeObserver !== 'undefined') {
      try { new ResizeObserver(() => { if (st.active) resizeMap(); }).observe($('lvStage')); } catch (e) { /* ignore */ }
    }
  }

  function doSearch() {
    const raw = ($('lvSearch').value || '').trim();
    if (!raw) return;
    const ll = Geo.parseCoord(raw);
    if (!ll || !Geo.validLL(ll)) {
      toast('坐标格式无法识别：请输入「纬度, 经度」或 39°57\'39"N 116°21\'35"E', true);
      return;
    }
    st.map.setView(ll.lat, ll.lon, Math.max(st.map.zoom, 16));
    log('info', '定位到 ' + Geo.formatDD(ll, 6) + ' · ' + Geo.formatUTM(ll.lat, ll.lon));
    toast('已定位到 ' + Geo.formatDD(ll, 4));
    $('lvSearch').blur();
  }

  /* ============================================================
   * 键盘 (捕获阶段拦截, 避免与任务仿真视图快捷键冲突)
   * ============================================================ */
  function onKeyDown(e) {
    const tag = ((e.target && e.target.tagName) || '').toUpperCase();
    const k = (e.key || '').toLowerCase();
    // 输入控件: 仅处理 Esc 失焦, 其余按键交给控件本身
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
      if (k === 'escape') e.target.blur();
      return true;
    }
    // 按钮上的空格/回车保留原生激活行为
    if (tag === 'BUTTON' && (k === ' ' || k === 'enter')) return false;

    if (k === 'escape') {
      if (st.draw) { st.draw = null; setTool('select'); }
      else setTool('select');
      return true;
    }
    if (k === 'enter') {
      if (st.draw && st.draw.type === 'poly') { e.preventDefault(); closePoly(); }
      return true;
    }
    if (k === 'backspace') {
      if (st.draw && st.draw.type === 'poly' && st.draw.pts.length) { e.preventDefault(); st.draw.pts.pop(); }
      return true;
    }
    if (k === 'v') setTool('select');
    else if (k === 'h') setTool('home');
    else if (k === 'd') setTool('drop');
    else if (k === 'c') setTool('circle');
    else if (k === 'p') setTool('poly');
    else if (k === 'g') setTool('guide');
    else if (k === 'f') fitAll();
    else if (k === '1') setLayer('sat');
    else if (k === '2') setLayer('street');
    else if (k === '+' || k === '=') st.map.zoomAt(st.map.w / 2, st.map.h / 2, 0.6);
    else if (k === '-' || k === '_') st.map.zoomAt(st.map.w / 2, st.map.h / 2, -0.6);
    else if (k === ' ') e.preventDefault();
    return true;
  }

  function bindKeys() {
    window.addEventListener('keydown', (e) => {
      if (!document.body.classList.contains('live')) return;
      const designOpen = $('designModal').classList.contains('open');
      if (designOpen) return;                         // 设计说明弹层交给 app.js 处理 (Esc 关闭)
      const connOpen = $('connModal').classList.contains('open');
      if (connOpen) {
        if (e.key === 'Escape') { e.stopImmediatePropagation(); closeConn(); }
        return;
      }
      const handled = onKeyDown(e);
      if (handled) e.stopImmediatePropagation();
    }, true);
  }

  /* ============================================================
   * 初始化
   * ============================================================ */
  function init() {
    st.map = new NavMap($('lvMap'), { center: { lat: DEFAULT_CENTER.lat, lon: DEFAULT_CENTER.lon }, zoom: 16, layer: 'sat' });
    st.home = { lat: DEFAULT_CENTER.lat, lon: DEFAULT_CENTER.lon };
    st.drop = Geo.offset(st.home, 420, 230);
    // 示例禁飞区: 恰好压在起降点连线上, 用来演示绕行
    const fc = Geo.offset(st.home, 180, 60);
    st.fences = [{ id: 'f1', type: 'circle', lat: fc.lat, lon: fc.lon, r: 70, name: '示例禁飞区' }];
    st.fenceSeq = 1;

    bindAll();
    bindKeys();
    resizeMap();
    replan(false);

    log('info', 'LIVE OPS 就绪 · 真实瓦片地图 / WGS84 导航 / MAVLink v2 编解码');
    log('info', '点击右上角「连接飞控」：内置虚拟飞控（无需硬件）、USB 串口（Web Serial）或网络桥接（server/mavlink_bridge.py）');
    log('info', '已按默认起降点与 1 个示例禁飞区生成预览航线：往返 ' + fmtDist(st.mission ? st.mission.stats.total : 0) + ' · ' + (st.mission ? st.mission.items.length : 0) + ' 个任务项');
    updateHud(null);
    updatePlanUI();
    renderFenceList();
    requestAnimationFrame(frame);
    st.ready = true;
  }

  // 调试 / 自动化测试接口
  window.SkyLive = {
    state: st,
    enter: enterLive,
    exit: exitLive,
    replan: () => replan(false),
    fit: fitAll,
    upload: () => uploadMission(true),
    execute: executeMission,
    guideTo: guideTo,
    disconnect: () => disconnectFcu(false)
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
