/* ============================================================
 * 雁航 SkyWing GCS — 内置虚拟飞控 (vfcu.js)
 * 在浏览器/Node 内模拟一台运行 ArduCopter 的 Pixhawk:
 * 接收并应答真实 MAVLink v2 报文 (心跳/命令/任务协议/参数/舵机),
 * 输出与真机同构的遥测流。用于无硬件时演练「实机操控」全链路。
 * 物理: 以起飞点为原点的 ENU 平面质点运动, 限制水平/垂直速度与转向速率
 * ============================================================ */
(function (global) {
  'use strict';

  const MAV = global.MAV;
  const Geo = global.Geo;

  const CMD = { ARM: 400, TAKEOFF: 22, LAND: 21, RTL: 20, REPOSITION: 192, SET_SERVO: 183, SET_MODE: 176, SET_HOME: 179 };

  class VirtualFcu {
    constructor(opts) {
      opts = opts || {};
      this.sysid = opts.sysid || 1;
      this.compid = opts.compid || 1;
      this.groundAlt = opts.groundAlt == null ? 50 : opts.groundAlt;
      const lat0 = opts.lat == null ? 39.9608 : opts.lat;
      const lon0 = opts.lon == null ? 116.3597 : opts.lon;
      this.home = { lat: lat0, lon: lon0, altAMSL: this.groundAlt };

      // 相对起飞点的 ENU 位置 (m), x 向东 / y 向北
      this.x = 0; this.y = 0; this.relAlt = 0;
      this.vN = 0; this.vE = 0; this.vU = 0;
      this.yaw = 0;

      this.mode = 'STABILIZE';
      this.armed = false;
      this.behavior = { type: 'ground' };
      this.mission = [];
      this.missionIndex = 0;
      this.upload = null;
      this.servo = { 9: 1100 };

      // ArduCopter 参数 (与真机同名, 单位保持真实: WPNAV_SPEED 为 cm/s)
      this.params = {
        WPNAV_SPEED: 900, WPNAV_SPEED_UP: 250, WPNAV_SPEED_DN: 150,
        RTL_ALT: 6000, LAND_SPEED: 90, SYSID_MYGCS: 255
      };

      // 电池: 4S 5000mAh 默认
      this.cells = opts.cells || 4;
      this.capacityMah = opts.capacityMah || 5000;
      this.mah = this.capacityMah;
      this.currentA = 0;

      this.sats = 14;
      this.fix = 3;

      this.t = 0;
      this._seq = 0;
      this.onOutput = null;
      this.parser = new MAV.Parser();
      this.txBytes = 0; this.rxBytes = 0; this.rxMsgs = 0;
      this._tele = { hb: -1, gpi: -1, att: -1, hud: -1, sys: -1, gps: -1, cur: -1 };
      this._failsafe = { low: false, crit: false };
      this.autoTakeoff = opts.autoTakeoff !== false;
      this.lastGcsHeartbeat = -1e9;
    }

    /* ---------------- 对外接口 ---------------- */

    receive(bytes) {
      this.rxBytes += bytes.length;
      const msgs = this.parser.push(bytes);
      for (const m of msgs) { this.rxMsgs++; this._handle(m); }
    }

    tick(dt) {
      if (!(dt > 0)) return;
      this.t += dt;
      this._physics(dt);
      this._telemetry();
    }

    // 地面时移动起飞点 (用户在地图上重设 home)
    setHome(lat, lon) {
      if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return false;
      if (this.armed || this.relAlt > 0.5) return false;
      const cur = this.posLL();
      this.home = { lat: lat, lon: lon, altAMSL: this.groundAlt };
      const e = Geo.toENU(this.home, cur);
      this.x = e.x; this.y = e.y;
      this._sendGpi();
      return true;
    }

    posLL() { return Geo.fromENU(this.home, this.x, this.y); }
    pct() { return Math.max(0, Math.min(100, Math.round((this.mah / this.capacityMah) * 100))); }
    voltage() { return this.cells * (3.30 + 0.92 * (this.pct() / 100)) - this.currentA * 0.03; }

    /* ---------------- 遥测输出 ---------------- */

    _send(name, fields) {
      if (!this.onOutput) return;
      const bytes = MAV.frame(name, fields || {}, { seq: this._seq++ & 0xff, sysid: this.sysid, compid: this.compid });
      this.txBytes += bytes.length;
      this.onOutput(bytes);
    }

    _status(text, severity) {
      this._send('STATUSTEXT', { severity: severity == null ? 6 : severity, text: String(text).slice(0, 49) });
    }

    _modeId() { return MAV.COPTER_MODE_IDS[this.mode] == null ? 0 : MAV.COPTER_MODE_IDS[this.mode]; }

    _sendHb() {
      this._send('HEARTBEAT', {
        custom_mode: this._modeId(), type: 2, autopilot: 3,
        base_mode: 1 | (this.armed ? 128 : 0), system_status: this.armed ? 4 : 3, mavlink_version: 3
      });
    }

    _sendGpi() {
      const p = this.posLL();
      this._send('GLOBAL_POSITION_INT', {
        time_boot_ms: Math.round(this.t * 1000) >>> 0,
        lat: Math.round(p.lat * 1e7), lon: Math.round(p.lon * 1e7),
        alt: Math.round((this.groundAlt + this.relAlt) * 1000),
        relative_alt: Math.round(this.relAlt * 1000),
        vx: Math.round(this.vN * 100), vy: Math.round(this.vE * 100), vz: Math.round(-this.vU * 100),
        hdg: Math.floor(Geo.normDeg(this.yaw) * 100) % 36000
      });
    }

    _sendAtt() {
      this._send('ATTITUDE', {
        time_boot_ms: Math.round(this.t * 1000) >>> 0,
        roll: 0, pitch: 0, yaw: this.yaw * Geo.RAD,
        rollspeed: 0, pitchspeed: 0, yawspeed: 0
      });
    }

    _sendHud() {
      const gs = Math.hypot(this.vN, this.vE);
      this._send('VFR_HUD', {
        airspeed: gs, groundspeed: gs, alt: this.groundAlt + this.relAlt, climb: this.vU,
        heading: Math.round(Geo.normDeg(this.yaw)) % 360,
        throttle: !this.armed ? 0 : (this.relAlt > 0.1 ? 55 : 12)
      });
    }

    _sendSys() {
      const pct = this.pct();
      this._send('SYS_STATUS', {
        onboard_control_sensors_present: 0x0DF7FF, onboard_control_sensors_enabled: 0x0DF7FF,
        onboard_control_sensors_health: 0x0DF7FF, load: 180,
        voltage_battery: Math.round(this.voltage() * 1000), current_battery: Math.round(this.currentA * 100),
        drop_rate_comm: 0, errors_comm: 0, errors_count1: 0, errors_count2: 0, errors_count3: 0, errors_count4: 0,
        battery_remaining: pct
      });
    }

    _sendGps() {
      const p = this.posLL();
      const gs = Math.hypot(this.vN, this.vE);
      this._send('GPS_RAW_INT', {
        time_usec: Math.round(this.t * 1e6), fix_type: this.fix,
        lat: Math.round(p.lat * 1e7), lon: Math.round(p.lon * 1e7),
        alt: Math.round((this.groundAlt + this.relAlt) * 1000), eph: 80, epv: 120,
        vel: Math.round(gs * 100), cog: Math.floor(Geo.normDeg(this.yaw) * 100) % 36000,
        satellites_visible: this.sats
      });
    }

    _telemetry() {
      const t = this.t, T = this._tele;
      if (t - T.hb >= 1.0) { this._sendHb(); T.hb = t; }
      if (t - T.gpi >= 0.2) { this._sendGpi(); T.gpi = t; }
      if (t - T.att >= 0.1) { this._sendAtt(); T.att = t; }
      if (t - T.hud >= 0.2) { this._sendHud(); T.hud = t; }
      if (t - T.sys >= 1.0) { this._sendSys(); T.sys = t; }
      if (t - T.gps >= 0.5) { this._sendGps(); T.gps = t; }
      if (this.mode === 'AUTO' && t - T.cur >= 1.0) {
        this._send('MISSION_CURRENT', { seq: Math.min(this.missionIndex, 0xffff) });
        T.cur = t;
      }
    }

    /* ---------------- 运动学 ---------------- */

    _hspeed() { return (this.params.WPNAV_SPEED || 900) / 100; }
    _vUp() { return (this.params.WPNAV_SPEED_UP || 250) / 100; }
    _vDn() { return (this.params.WPNAV_SPEED_DN || 150) / 100; }
    _landSpeed() { return (this.params.LAND_SPEED || 90) / 100; }
    _rtlAlt() { return (this.params.RTL_ALT == null ? 6000 : this.params.RTL_ALT) / 100; }

    _turnToward(cur, target, maxStep) {
      let d = ((target - cur + 540) % 360) - 180;
      if (Math.abs(d) <= maxStep) return Geo.normDeg(target);
      return Geo.normDeg(cur + Math.sign(d) * maxStep);
    }

    // 向 (tx, ty, tAlt) 移动一步, 返回剩余误差
    _moveTo(tx, ty, tAlt, vUp, vDn, hspeed, dt) {
      const dx = tx - this.x, dy = ty - this.y;
      const hLeft0 = Math.hypot(dx, dy);
      if (hLeft0 > 1e-4 && hspeed > 0) {
        const step = Math.min(hLeft0, hspeed * dt);
        this.x += (dx / hLeft0) * step;
        this.y += (dy / hLeft0) * step;
        this.vN = (dy / hLeft0) * hspeed;
        this.vE = (dx / hLeft0) * hspeed;
        const crs = Geo.normDeg(Math.atan2(dx, dy) * Geo.DEG);
        this.yaw = this._turnToward(this.yaw, crs, 120 * dt);
      } else if (hLeft0 > 1e-4) {
        // hspeed = 0 时不水平移动
        this.vN = 0; this.vE = 0;
      } else {
        this.vN = 0; this.vE = 0;
      }
      const dz = tAlt - this.relAlt;
      const vmax = dz >= 0 ? vUp : vDn;
      const vstep = Math.max(-vmax * dt, Math.min(vmax * dt, dz));
      this.relAlt += vstep;
      this.vU = vstep / dt;
      if (this.relAlt < 0) { this.relAlt = 0; this.vU = 0; }
      const hLeft = Math.hypot(tx - this.x, ty - this.y);
      const vLeft = Math.abs(tAlt - this.relAlt);
      return { hLeft: hLeft, vLeft: vLeft, arrived: hLeft < 0.6 && vLeft < 0.25 };
    }

    _hoverStop() { this.vN = 0; this.vE = 0; this.vU = 0; }

    _physics(dt) {
      // 电池消耗 (mAh/s)
      let drain;
      if (!this.armed) drain = 0.02;
      else if (this.relAlt < 0.1) drain = 0.6;
      else drain = 5.0 + Math.hypot(this.vN, this.vE) * 0.15;
      this.mah = Math.max(0, this.mah - drain * dt);
      this.currentA = drain * 3.6;   // mAh/s → A (近似)

      // 低电量保护 (ArduCopter BATT_LOW / CRT 语义)
      const pct = this.pct();
      if (pct <= 20 && !this._failsafe.low) {
        this._failsafe.low = true;
        if (this.armed && this.relAlt > 0.5 && this.mode !== 'RTL' && this.mode !== 'LAND') {
          this._status('Battery low, failsafe RTL', 4);
          this.setModeInternal('RTL');
        } else this._status('Battery low', 4);
      }
      if (pct <= 8 && !this._failsafe.crit) {
        this._failsafe.crit = true;
        if (this.armed && this.relAlt > 0.5) { this._status('Battery critical, failsafe LAND', 3); this.setModeInternal('LAND'); }
      }

      if (!this.armed) {
        this.behavior = { type: 'ground' };
        this.relAlt = 0; this._hoverStop();
        return;
      }

      const b = this.behavior;
      switch (b.type) {
        case 'ground':
          this._hoverStop();
          break;
        case 'takeoff': {
          const r = this._moveTo(this.x, this.y, b.alt, this._vUp(), this._vDn(), 0, dt);
          if (r.arrived) { this.behavior = { type: 'hover' }; this._hoverStop(); this._status('Takeoff complete'); }
          break;
        }
        case 'goto': {
          const r = this._moveTo(b.x, b.y, b.alt, this._vUp(), this._vDn(), this._hspeed(), dt);
          if (r.arrived) {
            this.behavior = { type: 'hover' }; this._hoverStop();
            this._status('Destination reached: ' + b.lat.toFixed(6) + ',' + b.lon.toFixed(6));
          }
          break;
        }
        case 'hover':
          this._hoverStop();
          break;
        case 'land': {
          const r = this._moveTo(this.x, this.y, 0, this._vUp(), this._landSpeed(), 0, dt);
          if (r.arrived && this.relAlt <= 0.05) this._touchdown('Landing complete');
          break;
        }
        case 'rtl': {
          const rtlAlt = this._rtlAlt();
          if (b.phase === 'climb') {
            if (this.relAlt >= rtlAlt - 0.25) b.phase = 'cruise';
            else { this._moveTo(this.x, this.y, rtlAlt, this._vUp(), this._vDn(), 0, dt); break; }
          }
          if (b.phase === 'cruise') {
            const r = this._moveTo(0, 0, rtlAlt, this._vUp(), this._vDn(), this._hspeed(), dt);
            if (r.hLeft < 0.8) b.phase = 'descend';
            break;
          }
          if (b.phase === 'descend') {
            const r = this._moveTo(0, 0, 0, this._vUp(), this._landSpeed(), 0, dt);
            if (r.arrived && this.relAlt <= 0.05) this._touchdown('RTL complete, landed');
          }
          break;
        }
        case 'mission':
          this._missionTick(dt);
          break;
        default:
          this._hoverStop();
      }
    }

    _touchdown(text) {
      this.relAlt = 0; this._hoverStop();
      this.armed = false; this.behavior = { type: 'ground' };
      this._sendGpi();
      this._status(text == null ? 'Landed' : text);
      this._sendHb();
    }

    _missionTick(dt) {
      if (!this.mission.length) { this.behavior = { type: 'hover' }; return; }
      if (this.missionIndex >= this.mission.length) {
        this.behavior = { type: 'hover' }; this._hoverStop();
        this._status('Mission complete');
        return;
      }
      // 每次 tick 最多推进一步, 保证状态变化可观测
      const item = this.mission[this.missionIndex];
      const cmd = item.command;
      if (cmd === 22) { // NAV_TAKEOFF
        const alt = Math.max(2, item.z || 0);
        const r = this._moveTo(this.x, this.y, alt, this._vUp(), this._vDn(), 0, dt);
        if (r.arrived) this._missionAdvance();
        return;
      }
      if (cmd === 16) { // NAV_WAYPOINT
        const e = Geo.toENU(this.home, { lat: item.x / 1e7, lon: item.y / 1e7 });
        const r = this._moveTo(e.x, e.y, Math.max(0, item.z || 0), this._vUp(), this._vDn(), this._hspeed(), dt);
        if (r.arrived) this._missionAdvance();
        return;
      }
      if (cmd === 183) { // DO_SET_SERVO
        this._setServo(Math.round(item.param1) || 9, Math.round(item.param2) || 1100);
        this._missionAdvance();
        return;
      }
      if (cmd === 20) { // NAV_RETURN_TO_LAUNCH (任务中返航)
        this._startRtl();
        return;
      }
      if (cmd === 21) { // NAV_LAND
        const r = this._moveTo(this.x, this.y, 0, this._vUp(), this._landSpeed(), 0, dt);
        if (r.arrived && this.relAlt <= 0.05) {
          this._missionAdvance();
          this._touchdown('Mission landing complete');
        }
        return;
      }
      // 其它命令 (延时/云台等) 直接跳过
      this._missionAdvance();
    }

    _missionAdvance() {
      const idx = this.missionIndex;
      const item = this.mission[idx];
      this._send('MISSION_ITEM_REACHED', { seq: item && item.seq != null ? item.seq : idx });
      this.missionIndex = idx + 1;
      this._send('MISSION_CURRENT', { seq: Math.min(this.missionIndex, 0xffff) });
    }

    _startRtl() {
      const rtlAlt = this._rtlAlt();
      this.behavior = { type: 'rtl', phase: this.relAlt >= rtlAlt - 0.25 ? 'cruise' : 'climb' };
      this._status('Returning to launch');
    }

    /* ---------------- 模式与解锁 ---------------- */

    _tryArm() {
      if (this.armed) return 0;
      if (this.sats < 8 || this.fix < 3) { this._status('PreArm: GPS needs 3D fix with 8+ sats', 3); return 2; }
      this.armed = true;
      this._status('Arming motors');
      this._sendHb();
      if (this.mode === 'AUTO') {
        if (this.mission.length && this.mission[0].command === 22) {
          this.missionIndex = 0;
          this.behavior = { type: 'mission' };
        }
      }
      return 0;
    }

    _tryDisarm(force) {
      if (!this.armed) return 0;
      if (this.relAlt > 0.5 && !force) {
        this._status('Disarm denied: vehicle in flight (use emergency stop)', 3);
        return 2;
      }
      this.armed = false;
      this.behavior = { type: 'ground' };
      this._hoverStop();
      if (this.relAlt > 0.5) { this.relAlt = 0; this._status('EMERGENCY MOTOR STOP', 2); }
      else this._status('Disarmed');
      this._sendHb();
      return 0;
    }

    setModeInternal(name) {
      const id = MAV.COPTER_MODE_IDS[name];
      if (id == null) return false;
      const flying = this.armed && this.relAlt > 0.3;

      if (name === 'AUTO') {
        if (!this.mission.length) {
          this.behavior = flying ? { type: 'hover' } : { type: 'ground' };
          this._status('No mission loaded', 4);
        } else {
          if (this.missionIndex >= this.mission.length) this.missionIndex = 0;
          if (!this.armed && this.autoTakeoff && this.mission[0].command === 22) {
            if (this.sats >= 8 && this.fix >= 3) {
              this.armed = true;
              this.missionIndex = 0;
              this._status('Auto-takeoff: arming motors');
            } else {
              this._status('Auto-takeoff denied: GPS not ready', 3);
            }
          }
          this.behavior = (this.armed && (flying || this.mission[0].command === 22)) ? { type: 'mission' } : { type: 'ground' };
        }
      } else if (name === 'RTL' || name === 'SMART_RTL') {
        if (flying) this._startRtl(); else this.behavior = { type: 'ground' };
      } else if (name === 'LAND') {
        if (flying) this.behavior = { type: 'land' }; else this.behavior = { type: 'ground' };
      } else {
        this.behavior = flying ? { type: 'hover' } : { type: 'ground' };
      }

      this.mode = name;
      this._sendHb();
      return true;
    }

    _setServo(ch, pwm) {
      this.servo[ch] = pwm;
      if (ch === 9) {
        this._status(pwm >= 1500 ? 'Payload winch released (SERVO9=' + pwm + ')' : 'Payload latch closed (SERVO9=' + pwm + ')');
      } else this._status('SERVO' + ch + ' = ' + pwm);
    }

    /* ---------------- 报文处理 ---------------- */

    _handle(m) {
      const f = m.fields;
      const forMe = (ts, tc) => (ts === 0 || ts === this.sysid) && (tc === 0 || tc === this.compid);
      switch (m.name) {
        case 'HEARTBEAT':
          if (f.type === 6 || m.sysid === 255) this.lastGcsHeartbeat = this.t;
          break;
        case 'COMMAND_LONG':
          this._handleCommandLong(f);
          break;
        case 'SET_MODE': {
          if (f.target_system !== 0 && f.target_system !== this.sysid) break;
          const nm = MAV.COPTER_MODES[f.custom_mode];
          if (nm) this.setModeInternal(nm);
          break;
        }
        case 'MISSION_COUNT': {
          if (!forMe(f.target_system, f.target_component)) break;
          if (!f.count || f.count > 100) {
            this._send('MISSION_ACK', { target_system: m.sysid, target_component: m.compid, type: f.count ? 4 : 0 });
            if (!f.count) { this.mission = []; this.upload = null; }
            break;
          }
          this.upload = { count: f.count, items: [], gcs: { sysid: m.sysid, compid: m.compid } };
          this._send('MISSION_REQUEST_INT', { seq: 0, target_system: m.sysid, target_component: m.compid });
          break;
        }
        case 'MISSION_REQUEST_INT':
        case 'MISSION_REQUEST': {
          if (!this.upload) break;
          const item = this.upload.items[f.seq];
          if (!item) {
            this._send('MISSION_ACK', { target_system: this.upload.gcs.sysid, target_component: this.upload.gcs.compid, type: 13 });
            break;
          }
          this._sendMissionItem(item, m.name === 'MISSION_REQUEST');
          break;
        }
        case 'MISSION_ITEM_INT':
        case 'MISSION_ITEM': {
          if (!this.upload) break;
          const seq = f.seq;
          if (seq >= this.upload.count) {
            this._send('MISSION_ACK', { target_system: this.upload.gcs.sysid, target_component: this.upload.gcs.compid, type: 13 });
            this.upload = null;
            break;
          }
          const item = this._normItem(m.name, f);
          item.seq = seq;
          this.upload.items[seq] = item;
          let next = -1;
          for (let i = 0; i < this.upload.count; i++) if (!this.upload.items[i]) { next = i; break; }
          if (next >= 0) {
            this._send('MISSION_REQUEST_INT', { seq: next, target_system: this.upload.gcs.sysid, target_component: this.upload.gcs.compid });
          } else {
            const err = this._validateMission(this.upload.items);
            this._send('MISSION_ACK', { target_system: this.upload.gcs.sysid, target_component: this.upload.gcs.compid, type: err });
            if (err === 0) {
              this.mission = this.upload.items.slice();
              this.missionIndex = 0;
              this._status('Mission received: ' + this.mission.length + ' items');
            } else {
              this.mission = [];
              this._status('Mission rejected: ' + (MAV.MAV_MISSION_RESULT[err] || err), 3);
            }
            this.upload = null;
          }
          break;
        }
        case 'MISSION_CLEAR_ALL': {
          if (!forMe(f.target_system, f.target_component)) break;
          this.mission = []; this.upload = null; this.missionIndex = 0;
          this._send('MISSION_ACK', { target_system: m.sysid, target_component: m.compid, type: 0 });
          this._status('Mission cleared');
          break;
        }
        case 'PARAM_SET': {
          if (!forMe(f.target_system, f.target_component)) break;
          const id = String(f.param_id || '').toUpperCase().slice(0, 16);
          if (id) {
            this.params[id] = f.param_value;
            this._sendParam(id);
          }
          break;
        }
        case 'PARAM_REQUEST_LIST': {
          const keys = Object.keys(this.params);
          keys.forEach((k, i) => this._sendParam(k, i, keys.length));
          break;
        }
        case 'REQUEST_DATA_STREAM':
          // 按默认频率持续发送, 不需额外处理
          break;
        default:
          break;
      }
    }

    _normItem(name, f) {
      return {
        seq: f.seq,
        command: f.command,
        frame: f.frame,
        param1: f.param1, param2: f.param2, param3: f.param3, param4: f.param4,
        x: name === 'MISSION_ITEM' ? Math.round(f.x * 1e7) : f.x,
        y: name === 'MISSION_ITEM' ? Math.round(f.y * 1e7) : f.y,
        z: f.z, autocontinue: f.autocontinue
      };
    }

    _validateMission(items) {
      const SUPPORTED = [16, 20, 21, 22, 183, 176, 177, 178, 85, 92];
      for (const it of items) {
        if (!it) return 13;
        if (it.command !== 183 && (Math.abs(it.x) > 90 * 1e7 || Math.abs(it.y) > 180 * 1e7)) return 10;
        if (it.command === 16 || it.command === 22) {
          if (it.z < 0 || it.z > 1000) return 12;
        }
        if (SUPPORTED.indexOf(it.command) < 0) return 3;
      }
      return 0;
    }

    _sendMissionItem(item, asV1) {
      const c = this.upload ? this.upload.gcs : { sysid: 255, compid: 190 };
      if (asV1) {
        this._send('MISSION_ITEM', {
          param1: item.param1, param2: item.param2, param3: item.param3, param4: item.param4,
          x: item.x / 1e7, y: item.y / 1e7, z: item.z, seq: item.seq, command: item.command,
          target_system: c.sysid, target_component: c.compid, frame: item.frame,
          current: 0, autocontinue: item.autocontinue == null ? 1 : item.autocontinue
        });
      } else {
        this._send('MISSION_ITEM_INT', {
          param1: item.param1, param2: item.param2, param3: item.param3, param4: item.param4,
          x: item.x, y: item.y, z: item.z, seq: item.seq, command: item.command,
          target_system: c.sysid, target_component: c.compid, frame: item.frame,
          current: 0, autocontinue: item.autocontinue == null ? 1 : item.autocontinue
        });
      }
    }

    _sendParam(id, index) {
      const keys = Object.keys(this.params);
      this._send('PARAM_VALUE', {
        param_value: this.params[id], param_count: keys.length,
        param_index: index == null ? Math.max(0, keys.indexOf(id)) : index,
        param_id: id, param_type: 9
      });
    }

    _handleCommandLong(f) {
      const cmd = f.command;
      const p = [f.param1, f.param2, f.param3, f.param4, f.param5, f.param6, f.param7];
      let result = 0;
      switch (cmd) {
        case CMD.ARM: {
          if (p[0] === 1) result = this._tryArm();
          else if (p[0] === 0) result = this._tryDisarm(p[1] === 21196);
          else result = 2;
          break;
        }
        case CMD.TAKEOFF: {
          if (this.mode !== 'GUIDED') { result = 4; this._status('Takeoff failed: switch to GUIDED first', 3); }
          else if (!this.armed) { result = 2; this._status('Takeoff denied: motors not armed', 3); }
          else {
            const alt = Math.max(2, p[6] > 0 ? p[6] : 10);
            this.behavior = { type: 'takeoff', alt: alt };
            result = 0;
          }
          break;
        }
        case CMD.LAND: {
          if (!this.armed) result = 2;
          else { this.setModeInternal('LAND'); result = 0; }
          break;
        }
        case CMD.RTL: {
          if (!this.armed) { result = 2; this._status('RTL denied: not armed', 3); }
          else if (this.relAlt < 0.5) { result = 2; this._status('RTL denied: vehicle on ground', 3); }
          else { this.setModeInternal('RTL'); result = 0; }
          break;
        }
        case CMD.REPOSITION: {
          const lat = p[4], lon = p[5];
          if (this.mode !== 'GUIDED') { result = 2; this._status('Reposition denied: not in GUIDED', 3); }
          else if (!this.armed) { result = 2; this._status('Reposition denied: motors not armed', 3); }
          else if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) { result = 3; }
          else {
            const e = Geo.toENU(this.home, { lat: lat, lon: lon });
            const alt = p[6] < 0 ? this.relAlt : p[6];
            this.behavior = { type: 'goto', x: e.x, y: e.y, alt: alt, lat: lat, lon: lon };
            this._status('Guided goto: ' + lat.toFixed(6) + ',' + lon.toFixed(6) + ' @' + alt.toFixed(1) + 'm');
            result = 0;
          }
          break;
        }
        case CMD.SET_SERVO: {
          const ch = Math.round(p[0]), pwm = Math.max(0, Math.min(2200, Math.round(p[1])));
          this._setServo(ch, pwm);
          result = 0;
          break;
        }
        case CMD.SET_MODE: {
          const nm = MAV.COPTER_MODES[Math.round(p[1])];
          if (nm) { this.setModeInternal(nm); result = 0; } else result = 3;
          break;
        }
        case CMD.SET_HOME: {
          let lat, lon;
          if (p[0] === 1) { const c = this.posLL(); lat = c.lat; lon = c.lon; }
          else { lat = p[4]; lon = p[5]; }
          if (this.setHome(lat, lon)) { result = 0; this._status('Home position updated'); }
          else { result = 2; this._status('Set home denied: vehicle armed or in flight', 3); }
          break;
        }
        default:
          result = 3;
      }
      this._send('COMMAND_ACK', { command: cmd, result: result });
    }
  }

  global.VirtualFcu = VirtualFcu;
  if (typeof module !== 'undefined' && module.exports) module.exports = VirtualFcu;
})(typeof window !== 'undefined' ? window : globalThis);
