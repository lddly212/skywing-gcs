/* ============================================================
 * 雁航 SkyWing GCS — 仿真内核 (sim.js)
 * 状态机: 起飞爬升 → 自主巡航 → 下降投送 → 悬停投放 → 爬升 → 返航 → 降落
 * 含: 质点运动学、能耗模型、风扰、动态威胁在线重规划、航点状态同步
 * ============================================================ */
(function (global) {
  'use strict';

  const P = global.Planner;
  const DEG = Math.PI / 180;

  const PHASE_LABEL = {
    IDLE: '待命', TAKEOFF: '起飞爬升', OUTBOUND: '自主巡航', DROP_DESCEND: '下降投送',
    DROPPING: '悬停投放', CLIMB: '爬升返航', RETURN: '返航巡航', LAND: '降落',
    DONE: '任务完成', FORCED_LAND: '迫降完成'
  };
  const PHASE_MODE = {
    IDLE: 'STANDBY', TAKEOFF: 'AUTO.TAKEOFF', OUTBOUND: 'AUTO.MISSION', DROP_DESCEND: 'AUTO.DELIVERY',
    DROPPING: 'AUTO.DELIVERY', CLIMB: 'AUTO.CLIMB', RETURN: 'AUTO.RTL', LAND: 'AUTO.LAND',
    DONE: 'DISARMED', FORCED_LAND: 'EMERGENCY'
  };
  const TERMINAL = { DONE: 1, FORCED_LAND: 1 };

  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const bearing = (dx, dy) => (Math.atan2(dx, dy) / DEG + 360) % 360;

  function angDelta(a, b) {
    let d = (b - a) % 360;
    if (d > 180) d -= 360;
    if (d < -180) d += 360;
    return d;
  }

  function distPointSeg(px, py, ax, ay, bx, by) {
    const vx = bx - ax, vy = by - ay;
    const L2 = vx * vx + vy * vy;
    let t = L2 > 1e-9 ? ((px - ax) * vx + (py - ay) * vy) / L2 : 0;
    t = clamp(t, 0, 1);
    return Math.hypot(px - (ax + vx * t), py - (ay + vy * t));
  }

  function fmtClock(sec) {
    const s = Math.max(0, Math.floor(sec));
    const mm = String(Math.floor(s / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    return mm + ':' + ss;
  }

  class Simulation {
    constructor(hooks) {
      this.hooks = hooks || {};
      this.phase = 'IDLE';
      this.running = false;
      this.paused = false;
      this.wps = [];
      this.wpRev = 0;
      this.history = [];
      this.trail = [];
      this.obstacles = [];
      this.mission = null;
      this.t = 0;
      this.replans = 0;
      this.drone = { x: 0, y: 0, alt: 0, vz: 0, speed: 0, gs: 0, heading: 0, battery: 100, mah: 0 };
      this._lastLog = '';
    }

    emit(type, text) {
      if (this.hooks.onEvent) this.hooks.onEvent(type, text, this.t);
    }

    /* ---------------- 航点工具 ---------------- */
    mkWp(o) {
      return Object.assign({ id: ++this._wpSeq, idx: 0, status: 'pending', reachedAt: null }, o);
    }
    pushWp(o) { const w = this.mkWp(o); this.wps.push(w); return w; }
    reindex() { this.wps.forEach((w, i) => { w.idx = i + 1; }); }
    wpById(id) {
      for (let i = 0; i < this.wps.length; i++) if (this.wps[i].id === id) return this.wps[i];
      return null;
    }

    /* ---------------- 装载任务 ---------------- */
    load(mission, obstacles) {
      this.mission = mission;
      this.obstacles = obstacles || [];
      this.cruiseAlt = mission.cruiseAlt;
      this.dropAlt = mission.dropAlt;
      this.cruiseSpeed = mission.speed;
      this.payload = mission.payload;
      this.wind = mission.wind;
      this.windDir = mission.windDir;
      this.margin = mission.margin;
      this.home = mission.home;
      this.drop = mission.drop;

      this.t = 0;
      this.replans = 0;
      this.running = false;
      this.paused = false;
      this.lowBatt = false;
      this.manualRth = false;
      this.rthAfterDrop = false;
      this.lastReplanT = -100;
      this.pkgOnboard = true;
      this.pkg = { state: 'onboard' };
      this.activeWpId = null;
      this._wpSeq = 0;

      const h0 = mission.outPath[1] || mission.drop;
      const p = (this.drone = {
        x: this.home.x, y: this.home.y, alt: 0, vz: 0, speed: 0, gs: 0,
        heading: bearing(h0.x - this.home.x, h0.y - this.home.y),
        energyUsed: 0, battery: 100, mah: 0
      });

      this.out = { path: P.clonePoints(mission.outPath), i: 0, wpIds: [] };
      this.ret = { path: P.clonePoints(mission.retPath), i: 0, wpIds: [] };

      this.wps = [];
      this.buildWaypoints();

      this.trail = [{ x: p.x, y: p.y, alt: 0, t: 0 }];
      this.history = [];
      this.histAcc = 0;
      this.trailAcc = 0;
      this.sampleHistory();

      this.phase = 'IDLE';
      this.wpRev++;
      this.emit('mav', 'HEARTBEAT mode=STANDBY armed=0 sysid=1 compid=1');
    }

    buildWaypoints() {
      const home = this.home;
      const takeoff = this.pushWp({
        kind: 'takeoff', x: home.x, y: home.y, alt: this.cruiseAlt,
        label: '起飞点', action: `垂直起飞 · 爬升至 ${this.cruiseAlt} m`
      });
      this.out.wpIds = [takeoff.id];
      const nOut = this.out.path.length;
      for (let k = 1; k < nOut; k++) {
        const q = this.out.path[k];
        const last = k === nOut - 1;
        const w = this.pushWp({
          kind: last ? 'delivery' : 'cruise', x: q.x, y: q.y,
          alt: last ? this.dropAlt : this.cruiseAlt,
          label: last ? '投送点' : '巡航航点',
          action: last ? `下降至 ${this.dropAlt} m · 悬停投放 · 爬升` : '自主巡航'
        });
        this.out.wpIds.push(w.id);
      }
      this.ret.wpIds = [null];
      const nRet = this.ret.path.length;
      for (let k = 1; k < nRet; k++) {
        const q = this.ret.path[k];
        const last = k === nRet - 1;
        const w = this.pushWp({
          kind: last ? 'land' : 'return', x: q.x, y: q.y,
          alt: last ? 0 : this.cruiseAlt,
          label: last ? '降落点' : '返航航点',
          action: last ? '垂直降落 · 任务结束' : '返航巡航'
        });
        this.ret.wpIds.push(w.id);
      }
      this.reindex();
    }

    /* ---------------- 清空 (规划失败时) ---------------- */
    clear() {
      this.running = false;
      this.paused = false;
      this.phase = 'IDLE';
      this.t = 0;
      this.replans = 0;
      this.wps = [];
      this.wpRev++;
      this.trail = [];
      this.history = [{ t: 0, alt: 0, gs: 0, batt: 100 }];
      this.out = { path: [], i: 0, wpIds: [] };
      this.ret = { path: [], i: 0, wpIds: [] };
      const hx = this.home ? this.home.x : 0, hy = this.home ? this.home.y : 0;
      this.drone = { x: hx, y: hy, alt: 0, vz: 0, speed: 0, gs: 0, heading: 0, battery: 100, mah: 0 };
      this.pkg = { state: 'onboard' };
      this.pkgOnboard = true;
      this.activeWpId = null;
      if (this.hooks.onFinish) { /* noop */ }
    }

    /* ---------------- 控制指令 ---------------- */
    start() {
      if (this.phase !== 'IDLE' || this.running) return false;
      this.running = true;
      this.paused = false;
      this.phase = 'TAKEOFF';
      const w0 = this.wps[0];
      if (w0) { w0.status = 'active'; this.activeWpId = w0.id; }
      this.wpRev++;
      const n = this.wps.length;
      this.emit('mav', 'HEARTBEAT mode=AUTO armed=1 sysid=1 compid=1');
      this.emit('mav', `MISSION_COUNT count=${n} target_system=1 target_component=1`);
      this.emit('mav', `MISSION_ACK type=MAV_MISSION_ACCEPTED (${n} items)`);
      this.emit('info', `任务开始：${n} 个航点，起飞爬升至 ${this.cruiseAlt} m`);
      return true;
    }

    setPaused(flag) {
      if (!this.running) return false;
      if (TERMINAL[this.phase]) return false;
      this.paused = !!flag;
      this.emit(this.paused ? 'warn' : 'info', this.paused ? '任务已暂停（HOLD）' : '任务继续执行');
      return true;
    }

    markRemainingSkipped() {
      for (const w of this.wps) {
        if (w.status === 'done' || w.status === 'skipped') continue;
        if (w.kind === 'takeoff' && (this.phase === 'TAKEOFF' || this.drone.alt > 0.5)) {
          w.status = 'done'; w.reachedAt = this.t; continue;
        }
        w.status = 'skipped';
      }
      this.activeWpId = null;
      this.wpRev++;
    }

    rth(reason) {
      if (!this.running || TERMINAL[this.phase]) return false;
      if (this.phase === 'RETURN' || this.phase === 'LAND') return false;
      if (this.phase === 'DROP_DESCEND' || this.phase === 'DROPPING') {
        this.rthAfterDrop = true;
        this.emit('warn', '处于投送作业窗口，投放完成后立即返航');
        return true;
      }
      const p = this.drone;
      this.manualRth = reason !== 'low-batt';
      this.markRemainingSkipped();
      this.buildReturnPath({ x: p.x, y: p.y });
      this.phase = 'RETURN';
      this.lastReplanT = this.t;
      const len = P.polyLength(this.ret.path);
      if (len < 6) { this.beginLanding(); return true; }
      const firstId = this.ret.wpIds[1];
      if (firstId != null) this.setActive(firstId);
      this.wpRev++;
      if (this.manualRth) {
        this.emit('warn', `收到 RTL 指令：中止任务，重新规划返航航线 ${len.toFixed(0)} m`);
        this.emit('mav', 'COMMAND_ACK: MAV_CMD_NAV_RETURN_TO_LAUNCH');
      } else {
        this.emit('warn', `低电量保护：自动返航 RTL ${len.toFixed(0)} m`);
      }
      return true;
    }

    setActive(id) {
      if (id == null) return;
      const w = this.wpById(id);
      if (!w || w.status === 'skipped') return;
      if (w.status === 'pending') w.status = 'active';
      this.activeWpId = w.id;
      this.wpRev++;
    }

    /* ---------------- 时间推进 ---------------- */
    step(dt) {
      if (!this.running || this.paused || TERMINAL[this.phase]) return;
      let remain = dt;
      let guard = 0;
      while (remain > 1e-6 && guard++ < 400) {
        const h = Math.min(0.05, remain);
        this.tick(h);
        remain -= h;
        if (TERMINAL[this.phase]) break;
      }
    }

    tick(h) {
      const p = this.drone;
      const prevX = p.x, prevY = p.y;

      this.t += h;
      p.vz = 0;

      switch (this.phase) {
        case 'TAKEOFF': {
          p.vz = 2.4; p.speed = 0; p.gs = 0;
          p.alt = Math.min(this.cruiseAlt, p.alt + 2.4 * h);
          if (p.alt >= this.cruiseAlt - 1e-4) { p.alt = this.cruiseAlt; this.beginOutbound(); }
          break;
        }
        case 'OUTBOUND': {
          p.alt = this.cruiseAlt;
          this.advanceLeg(this.out, h);
          if (TERMINAL[this.phase]) break;
          if (this.out.i >= this.out.path.length - 1) this.beginDrop();
          break;
        }
        case 'DROP_DESCEND': {
          p.speed = Math.max(0, p.speed - 3 * h); p.gs = 0; p.vz = -1.8;
          p.alt = Math.max(this.dropAlt, p.alt - 1.8 * h);
          if (p.alt <= this.dropAlt + 1e-4) { p.alt = this.dropAlt; p.vz = 0; this.beginDropping(); }
          break;
        }
        case 'DROPPING': {
          p.speed = 0; p.gs = 0; p.vz = 0;
          if (this.pkg.state === 'dropping' && this.t - this.pkg.t0 >= this.pkg.dur) this.completeDrop();
          break;
        }
        case 'CLIMB': {
          p.vz = 2.4; p.speed = 0;
          p.gs = 0;
          p.alt = Math.min(this.cruiseAlt, p.alt + 2.4 * h);
          if (p.alt >= this.cruiseAlt - 1e-4) { p.alt = this.cruiseAlt; p.vz = 0; this.beginReturn(); }
          break;
        }
        case 'RETURN': {
          if (p.alt < this.cruiseAlt - 0.05) {
            p.vz = 2.4; p.speed = 0; p.gs = 0;
            p.alt = Math.min(this.cruiseAlt, p.alt + 2.4 * h);
            break;
          }
          p.alt = this.cruiseAlt;
          this.advanceLeg(this.ret, h);
          if (TERMINAL[this.phase]) break;
          if (this.ret.i >= this.ret.path.length - 1) this.beginLanding();
          break;
        }
        case 'LAND': {
          p.speed = Math.max(0, p.speed - 3 * h); p.gs = 0; p.vz = -1.5;
          p.alt = Math.max(0, p.alt - 1.5 * h);
          if (p.alt <= 1e-4) { p.alt = 0; p.vz = 0; this.finish('DONE'); }
          break;
        }
        case 'FORCED_LAND': {
          p.speed = Math.max(0, p.speed - 3 * h); p.gs = 0; p.vz = -1.8;
          p.alt = Math.max(0, p.alt - 1.8 * h);
          if (p.alt <= 1e-4) { p.alt = 0; p.vz = 0; this.finish('FORCED_LAND'); }
          break;
        }
      }

      // 航向平滑
      const dx = p.x - prevX, dy = p.y - prevY;
      if (Math.hypot(dx, dy) > 1e-4) {
        const tgt = bearing(dx, dy);
        p.heading = (p.heading + angDelta(p.heading, tgt) * Math.min(1, 5 * h) + 360) % 360;
      }

      // 能耗 (与规划引擎共用功率模型)
      const Pw = P.power({ speed: p.speed, vz: p.vz, payload: this.payload, wind: this.wind, onboard: this.pkgOnboard });
      p.energyUsed += Pw * h;
      p.battery = Math.max(0, 100 * (1 - p.energyUsed / P.BATTERY_J));
      p.mah = (p.energyUsed / P.BATTERY_J) * P.FULL_MAH;

      if (TERMINAL[this.phase]) { this.sampleHistory(); return; }

      // 低电量 / 电量耗尽保护
      if (p.battery <= 0) {
        this.forceLand();
        return;
      }
      if (!this.lowBatt && p.battery < 20 && this.phase === 'OUTBOUND') {
        this.lowBatt = true;
        this.emit('warn', `电量 ${p.battery.toFixed(1)}% 低于 20%，触发低电量返航保护`);
        this.rth('low-batt');
      }

      // 动态威胁检测 (仅巡航航段)
      if (this.phase === 'OUTBOUND') this.checkThreat(this.out);
      else if (this.phase === 'RETURN') this.checkThreat(this.ret);

      // 航迹与曲线采样
      const last = this.trail[this.trail.length - 1];
      if (!last || Math.hypot(p.x - last.x, p.y - last.y) > 3 || this.t - last.t > 1.2) {
        this.trail.push({ x: p.x, y: p.y, alt: p.alt, t: this.t });
      }
      this.histAcc += h;
      if (this.histAcc >= 0.25) { this.histAcc = 0; this.sampleHistory(); }
    }

    sampleHistory() {
      const p = this.drone;
      this.history.push({ t: this.t, alt: p.alt, gs: p.gs, batt: p.battery });
      if (this.history.length > 4000) this.history.splice(0, 1000);
    }

    remaining(leg) {
      const p = this.drone, path = leg.path;
      let d = 0, px = p.x, py = p.y;
      for (let k = leg.i + 1; k < path.length; k++) {
        d += Math.hypot(path[k].x - px, path[k].y - py);
        px = path[k].x; py = path[k].y;
      }
      return d;
    }

    advanceLeg(leg, h) {
      const p = this.drone, path = leg.path;
      const remain = this.remaining(leg);
      if (remain <= 1e-6) { p.speed = Math.max(0, p.speed - 3 * h); p.gs = 0; return; }

      const vT = Math.min(this.cruiseSpeed, Math.sqrt(2 * 2.2 * remain) + 0.35);
      p.speed = p.speed + clamp(vT - p.speed, -2.8 * h, 2.2 * h);
      let move = Math.max(0, p.speed) * h;

      let guard = 0;
      while (move > 1e-9 && leg.i < path.length - 1 && guard++ < 200) {
        const b = path[leg.i + 1];
        const d = Math.hypot(b.x - p.x, b.y - p.y);
        if (d <= 1e-6) { leg.i++; this.onVertex(leg); continue; }
        if (move >= d) {
          p.x = b.x; p.y = b.y; move -= d; leg.i++; this.onVertex(leg);
        } else {
          p.x += ((b.x - p.x) / d) * move;
          p.y += ((b.y - p.y) / d) * move;
          move = 0;
        }
      }

      // 地速 = 空速 + 顺风分量
      const tgt = path[Math.min(leg.i + 1, path.length - 1)];
      let ux = tgt.x - p.x, uy = tgt.y - p.y;
      const ul = Math.hypot(ux, uy);
      let tail = 0;
      if (ul > 1e-6) {
        ux /= ul; uy /= ul;
        const wT = (this.windDir + 180) * DEG;
        tail = (Math.sin(wT) * ux + Math.cos(wT) * uy) * this.wind;
      }
      p.gs = Math.max(0.4, p.speed + tail);
    }

    onVertex(leg) {
      const final = leg.i >= leg.path.length - 1;
      const id = leg.wpIds[leg.i];
      const w = id != null ? this.wpById(id) : null;
      if (w && w.status !== 'skipped') {
        if (final && (w.kind === 'delivery' || w.kind === 'land')) {
          this.setActive(w.id);
        } else {
          w.status = 'done'; w.reachedAt = this.t;
          this.emit('mav', `MISSION_ITEM_REACHED wp=${w.idx} alt=${Math.round(w.alt)} m`);
          const nextId = leg.wpIds[leg.i + 1];
          if (nextId != null) this.setActive(nextId);
        }
      }
      this.wpRev++;
    }

    /* ---------------- 阶段切换 ---------------- */
    beginOutbound() {
      this.phase = 'OUTBOUND';
      const w0 = this.wps[0];
      if (w0 && w0.status !== 'done') { w0.status = 'done'; w0.reachedAt = this.t; }
      const firstId = this.out.wpIds[1];
      if (firstId != null) this.setActive(firstId);
      this.wpRev++;
      this.emit('info', `起飞完成，进入自主巡航 · 巡航高度 ${this.cruiseAlt} m · 空速 ${this.cruiseSpeed} m/s`);
    }

    beginDrop() {
      this.phase = 'DROP_DESCEND';
      this.setActive(this.out.wpIds[this.out.wpIds.length - 1]);
      this.emit('info', `抵达投送点上空，下降至投送高度 ${this.dropAlt} m`);
    }

    beginDropping() {
      this.phase = 'DROPPING';
      this.pkg = { state: 'dropping', t0: this.t, dur: 2.8 };
      this.emit('drop', '悬停稳定，绞盘开始下放物资…');
      this.emit('mav', 'COMMAND_LONG: MAV_CMD_DO_SET_SERVO param1=9 param2=1900');
    }

    completeDrop() {
      this.pkg = { state: 'delivered', x: this.drop.x, y: this.drop.y };
      this.pkgOnboard = false;
      const did = this.out.wpIds[this.out.wpIds.length - 1];
      const w = this.wpById(did);
      if (w) { w.status = 'done'; w.reachedAt = this.t; }
      this.phase = 'CLIMB';
      this.wpRev++;
      this.emit('ok', `物资已投放至投送点 · 投放高度 ${this.dropAlt} m · 载重 ${this.payload.toFixed(1)} kg`);
      this.emit('mav', 'COMMAND_ACK: MAV_CMD_DO_SET_SERVO result=ACCEPTED');
      this.emit('info', '收绳完毕，爬升回巡航高度准备返航');
    }

    beginReturn() {
      this.phase = 'RETURN';
      const len = P.polyLength(this.ret.path);
      if (len < 6) { this.beginLanding(); return; }
      const firstId = this.ret.wpIds[1];
      if (firstId != null) this.setActive(firstId);
      this.wpRev++;
      this.emit('info', `开始返航 · 返航航程 ${len.toFixed(0)} m · 预计 ${(len / this.cruiseSpeed).toFixed(0)} s`);
    }

    beginLanding() {
      this.phase = 'LAND';
      const lastId = this.ret.wpIds[this.ret.wpIds.length - 1];
      if (lastId != null) this.setActive(lastId);
      this.wpRev++;
      this.emit('info', '抵达起降点上空，开始垂直降落');
    }

    finish(phase) {
      this.phase = phase;
      this.running = false;
      this.paused = false;
      const p = this.drone;
      p.speed = 0; p.vz = 0; p.gs = 0;
      const lastId = this.ret.wpIds[this.ret.wpIds.length - 1];
      const w = this.wpById(lastId);
      if (w) { w.status = 'done'; w.reachedAt = this.t; }
      this.activeWpId = null;
      this.wpRev++;
      this.sampleHistory();
      if (phase === 'DONE') {
        this.emit('ok', `任务完成：物资已送达并安全返航 · 用时 ${fmtClock(this.t)} · 耗电 ${(100 - p.battery).toFixed(1)}%`);
        this.emit('mav', `HEARTBEAT mode=STANDBY armed=0 (mission complete, t=${this.t.toFixed(0)}s)`);
      } else {
        this.emit('danger', '电量耗尽，无人机已执行原地迫降，请立即前往回收');
      }
      if (this.hooks.onFinish) this.hooks.onFinish(phase, this);
    }

    forceLand() {
      const p = this.drone;
      p.battery = 0;
      p.speed = 0; p.gs = 0;
      this.markRemainingSkipped();
      this.phase = 'FORCED_LAND';
      this.emit('danger', '电池电量耗尽！动力丧失，执行原地迫降');
      this.emit('mav', 'STATUSTEXT: BATT_FS_CRT_LAND battery critical, forced landing');
    }

    /* ---------------- 返航路径重建 ---------------- */
    buildReturnPath(from) {
      const res = P.plan({
        start: from, goal: this.home, obstacles: this.obstacles,
        margin: this.margin, cell: P.WORLD.cell, heuristic: true, smooth: true
      });
      let pts = res.ok && res.points.length >= 2
        ? P.clonePoints(res.points)
        : [{ x: from.x, y: from.y }, { x: this.home.x, y: this.home.y }];
      pts[0] = { x: from.x, y: from.y };

      const wpIds = [null];
      for (let k = 1; k < pts.length; k++) {
        const last = k === pts.length - 1;
        const w = this.pushWp({
          kind: last ? 'land' : 'return', x: pts[k].x, y: pts[k].y,
          alt: last ? 0 : this.cruiseAlt,
          label: last ? '降落点' : '返航航点',
          action: last ? '垂直降落 · 任务结束' : '返航巡航'
        });
        wpIds.push(w.id);
      }
      this.ret = { path: pts, i: 0, wpIds: wpIds };
      this.reindex();
      this.wpRev++;
    }

    /* ---------------- 动态威胁: 检测与在线重规划 ---------------- */
    checkThreat(leg) {
      let mover = false;
      for (const o of this.obstacles) if (o.moving) { mover = true; break; }
      if (!mover) return;
      if (this.t - this.lastReplanT < 4.5) return;

      const p = this.drone;
      const look = Math.max(90, this.cruiseSpeed * 9);
      let acc = 0, ax = p.x, ay = p.y;
      for (let k = leg.i + 1; k < leg.path.length && acc < look; k++) {
        const b = leg.path[k];
        for (const o of this.obstacles) {
          if (!o.moving) continue;
          const d = distPointSeg(o.cx, o.cy, ax, ay, b.x, b.y);
          if (d < o.r + this.margin + 2) { this.replan(leg); return; }
        }
        acc += Math.hypot(b.x - ax, b.y - ay);
        ax = b.x; ay = b.y;
      }
    }

    replan(leg) {
      const p = this.drone;
      const target = leg.path[leg.path.length - 1];
      const res = P.plan({
        start: { x: p.x, y: p.y }, goal: target, obstacles: this.obstacles,
        margin: this.margin + 8, cell: P.WORLD.cell, heuristic: true, smooth: true
      });
      this.lastReplanT = this.t;
      if (!res.ok || res.points.length < 2) return;
      this.applyDetour(leg, res.points);
    }

    applyDetour(leg, pts) {
      const targetId = leg.wpIds[leg.wpIds.length - 1];

      // 被新航线替换掉的中间航点直接移除 (它们尚未到达)
      const dropIds = new Set();
      for (let k = leg.i + 1; k < leg.path.length - 1; k++) {
        const id = leg.wpIds[k];
        if (id == null) continue;
        const w = this.wpById(id);
        if (w && (w.status === 'pending' || w.status === 'active')) dropIds.add(id);
      }
      if (dropIds.size) this.wps = this.wps.filter((w) => !dropIds.has(w.id));

      // 新生成的规避航点插在目标航点之前
      const created = [];
      const newIds = [null];
      for (let k = 1; k < pts.length - 1; k++) {
        const w = this.mkWp({
          kind: 'detour', x: pts[k].x, y: pts[k].y, alt: this.cruiseAlt,
          label: '规避航点', action: '动态避障 · 在线重规划'
        });
        created.push(w); newIds.push(w.id);
      }
      newIds.push(targetId != null ? targetId : null);

      const targetIdx = targetId != null ? this.wps.findIndex((w) => w.id === targetId) : -1;
      if (created.length) {
        if (targetIdx >= 0) Array.prototype.splice.apply(this.wps, [targetIdx, 0].concat(created));
        else for (const w of created) this.wps.push(w);
      }
      this.reindex();

      const path = P.clonePoints(pts);
      path[0] = { x: this.drone.x, y: this.drone.y };
      leg.path = path;
      leg.wpIds = newIds;
      leg.i = 0;

      this.activeWpId = null;
      const firstNew = newIds.length > 1 ? newIds[1] : null;
      if (firstNew != null) this.setActive(firstNew);
      else if (targetId != null) this.setActive(targetId);

      this.replans++;
      this.lastReplanT = this.t;
      this.wpRev++;
      this.emit('warn', `动态威胁侵入航段 · 在线重规划 #${this.replans}：新航线 ${P.polyLength(path).toFixed(0)} m，新增规避航点 ${created.length} 个`);
      this.emit('mav', 'STATUSTEXT: Dynamic threat detected, replanning current segment');
      this.emit('mav', `MISSION_COUNT count=${this.wps.length} (segment re-upload)`);
    }

    /* ---------------- 遥测快照 ---------------- */
    snapshot() {
      const p = this.drone;
      const leg = (this.phase === 'RETURN' || this.phase === 'LAND') ? this.ret : this.out;
      let rem = 0;
      if (this.phase === 'OUTBOUND' || this.phase === 'RETURN') rem = this.remaining(leg);

      let totalRemain = 0;
      if (this.phase === 'OUTBOUND') totalRemain = rem + P.polyLength(this.ret.path);
      else if (this.phase === 'RETURN') totalRemain = rem;
      else if (this.phase === 'TAKEOFF' || this.phase === 'DROP_DESCEND' || this.phase === 'DROPPING' || this.phase === 'CLIMB') {
        totalRemain = P.polyLength(this.out.path) + P.polyLength(this.ret.path);
      }

      const gs = p.gs || 0;
      const eta = (this.phase === 'OUTBOUND' || this.phase === 'RETURN') && gs > 0.2 ? rem / gs : null;
      const ll = P.toLatLon(p.x, p.y);
      const batt = p.battery;

      return {
        t: this.t,
        phase: this.phase,
        label: PHASE_LABEL[this.phase] || this.phase,
        mode: (this.phase === 'RETURN' && this.manualRth) ? 'RTL' : (PHASE_MODE[this.phase] || '--'),
        alt: p.alt, vz: p.vz, airspeed: p.speed, gs: gs, heading: p.heading,
        battery: batt,
        voltage: 19.8 + 5.4 * Math.pow(Math.max(0, batt) / 100, 0.75),
        mah: p.mah,
        sats: 15 + Math.round(Math.sin(this.t * 0.11) * 1.4),
        link: Math.round(96 + Math.sin(this.t * 0.37) * 3),
        latency: 41 + Math.round(Math.sin(this.t * 0.53) * 7),
        rem: rem, totalRemain: totalRemain, eta: eta,
        lat: ll.lat, lon: ll.lon,
        payloadKg: this.pkgOnboard ? this.payload : 0,
        pkg: this.pkg,
        replans: this.replans,
        running: this.running, paused: this.paused,
        x: p.x, y: p.y
      };
    }
  }

  Simulation.PHASE_LABEL = PHASE_LABEL;
  Simulation.PHASE_MODE = PHASE_MODE;
  Simulation.fmtClock = fmtClock;
  global.Simulation = Simulation;
})(typeof window !== 'undefined' ? window : globalThis);
