/* ============================================================
 * 雁航 SkyWing GCS — 飞控客户端与链路传输 (fcu.js)
 * 传输层: LoopbackTransport(内置虚拟飞控) / SerialTransport(Web Serial USB 直连)
 *         / WsTransport(WebSocket 中继 → UDP/TCP 数传)
 * 协议层: FcuClient — 心跳、遥测状态机、命令重试与 ACK、模式切换、
 *         任务上传握手、参数读写、链路看门狗
 * ============================================================ */
(function (global) {
  'use strict';

  const MAV = global.MAV;

  /* ============================================================
   * 传输层
   * ============================================================ */

  // 内置虚拟飞控回环: 把客户端发出的字节直接喂给 VirtualFcu, 并回传其输出
  class LoopbackTransport {
    constructor(vfcu, opts) {
      opts = opts || {};
      this.vfcu = vfcu;
      this.manual = !!opts.manual;      // true: 不自动推进时间(测试用), 由外部调用 vfcu.tick
      this.dt = opts.dt || 0.05;
      this.onData = null;
      this.onClose = null;
      this.onError = null;
      this.timer = null;
      this.connected = false;
    }
    async connect() {
      this.connected = true;
      this.vfcu.onOutput = (bytes) => { if (this.onData) this.onData(bytes); };
      if (!this.manual) this.timer = setInterval(() => this.vfcu.tick(this.dt), this.dt * 1000);
    }
    send(bytes) {
      if (!this.connected) throw new Error('虚拟飞控未连接');
      this.vfcu.receive(bytes);
    }
    async disconnect() {
      if (this.timer) { clearInterval(this.timer); this.timer = null; }
      this.connected = false;
      this.vfcu.onOutput = null;
      if (this.onClose) this.onClose();
    }
  }

  // Web Serial (Chrome / Edge): USB 直连 Pixhawk / 数传电台
  class SerialTransport {
    constructor(opts) {
      this.options = opts || {};          // { baudRate } — FcuClient.connect() 不传参, 所以波特率在这里给定
      this.onData = null; this.onClose = null; this.onError = null;
      this.port = null; this.reader = null; this.writer = null;
      this._closing = false; this.info = null;
    }
    static supported() {
      return typeof navigator !== 'undefined' && !!navigator.serial;
    }
    async connect(opts) {
      if (!SerialTransport.supported()) throw new Error('当前浏览器不支持 Web Serial，请使用 Chrome / Edge (桌面版)');
      const baudRate = (opts && opts.baudRate) || this.options.baudRate || 115200;
      this.port = await navigator.serial.requestPort({});
      await this.port.open({ baudRate: baudRate, dataBits: 8, stopBits: 1, parity: 'none', bufferSize: 8192, flowControl: 'none' });
      this.info = this.port.getInfo ? this.port.getInfo() : {};
      this.writer = this.port.writable.getWriter();
      this._closing = false;
      this._readLoop();
    }
    async _readLoop() {
      try {
        while (this.port && this.port.readable && !this._closing) {
          this.reader = this.port.readable.getReader();
          try {
            for (;;) {
              const r = await this.reader.read();
              if (r.done) break;
              if (r.value && r.value.length && this.onData) this.onData(r.value);
            }
          } finally {
            try { this.reader.releaseLock(); } catch (e) { /* ignore */ }
            this.reader = null;
          }
        }
      } catch (err) {
        if (!this._closing && this.onError) this.onError(err);
      }
      if (!this._closing && this.onClose) this.onClose();
    }
    send(bytes) {
      if (!this.writer) throw new Error('串口未打开');
      this.writer.write(bytes).catch((err) => { if (this.onError) this.onError(err); });
    }
    async disconnect() {
      this._closing = true;
      try { if (this.reader) await this.reader.cancel(); } catch (e) { /* ignore */ }
      try { if (this.writer) { await this.writer.close(); } } catch (e) { /* ignore */ }
      try { if (this.writer) this.writer.releaseLock(); } catch (e) { /* ignore */ }
      try { if (this.port) await this.port.close(); } catch (e) { /* ignore */ }
      this.writer = null; this.port = null;
      if (this.onClose) this.onClose();
    }
  }

  // WebSocket 中继: 连接 server/mavlink_bridge.py, 由中继转发 UDP/TCP 上的 MAVLink 字节流
  class WsTransport {
    constructor(url) {
      this.url = url;
      this.ws = null;
      this.onData = null; this.onClose = null; this.onError = null;
      this._manualClose = false;
    }
    connect() {
      return new Promise((resolve, reject) => {
        let ws;
        try { ws = new WebSocket(this.url); } catch (e) { reject(new Error('中继地址无效: ' + this.url)); return; }
        ws.binaryType = 'arraybuffer';
        let settled = false;
        ws.onopen = () => { settled = true; this.ws = ws; resolve(); };
        ws.onerror = () => {
          if (!settled) { settled = true; reject(new Error('无法连接中继 ' + this.url + '（请先启动 server/mavlink_bridge.py）')); }
          else if (this.onError) this.onError(new Error('WebSocket 通信错误'));
        };
        ws.onclose = () => {
          this.ws = null;
          if (!settled) { settled = true; reject(new Error('中继连接被关闭')); return; }
          if (!this._manualClose && this.onClose) this.onClose();
        };
        ws.onmessage = (ev) => {
          const d = ev.data;
          if (d instanceof ArrayBuffer) { if (this.onData) this.onData(new Uint8Array(d)); }
          else if (typeof Blob !== 'undefined' && d instanceof Blob) d.arrayBuffer().then((b) => { if (this.onData) this.onData(new Uint8Array(b)); });
        };
      });
    }
    send(bytes) {
      if (!this.ws || this.ws.readyState !== 1) throw new Error('中继未连接');
      this.ws.send(bytes);
    }
    async disconnect() {
      this._manualClose = true;
      if (this.ws) { try { this.ws.close(); } catch (e) { /* ignore */ } this.ws = null; }
    }
  }

  /* ============================================================
   * FcuClient
   * ============================================================ */

  const ARM_FORCE_MAGIC = 21196;

  class FcuClient {
    constructor(transport, opts) {
      opts = opts || {};
      this.transport = transport;
      this.gcsSysid = opts.gcsSysid || 255;
      this.gcsCompid = opts.gcsCompid || 190;
      this.targetSysid = opts.targetSysid || 1;
      this.targetCompid = opts.targetCompid || 1;
      this.parser = new MAV.Parser();
      this.seq = 0;
      this.listeners = {};
      this.upload = null;
      this.pendingCmd = {};
      this.pendingParams = {};
      this.modeWaiters = [];
      this.params = {};
      this.txPackets = 0; this.rxPackets = 0; this.txBytes = 0; this.rxBytes = 0;
      this._timers = [];
      this._dirty = false;
      this._rate = { t: 0, pkts: 0, value: 0 };
      this.heartbeatInterval = opts.heartbeatInterval || 1000;
      this.linkTimeout = opts.linkTimeout || 3000;

      this.state = {
        link: 'closed', everConnected: false, lastHeartbeatAt: 0, lastRxAt: 0, hbCount: 0,
        sysid: 0, compid: 0, type: 0, autopilot: 0, mode: 'UNKNOWN', customMode: 0, baseMode: 0,
        armed: false, systemStatus: 0,
        lat: null, lon: null, altAMSL: 0, relAlt: 0, vN: 0, vE: 0, vU: 0, gs: 0, airspeed: 0,
        hdg: 0, yaw: 0, roll: 0, pitch: 0, climb: 0, throttle: 0,
        sats: 0, fix: 0, gpsEph: 99, voltage: -1, current: -1, battery: -1,
        missionCurrent: -1, home: null, flying: false, rxRate: 0
      };
    }

    /* ---------------- 事件 ---------------- */
    on(evt, fn) { (this.listeners[evt] = this.listeners[evt] || []).push(fn); return this; }
    off(evt, fn) {
      const a = this.listeners[evt];
      if (a) { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); }
      return this;
    }
    emit(evt, a, b) {
      const arr = this.listeners[evt];
      if (!arr) return;
      for (const fn of arr.slice()) { try { fn(a, b); } catch (e) { if (typeof console !== 'undefined') console.error(e); } }
    }
    _event(level, text) { this.emit('event', { level: level, text: text, at: Date.now() }); }

    /* ---------------- 连接生命周期 ---------------- */

    async connect() {
      this.transport.onData = (bytes) => this._rx(bytes);
      this.transport.onClose = () => this._onTransportClose();
      this.transport.onError = (err) => this._event('err', 'LINK ERROR: ' + ((err && err.message) || err));
      await this.transport.connect();
      const s = this.state;
      s.link = 'open'; s.everConnected = true;
      s.lastHeartbeatAt = Date.now();     // 给 3s 缓冲等待首个心跳
      this._rate = { t: Date.now(), pkts: this.rxPackets, value: 0 };
      this._event('info', 'LINK OPEN · 等待飞控心跳…');
      this.emit('link', s);

      this._timers.push(setInterval(() => this._sendHeartbeat(), this.heartbeatInterval));
      this._timers.push(setInterval(() => this._watchdog(), 250));
      this._timers.push(setInterval(() => this._flush(), 100));
      this._sendHeartbeat();
    }

    async disconnect() {
      for (const t of this._timers) clearInterval(t);
      this._timers = [];
      this._failAll('链路已断开');
      const s = this.state;
      const wasOpen = s.link !== 'closed';
      s.link = 'closed';
      try { await this.transport.disconnect(); } catch (e) { /* ignore */ }
      if (wasOpen) { this._event('info', 'LINK CLOSED · 已断开飞控连接'); this.emit('link', s); }
    }

    _onTransportClose() {
      const s = this.state;
      if (s.link === 'closed') return;
      s.link = 'closed';
      this._failAll('链路中断');
      this._event('err', 'LINK LOST · 传输链路已中断');
      this.emit('link', s);
    }

    _failAll(reason) {
      for (const cmd of Object.keys(this.pendingCmd)) {
        const p = this.pendingCmd[cmd];
        clearTimeout(p.timer);
        delete this.pendingCmd[cmd];
        p.reject(new Error(p.name + ' 失败：' + reason));
      }
      for (const id of Object.keys(this.pendingParams)) {
        const p = this.pendingParams[id];
        clearTimeout(p.timer);
        delete this.pendingParams[id];
        p.reject(new Error('设置参数 ' + id + ' 失败：' + reason));
      }
      for (const w of this.modeWaiters.slice()) {
        clearTimeout(w.timer);
        w.reject(new Error('切换模式 ' + w.name + ' 失败：' + reason));
      }
      this.modeWaiters = [];
      if (this.upload) this.upload.reject(new Error('任务上传失败：' + reason));
    }

    _watchdog() {
      const s = this.state, now = Date.now();
      if (s.link === 'open' && s.hbCount > 0 && now - s.lastHeartbeatAt > this.linkTimeout) {
        s.link = 'lost';
        this._event('err', 'HEARTBEAT TIMEOUT · 飞控心跳丢失 (>' + (this.linkTimeout / 1000) + 's)');
        this.emit('link', s);
        this._failAll('飞控心跳丢失');
      }
      const r = this._rate;
      if (now - r.t >= 1000) {
        r.value = Math.round(((this.rxPackets - r.pkts) * 1000) / (now - r.t) * 10) / 10;
        r.t = now; r.pkts = this.rxPackets;
        s.rxRate = r.value;
      }
    }

    _flush() {
      if (!this._dirty) return;
      this._dirty = false;
      this.emit('telemetry', this.state);
    }

    /* ---------------- 收发 ---------------- */

    _send(name, fields) {
      try {
        const bytes = MAV.frame(name, fields, { seq: (this.seq++) & 0xff, sysid: this.gcsSysid, compid: this.gcsCompid });
        this.transport.send(bytes);
        this.txPackets++; this.txBytes += bytes.length;
        return true;
      } catch (e) {
        this._event('err', '发送 ' + name + ' 失败: ' + e.message);
        return false;
      }
    }

    _sendHeartbeat() {
      this._send('HEARTBEAT', { custom_mode: 0, type: 6, autopilot: 8, base_mode: 0, system_status: 4, mavlink_version: 3 });
    }

    _rx(bytes) {
      this.rxBytes += bytes.length;
      let msgs;
      try { msgs = this.parser.push(bytes); } catch (e) { return; }
      for (const m of msgs) {
        this.rxPackets++;
        this.state.lastRxAt = Date.now();
        this._handle(m);
      }
    }

    _handle(m) {
      const s = this.state, f = m.fields;
      switch (m.name) {
        case 'HEARTBEAT': {
          if (f.type === 6 || m.sysid === this.gcsSysid) return;   // 忽略地面站心跳
          const wasLost = s.link !== 'open';
          if (wasLost) {
            s.link = 'open';
            if (s.everConnected && s.hbCount > 0) this._event('info', 'HEARTBEAT RESTORED · 链路恢复');
            this.emit('link', s);
          }
          if (!s.hbCount) {
            this.targetSysid = m.sysid;
            this.targetCompid = m.compid;
            s.sysid = m.sysid; s.compid = m.compid;
          }
          const prevMode = s.mode, prevArmed = s.armed;
          const armed = !!(f.base_mode & 128);
          const mode = MAV.modeName(f.autopilot, f.custom_mode, f.base_mode);
          s.lastHeartbeatAt = Date.now(); s.hbCount++;
          s.type = f.type; s.autopilot = f.autopilot; s.baseMode = f.base_mode;
          s.customMode = f.custom_mode; s.armed = armed; s.systemStatus = f.system_status;
          s.mode = mode;
          if (armed && !prevArmed) {
            if (isFinite(s.lat) && isFinite(s.lon)) s.home = { lat: s.lat, lon: s.lon };
          }
          if (!prevArmed && armed === false && prevArmed === true) { /* s.home 保留到下次解锁 */ }
          if (s.hbCount === 1 || mode !== prevMode || armed !== prevArmed) {
            this._event('mav', 'HEARTBEAT mode=' + mode + ' armed=' + (armed ? 1 : 0) + ' sysid=' + m.sysid + ' compid=' + m.compid);
          }
          this._resolveModeWaiter(mode);
          this._dirty = true;
          break;
        }
        case 'GLOBAL_POSITION_INT': {
          s.lat = f.lat / 1e7; s.lon = f.lon / 1e7;
          s.altAMSL = f.alt / 1000; s.relAlt = f.relative_alt / 1000;
          s.vN = f.vx / 100; s.vE = f.vy / 100; s.vU = -f.vz / 100;
          s.gs = Math.hypot(s.vN, s.vE);
          if (f.hdg !== 65535) s.hdg = f.hdg / 100;
          s.flying = s.relAlt > 0.3;
          this._dirty = true;
          break;
        }
        case 'VFR_HUD': {
          s.airspeed = f.airspeed; s.gs = f.groundspeed; s.climb = f.climb; s.throttle = f.throttle;
          s.altAMSL = f.alt;
          if (f.heading >= 0 && f.heading < 360) s.hdg = f.heading;
          this._dirty = true;
          break;
        }
        case 'ATTITUDE': {
          s.roll = f.roll * 180 / Math.PI; s.pitch = f.pitch * 180 / Math.PI; s.yaw = ((f.yaw * 180 / Math.PI) % 360 + 360) % 360;
          this._dirty = true;
          break;
        }
        case 'GPS_RAW_INT': {
          s.fix = f.fix_type; s.sats = f.satellites_visible; s.gpsEph = f.eph / 100;
          this._dirty = true;
          break;
        }
        case 'SYS_STATUS': {
          s.voltage = f.voltage_battery === 65535 ? -1 : f.voltage_battery / 1000;
          s.current = f.current_battery === -1 ? -1 : f.current_battery / 100;
          s.battery = f.battery_remaining;
          this._dirty = true;
          break;
        }
        case 'MISSION_CURRENT': {
          if (s.missionCurrent !== f.seq) {
            s.missionCurrent = f.seq;
            this.emit('mission', { type: 'current', seq: f.seq });
          }
          break;
        }
        case 'MISSION_ITEM_REACHED': {
          this._event('mav', 'MISSION_ITEM_REACHED wp=' + f.seq);
          this.emit('mission', { type: 'reached', seq: f.seq });
          break;
        }
        case 'MISSION_ACK': {
          this._event('mav', 'MISSION_ACK type=' + (MAV.MAV_MISSION_RESULT[f.type] || f.type));
          this._onMissionAck(f.type);
          break;
        }
        case 'MISSION_REQUEST_INT':
        case 'MISSION_REQUEST':
          this._serveMissionRequest(m);
          break;
        case 'COMMAND_ACK':
          this._onCommandAck(f);
          break;
        case 'STATUSTEXT': {
          const text = f.text;
          const lvl = f.severity <= 3 ? 'err' : (f.severity === 4 ? 'warn' : 'info');
          this._event('mav', 'STATUSTEXT: ' + text);
          this.emit('status', { severity: f.severity, level: lvl, text: text });
          break;
        }
        case 'PARAM_VALUE': {
          const id = String(f.param_id || '').toUpperCase();
          this.params[id] = f.param_value;
          const p = this.pendingParams[id];
          if (p) {
            clearTimeout(p.timer);
            delete this.pendingParams[id];
            p.resolve(f.param_value);
          }
          break;
        }
        default:
          break;
      }
    }

    /* ---------------- 命令 ---------------- */

    /**
     * 发送 COMMAND_LONG 并等待 COMMAND_ACK (含超时重发, confirmation 递增)
     * @returns {Promise<{command:number,result:number,ok:boolean}>}
     */
    commandLong(cmd, params, opts) {
      opts = opts || {};
      const name = opts.name || ('CMD_' + cmd);
      const p = params || [];
      if (this.pendingCmd[cmd]) return Promise.reject(new Error(name + ' 正在执行中，请稍候'));
      if (this.state.link !== 'open') return Promise.reject(new Error(name + ' 失败：飞控未连接'));
      const maxAttempts = opts.attempts == null ? 3 : opts.attempts;
      const timeoutMs = opts.timeout == null ? 1000 : opts.timeout;

      return new Promise((resolve, reject) => {
        let attempt = 0;
        const entry = {
          name: name, timer: 0,
          resolve: (v) => { delete this.pendingCmd[cmd]; resolve(v); },
          reject: (e) => { delete this.pendingCmd[cmd]; reject(e); }
        };
        const send = () => {
          attempt++;
          const ok = this._send('COMMAND_LONG', {
            target_system: this.targetSysid, target_component: this.targetCompid, command: cmd, confirmation: attempt - 1,
            param1: p[0] || 0, param2: p[1] || 0, param3: p[2] || 0, param4: p[3] || 0,
            param5: p[4] || 0, param6: p[5] || 0, param7: p[6] || 0
          });
          if (!ok) { entry.reject(new Error(name + ' 发送失败：链路不可用')); return; }
          if (attempt === 1) {
            const ps = p.map((v) => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : v)).join(',');
            this._event('mav', 'COMMAND_LONG cmd=' + cmd + ' ' + name + ' params=[' + ps + ']');
          }
          entry.timer = setTimeout(() => {
            if (this.pendingCmd[cmd] !== entry) return;
            if (attempt < maxAttempts) {
              this._event('warn', name + ' 未收到 COMMAND_ACK，重发 (' + attempt + '/' + (maxAttempts - 1) + ')');
              send();
            } else {
              entry.reject(new Error(name + ' 超时：飞控未应答（' + (timeoutMs * maxAttempts / 1000).toFixed(1) + 's）'));
            }
          }, timeoutMs);
        };
        this.pendingCmd[cmd] = entry;
        send();
      });
    }

    _onCommandAck(f) {
      this._event('mav', 'COMMAND_ACK command=' + f.command + ' result=' + (MAV.MAV_RESULT[f.result] || f.result));
      const pend = this.pendingCmd[f.command];
      if (!pend) return;
      if (f.result === 5) return;   // IN_PROGRESS: 继续等待最终结果
      clearTimeout(pend.timer);
      if (f.result === 0) pend.resolve({ command: f.command, result: 0, ok: true });
      else pend.reject(new Error(pend.name + ' 被飞控拒绝：' + (MAV.MAV_RESULT[f.result] || f.result)));
    }

    arm(force) { return this.commandLong(400, [1, force ? ARM_FORCE_MAGIC : 0], { name: force ? 'ARM_FORCE' : 'ARM' }); }
    disarm(force) { return this.commandLong(400, [0, force ? ARM_FORCE_MAGIC : 0], { name: force ? 'DISARM_FORCE' : 'DISARM' }); }
    takeoff(altM) { return this.commandLong(22, [0, 0, 0, 0, 0, 0, altM], { name: 'NAV_TAKEOFF', timeout: 1500 }); }
    land() { return this.commandLong(21, [0, 0, 0, 0, 0, 0, 0], { name: 'NAV_LAND' }); }
    rtl() { return this.commandLong(20, [0, 0, 0, 0, 0, 0, 0], { name: 'NAV_RTL' }); }
    // MAV_CMD_DO_REPOSITION: 引导飞行到指定经纬度与相对高度 (m, 相对起飞点); 需处于 GUIDED 且已解锁
    reposition(lat, lon, altRelM, yawDeg) {
      const useYaw = yawDeg != null && isFinite(yawDeg);
      return this.commandLong(192, [-1, useYaw ? 1 : 0, 0, useYaw ? yawDeg : 0, lat, lon, altRelM], { name: 'DO_REPOSITION', timeout: 1200 });
    }
    servo(channel, pwm) { return this.commandLong(183, [channel, pwm, 0, 0, 0, 0, 0], { name: 'DO_SET_SERVO' }); }
    setHomeHere() { return this.commandLong(179, [1, 0, 0, 0, 0, 0, 0], { name: 'DO_SET_HOME' }); }

    /* ---------------- 模式 ---------------- */

    setMode(name) {
      const id = MAV.COPTER_MODE_IDS[name];
      if (id == null) return Promise.reject(new Error('未知飞行模式: ' + name));
      if (this.state.link !== 'open') return Promise.reject(new Error('切换模式失败：飞控未连接'));
      if (this.state.mode === name) return Promise.resolve(name);
      return new Promise((resolve, reject) => {
        // 先登记等待者再发送, 避免飞控同步应答时错过模式变化
        const w = { name: name, resolve: resolve, reject: reject, timer: 0 };
        w.timer = setTimeout(() => {
          this.modeWaiters = this.modeWaiters.filter((x) => x !== w);
          reject(new Error('切换模式 ' + name + ' 超时（当前 ' + this.state.mode + '）'));
        }, 2500);
        this.modeWaiters.push(w);
        const ok = this._send('SET_MODE', {
          target_system: this.targetSysid, base_mode: 1 | (this.state.armed ? 128 : 0), custom_mode: id
        });
        if (!ok) {
          clearTimeout(w.timer);
          this.modeWaiters = this.modeWaiters.filter((x) => x !== w);
          reject(new Error('切换模式失败：链路不可用'));
          return;
        }
        this._event('mav', 'SET_MODE ' + name + ' (custom_mode=' + id + ')');
        if (this.state.mode === name) this._resolveModeWaiter(name);   // 心跳已先到
      });
    }

    _resolveModeWaiter(mode) {
      for (const w of this.modeWaiters.slice()) {
        if (w.name === mode) {
          clearTimeout(w.timer);
          this.modeWaiters = this.modeWaiters.filter((x) => x !== w);
          w.resolve(mode);
        }
      }
    }

    /* ---------------- 任务上传 ---------------- */

    /**
     * 上传航线任务 (任务项从 0 开始, 0 号通常为 NAV_TAKEOFF)
     * item: {command, frame=3, param1..4, lat, lon, z, autocontinue=1}
     */
    uploadMission(items) {
      if (!items || !items.length) return Promise.reject(new Error('任务为空'));
      if (items.length > 100) return Promise.reject(new Error('航点过多（最多 100 个）'));
      if (this.upload) return Promise.reject(new Error('任务传输正在进行中'));
      if (this.state.link !== 'open') return Promise.reject(new Error('任务上传失败：飞控未连接'));

      const norm = items.map((it, i) => ({
        seq: i, command: it.command, frame: it.frame == null ? 3 : it.frame,
        param1: +(it.param1 || 0), param2: +(it.param2 || 0), param3: +(it.param3 || 0), param4: +(it.param4 || 0),
        x: Math.round(it.lat * 1e7), y: Math.round(it.lon * 1e7), z: +(it.z || 0),
        autocontinue: it.autocontinue == null ? 1 : it.autocontinue
      }));

      return new Promise((resolve, reject) => {
        const up = {
          mode: 'upload', items: norm, count: norm.length, lastReq: null, retries: 0,
          timer: 0, totalTimer: 0,
          resolve: (v) => { this._endUpload(); resolve(v); },
          reject: (e) => { this._endUpload(); reject(e); }
        };
        this.upload = up;
        this._send('MISSION_COUNT', { count: up.count, target_system: this.targetSysid, target_component: this.targetCompid });
        this._event('mav', 'MISSION_COUNT count=' + up.count);
        up.totalTimer = setTimeout(() => { if (this.upload === up) up.reject(new Error('任务上传超时（20s 未完成）')); }, 20000);
        up.timer = setTimeout(() => this._uploadRetry(), 1200);
      });
    }

    _endUpload() {
      if (!this.upload) return;
      clearTimeout(this.upload.timer);
      clearTimeout(this.upload.totalTimer);
      this.upload = null;
    }

    _uploadRetry() {
      const up = this.upload;
      if (!up) return;
      up.retries++;
      if (up.retries > 5) { up.reject(new Error('任务上传失败：飞控无响应')); return; }
      if (up.lastReq == null) {
        this._send('MISSION_COUNT', { count: up.count, target_system: this.targetSysid, target_component: this.targetCompid });
        this._event('warn', 'MISSION_COUNT 未获响应，重发 (' + up.retries + ')');
      } else {
        const it = up.items[up.lastReq];
        if (it) this._sendItem(it, false);
        this._event('warn', 'MISSION_ITEM_INT seq=' + up.lastReq + ' 未获响应，重发 (' + up.retries + ')');
      }
      up.timer = setTimeout(() => this._uploadRetry(), 1200);
    }

    _sendItem(it, asV1) {
      if (asV1) {
        this._send('MISSION_ITEM', {
          param1: it.param1, param2: it.param2, param3: it.param3, param4: it.param4,
          x: it.x / 1e7, y: it.y / 1e7, z: it.z, seq: it.seq, command: it.command,
          target_system: this.targetSysid, target_component: this.targetCompid,
          frame: it.frame, current: 0, autocontinue: it.autocontinue
        });
      } else {
        this._send('MISSION_ITEM_INT', {
          param1: it.param1, param2: it.param2, param3: it.param3, param4: it.param4,
          x: it.x, y: it.y, z: it.z, seq: it.seq, command: it.command,
          target_system: this.targetSysid, target_component: this.targetCompid,
          frame: it.frame, current: 0, autocontinue: it.autocontinue
        });
      }
    }

    _serveMissionRequest(m) {
      const up = this.upload;
      if (!up || up.mode !== 'upload') return;
      const seq = m.fields.seq;
      this._event('mav', m.name + ' seq=' + seq);
      if (seq < 0 || seq >= up.count) {
        this._event('err', '飞控请求了越界航点 seq=' + seq);
        return;
      }
      const it = up.items[seq];
      up.lastReq = seq;
      up.retries = 0;
      clearTimeout(up.timer);
      up.timer = setTimeout(() => this._uploadRetry(), 1200);
      this._sendItem(it, m.name === 'MISSION_REQUEST');
    }

    _onMissionAck(type) {
      const up = this.upload;
      if (!up) return;
      if (up.mode === 'clear') {
        if (type === 0) up.resolve({ cleared: true });
        else up.reject(new Error('清除任务被拒绝：' + (MAV.MAV_MISSION_RESULT[type] || type)));
        return;
      }
      if (type === 0) up.resolve({ count: up.count });
      else up.reject(new Error('飞控拒绝任务：' + (MAV.MAV_MISSION_RESULT[type] || type)));
    }

    clearMission() {
      if (this.state.link !== 'open') return Promise.reject(new Error('清除任务失败：飞控未连接'));
      if (this.upload) return Promise.reject(new Error('任务传输正在进行中'));
      return new Promise((resolve, reject) => {
        const up = { mode: 'clear', timer: 0, totalTimer: 0, resolve: (v) => { this._endUpload(); resolve(v); }, reject: (e) => { this._endUpload(); reject(e); } };
        this.upload = up;
        this._send('MISSION_CLEAR_ALL', { target_system: this.targetSysid, target_component: this.targetCompid });
        this._event('mav', 'MISSION_CLEAR_ALL');
        up.timer = setTimeout(() => { if (this.upload === up) up.reject(new Error('清除任务超时')); }, 1500);
      });
    }

    /* ---------------- 参数 ---------------- */

    setParam(name, value) {
      const id = String(name || '').toUpperCase();
      if (!/^[A-Z0-9_]{1,16}$/.test(id)) return Promise.reject(new Error('参数名无效: ' + name));
      if (!isFinite(value)) return Promise.reject(new Error('参数值无效'));
      if (this.state.link !== 'open') return Promise.reject(new Error('写参数失败：飞控未连接'));
      return new Promise((resolve, reject) => {
        const existing = this.pendingParams[id];
        if (existing) { clearTimeout(existing.timer); delete this.pendingParams[id]; }
        // 先登记等待者再发送: 飞控可能在 send 返回前就已回送 PARAM_VALUE
        const p = {
          timer: 0,
          resolve: (v) => { delete this.pendingParams[id]; resolve(v); },
          reject: (e) => { delete this.pendingParams[id]; reject(e); }
        };
        p.timer = setTimeout(() => { if (this.pendingParams[id] === p) { delete this.pendingParams[id]; reject(new Error('写参数 ' + id + ' 超时')); } }, 1500);
        this.pendingParams[id] = p;
        const ok = this._send('PARAM_SET', {
          target_system: this.targetSysid, target_component: this.targetCompid,
          param_id: id, param_value: value, param_type: 9
        });
        if (!ok) {
          clearTimeout(p.timer);
          delete this.pendingParams[id];
          reject(new Error('写参数失败：链路不可用'));
          return;
        }
        this._event('mav', 'PARAM_SET ' + id + ' = ' + value);
      });
    }

    requestParams() {
      this._send('PARAM_REQUEST_LIST', { target_system: this.targetSysid, target_component: this.targetCompid });
    }
  }

  global.FcuClient = FcuClient;
  global.LoopbackTransport = LoopbackTransport;
  global.SerialTransport = SerialTransport;
  global.WsTransport = WsTransport;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { FcuClient: FcuClient, LoopbackTransport: LoopbackTransport, SerialTransport: SerialTransport, WsTransport: WsTransport };
  }
})(typeof window !== 'undefined' ? window : globalThis);
