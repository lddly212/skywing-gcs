/* ============================================================
 * 雁航 SkyWing GCS — MAVLink v1/v2 协议编解码 (mavlink.js)
 * 纯 JS 实现, 零依赖: 帧构造/流式解析/X.25 CRC/字段序列化
 * 支持 common.xml 中与地面站相关的报文, 字段顺序与长度与官方定义一致
 * 基准: tests/fixtures/mavlink_vectors.json (由 pymavlink 生成)
 * ============================================================ */
(function (global) {
  'use strict';

  const STX_V1 = 0xFE, STX_V2 = 0xFD;
  const HEADER_LEN_V1 = 6, HEADER_LEN_V2 = 10;

  const TYPES = {
    u8: 1, i8: 1, char: 1,
    u16: 2, i16: 2,
    u32: 4, i32: 4, f32: 4,
    u64: 8, i64: 8, f64: 8
  };

  /* ---------------- 报文定义 (XML 顺序字段) ---------------- */
  // [name, msgid, crcExtra, fields[[name, type, count?]...]]  fields 按 common.xml 声明顺序给出
  const DEFS_RAW = [
    ['HEARTBEAT', 0, 50, [['custom_mode', 'u32'], ['type', 'u8'], ['autopilot', 'u8'], ['base_mode', 'u8'], ['system_status', 'u8'], ['mavlink_version', 'u8']]],
    ['SYS_STATUS', 1, 124, [['onboard_control_sensors_present', 'u32'], ['onboard_control_sensors_enabled', 'u32'], ['onboard_control_sensors_health', 'u32'], ['load', 'u16'], ['voltage_battery', 'u16'], ['current_battery', 'i16'], ['drop_rate_comm', 'u16'], ['errors_comm', 'u16'], ['errors_count1', 'u16'], ['errors_count2', 'u16'], ['errors_count3', 'u16'], ['errors_count4', 'u16'], ['battery_remaining', 'i8']]],
    ['SET_MODE', 11, 89, [['target_system', 'u8'], ['base_mode', 'u8'], ['custom_mode', 'u32']]],
    ['PARAM_REQUEST_LIST', 21, 159, [['target_system', 'u8'], ['target_component', 'u8']]],
    ['PARAM_VALUE', 22, 220, [['param_value', 'f32'], ['param_count', 'u16'], ['param_index', 'u16'], ['param_id', 'char', 16], ['param_type', 'u8']]],
    ['PARAM_SET', 23, 168, [['param_value', 'f32'], ['target_system', 'u8'], ['target_component', 'u8'], ['param_id', 'char', 16], ['param_type', 'u8']]],
    ['GPS_RAW_INT', 24, 24, [['time_usec', 'u64'], ['fix_type', 'u8'], ['lat', 'i32'], ['lon', 'i32'], ['alt', 'i32'], ['eph', 'u16'], ['epv', 'u16'], ['vel', 'u16'], ['cog', 'u16'], ['satellites_visible', 'u8']]],
    ['ATTITUDE', 30, 39, [['time_boot_ms', 'u32'], ['roll', 'f32'], ['pitch', 'f32'], ['yaw', 'f32'], ['rollspeed', 'f32'], ['pitchspeed', 'f32'], ['yawspeed', 'f32']]],
    ['GLOBAL_POSITION_INT', 33, 104, [['time_boot_ms', 'u32'], ['lat', 'i32'], ['lon', 'i32'], ['alt', 'i32'], ['relative_alt', 'i32'], ['vx', 'i16'], ['vy', 'i16'], ['vz', 'i16'], ['hdg', 'u16']]],
    ['MISSION_REQUEST', 40, 230, [['seq', 'u16'], ['target_system', 'u8'], ['target_component', 'u8']]],
    ['MISSION_CURRENT', 42, 28, [['seq', 'u16']]],
    ['MISSION_REQUEST_LIST', 43, 132, [['target_system', 'u8'], ['target_component', 'u8']]],
    ['MISSION_COUNT', 44, 221, [['count', 'u16'], ['target_system', 'u8'], ['target_component', 'u8']]],
    ['MISSION_CLEAR_ALL', 45, 232, [['target_system', 'u8'], ['target_component', 'u8']]],
    ['MISSION_ITEM_REACHED', 46, 11, [['seq', 'u16']]],
    ['MISSION_ACK', 47, 153, [['target_system', 'u8'], ['target_component', 'u8'], ['type', 'u8']]],
    ['MISSION_REQUEST_INT', 51, 196, [['seq', 'u16'], ['target_system', 'u8'], ['target_component', 'u8']]],
    ['REQUEST_DATA_STREAM', 66, 148, [['req_message_rate', 'u16'], ['target_system', 'u8'], ['target_component', 'u8'], ['req_stream_id', 'u8'], ['start_stop', 'u8']]],
    ['MISSION_ITEM_INT', 73, 38, [['param1', 'f32'], ['param2', 'f32'], ['param3', 'f32'], ['param4', 'f32'], ['x', 'i32'], ['y', 'i32'], ['z', 'f32'], ['seq', 'u16'], ['command', 'u16'], ['target_system', 'u8'], ['target_component', 'u8'], ['frame', 'u8'], ['current', 'u8'], ['autocontinue', 'u8']]],
    ['VFR_HUD', 74, 20, [['airspeed', 'f32'], ['groundspeed', 'f32'], ['alt', 'f32'], ['climb', 'f32'], ['heading', 'i16'], ['throttle', 'u16']]],
    ['COMMAND_LONG', 76, 152, [['param1', 'f32'], ['param2', 'f32'], ['param3', 'f32'], ['param4', 'f32'], ['param5', 'f32'], ['param6', 'f32'], ['param7', 'f32'], ['command', 'u16'], ['target_system', 'u8'], ['target_component', 'u8'], ['confirmation', 'u8']]],
    ['COMMAND_ACK', 77, 143, [['command', 'u16'], ['result', 'u8']]],
    ['MISSION_ITEM', 39, 254, [['param1', 'f32'], ['param2', 'f32'], ['param3', 'f32'], ['param4', 'f32'], ['x', 'f32'], ['y', 'f32'], ['z', 'f32'], ['seq', 'u16'], ['command', 'u16'], ['target_system', 'u8'], ['target_component', 'u8'], ['frame', 'u8'], ['current', 'u8'], ['autocontinue', 'u8']]],
    ['STATUSTEXT', 253, 83, [['severity', 'u8'], ['text', 'char', 50]]]
  ];

  const DEFS = {};        // by name
  const DEFS_BY_ID = {};  // by msgid

  // 依据 MAVLink 规则计算线上布局: 按字段尺寸从大到小稳定排序后紧排 (无填充)
  (function buildLayouts() {
    for (const raw of DEFS_RAW) {
      const name = raw[0], id = raw[1], crc = raw[2], fields = raw[3];
      const layout = fields.map((f, i) => {
        const count = f[2] || 1;
        const elemSize = TYPES[f[1]];
        return { name: f[0], type: f[1], count: count, elemSize: elemSize, size: elemSize * count, xmlIndex: i };
      });
      // MAVLink 线上排序按「字段元素类型尺寸」从大到小 (char[n] 视为 1 字节), 同尺寸保持声明顺序
      const order = layout.slice().sort((a, b) => (b.elemSize - a.elemSize) || (a.xmlIndex - b.xmlIndex));
      let off = 0;
      for (const f of order) { f.offset = off; off += f.size; }
      const def = {
        name: name, id: id, crcExtra: crc, len: off,
        fields: order, byName: {}
      };
      for (const f of order) def.byName[f.name] = f;
      DEFS[name] = def;
      DEFS_BY_ID[id] = def;
    }
  })();

  /* ---------------- CRC-16/MCRF4XX (X.25) ---------------- */

  function crcAccumulate(byte, crc) {
    let tmp = byte ^ (crc & 0xff);
    tmp = (tmp ^ (tmp << 4)) & 0xff;
    return ((crc >> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >> 4)) & 0xffff;
  }

  function crcCalc(buf, start, end, extra) {
    let crc = 0xffff;
    for (let i = start; i < end; i++) crc = crcAccumulate(buf[i], crc);
    crc = crcAccumulate(extra, crc);
    return crc;
  }

  /* ---------------- 编解码 ---------------- */

  const textDecoder = (typeof TextDecoder !== 'undefined') ? new TextDecoder('utf-8') : null;

  function encodePayload(def, fields) {
    const buf = new Uint8Array(def.len);
    const dv = new DataView(buf.buffer);
    for (const f of def.fields) {
      const v = fields ? fields[f.name] : undefined;
      if (f.type === 'char') {
        const s = v == null ? '' : String(v);
        // UTF-8 字节序列, 最多写 count-1 字节, 其余保持 0 (NUL 结尾)
        const bytes = [];
        for (let i = 0; i < s.length && bytes.length < f.count - 1; i++) {
          const code = s.charCodeAt(i);
          if (code < 0x80) bytes.push(code);
          else if (code < 0x800) { bytes.push(0xC0 | (code >> 6), 0x80 | (code & 0x3F)); }
          else { bytes.push(0xE0 | (code >> 12), 0x80 | ((code >> 6) & 0x3F), 0x80 | (code & 0x3F)); }
        }
        const n = Math.min(bytes.length, f.count - 1);
        for (let i = 0; i < n; i++) buf[f.offset + i] = bytes[i];
        continue;
      }
      const n = v == null ? 0 : v;
      switch (f.type) {
        case 'u8': dv.setUint8(f.offset, n & 0xff); break;
        case 'i8': dv.setInt8(f.offset, n); break;
        case 'u16': dv.setUint16(f.offset, n, true); break;
        case 'i16': dv.setInt16(f.offset, n, true); break;
        case 'u32': dv.setUint32(f.offset, n >>> 0, true); break;
        case 'i32': dv.setInt32(f.offset, n | 0, true); break;
        case 'u64': {
          const bv = typeof n === 'bigint' ? n : BigInt(Math.round(Number(n)));
          dv.setBigUint64(f.offset, bv & 0xFFFFFFFFFFFFFFFFn, true);
          break;
        }
        case 'f32': dv.setFloat32(f.offset, Number(n) || 0, true); break;
        case 'f64': dv.setFloat64(f.offset, Number(n) || 0, true); break;
        default: throw new Error('unsupported field type ' + f.type);
      }
    }
    return buf;
  }

  function decodePayload(def, buf, start, len) {
    const padded = new Uint8Array(def.len);
    const avail = Math.max(0, Math.min(def.len, len));
    for (let i = 0; i < avail; i++) padded[i] = buf[start + i];
    const dv = new DataView(padded.buffer);
    const out = {};
    for (const f of def.fields) {
      if (f.type === 'char') {
        let end = f.offset;
        const lim = f.offset + f.count;
        while (end < lim && padded[end] !== 0) end++;
        const slice = padded.subarray(f.offset, end);
        if (textDecoder) out[f.name] = textDecoder.decode(slice);
        else {
          let s = '';
          for (let i = 0; i < slice.length; i++) s += String.fromCharCode(slice[i]);
          out[f.name] = s;
        }
        continue;
      }
      switch (f.type) {
        case 'u8': out[f.name] = dv.getUint8(f.offset); break;
        case 'i8': out[f.name] = dv.getInt8(f.offset); break;
        case 'u16': out[f.name] = dv.getUint16(f.offset, true); break;
        case 'i16': out[f.name] = dv.getInt16(f.offset, true); break;
        case 'u32': out[f.name] = dv.getUint32(f.offset, true); break;
        case 'i32': out[f.name] = dv.getInt32(f.offset, true); break;
        case 'u64': out[f.name] = Number(dv.getBigUint64(f.offset, true)); break;
        case 'f32': out[f.name] = dv.getFloat32(f.offset, true); break;
        case 'f64': out[f.name] = dv.getFloat64(f.offset, true); break;
        default: out[f.name] = 0;
      }
    }
    return out;
  }

  /**
   * 构造完整 MAVLink 帧
   * @param {string} name   报文名
   * @param {Object} fields 字段值 (缺省为 0)
   * @param {Object} opts   {seq, sysid, compid, version(1|2)}
   * @returns {Uint8Array}
   */
  function frame(name, fields, opts) {
    const def = DEFS[name];
    if (!def) throw new Error('unknown mavlink message ' + name);
    const o = opts || {};
    const version = o.version === 1 ? 1 : 2;
    const seq = (o.seq == null ? 0 : o.seq) & 0xff;
    const sysid = (o.sysid == null ? 255 : o.sysid) & 0xff;
    const compid = (o.compid == null ? 190 : o.compid) & 0xff;
    const payload = encodePayload(def, fields);

    if (version === 1) {
      if (def.id > 255) throw new Error(name + ' 不支持 MAVLink v1');
      const out = new Uint8Array(HEADER_LEN_V1 + def.len + 2);
      out[0] = STX_V1; out[1] = def.len; out[2] = seq; out[3] = sysid; out[4] = compid; out[5] = def.id;
      out.set(payload, HEADER_LEN_V1);
      const crc = crcCalc(out, 1, HEADER_LEN_V1 + def.len, def.crcExtra);
      out[HEADER_LEN_V1 + def.len] = crc & 0xff;
      out[HEADER_LEN_V1 + def.len + 1] = (crc >> 8) & 0xff;
      return out;
    }

    // MAVLink v2 规范允许截断载荷尾部 0 字节 (接收端补零), pymavlink 默认即如此, 可节省带宽
    let plen = def.len;
    if (o.truncate !== false) {
      while (plen > 0 && payload[plen - 1] === 0) plen--;
    }
    const out = new Uint8Array(HEADER_LEN_V2 + plen + 2);
    out[0] = STX_V2; out[1] = plen; out[2] = 0; out[3] = 0;
    out[4] = seq; out[5] = sysid; out[6] = compid;
    out[7] = def.id & 0xff; out[8] = (def.id >> 8) & 0xff; out[9] = (def.id >> 16) & 0xff;
    out.set(payload.subarray(0, plen), HEADER_LEN_V2);
    const crc = crcCalc(out, 1, HEADER_LEN_V2 + plen, def.crcExtra);
    out[HEADER_LEN_V2 + plen] = crc & 0xff;
    out[HEADER_LEN_V2 + plen + 1] = (crc >> 8) & 0xff;
    return out;
  }

  /* ---------------- 流式解析器 ---------------- */

  class Parser {
    constructor() {
      this.buf = new Uint8Array(0);
      this.stats = { rxFrames: 0, rxBadCrc: 0, rxUnknown: 0, rxBytes: 0, rxV1: 0 };
    }

    push(chunk) {
      if (!chunk || !chunk.length) return [];
      this.stats.rxBytes += chunk.length;
      const merged = new Uint8Array(this.buf.length + chunk.length);
      merged.set(this.buf, 0);
      merged.set(chunk, this.buf.length);
      this.buf = merged;
      return this._drain();
    }

    _drain() {
      const buf = this.buf;
      const msgs = [];
      let i = 0;
      const n = buf.length;
      while (i < n) {
        const b = buf[i];
        if (b !== STX_V1 && b !== STX_V2) { i++; continue; }
        if (b === STX_V1) {
          if (i + 2 > n) break;
          const len = buf[i + 1];
          const total = 1 + 5 + len + 2;
          if (i + total > n) break;
          const def = DEFS_BY_ID[buf[i + 5]];
          if (!def) {
            this.stats.rxUnknown++;
            i += total;
            continue;
          }
          const crcGot = buf[i + 6 + len] | (buf[i + 7 + len] << 8);
          const crcExpect = crcCalc(buf, i + 1, i + 6 + len, def.crcExtra);
          if (crcGot !== crcExpect) { this.stats.rxBadCrc++; i += 1; continue; }
          const fields = decodePayload(def, buf, i + 6, len);
          msgs.push({
            name: def.name, msgid: def.id, sysid: buf[i + 3], compid: buf[i + 4], seq: buf[i + 2],
            version: 1, fields: fields
          });
          this.stats.rxFrames++; this.stats.rxV1++;
          i += total;
          continue;
        }
        // v2
        if (i + 3 > n) break;
        const len = buf[i + 1];
        const incompat = buf[i + 2];
        const sig = (incompat & 0x01) ? 13 : 0;
        const total = 1 + 9 + len + 2 + sig;
        if (i + total > n) break;
        const msgid = buf[i + 7] | (buf[i + 8] << 8) | (buf[i + 9] << 16);
        const def = DEFS_BY_ID[msgid];
        if (!def) {
          this.stats.rxUnknown++;
          i += total;
          continue;
        }
        const crcGot = buf[i + 10 + len] | (buf[i + 11 + len] << 8);
        const crcExpect = crcCalc(buf, i + 1, i + 10 + len, def.crcExtra);
        if (crcGot !== crcExpect) { this.stats.rxBadCrc++; i += 1; continue; }
        const fields = decodePayload(def, buf, i + 10, len);
        msgs.push({
          name: def.name, msgid: msgid, sysid: buf[i + 5], compid: buf[i + 6], seq: buf[i + 4],
          version: 2, fields: fields
        });
        this.stats.rxFrames++;
        i += total;
      }
      this.buf = i > 0 ? buf.slice(i) : buf;
      return msgs;
    }
  }

  /* ---------------- MAVLink 枚举与 Copter 模式表 ---------------- */

  const MAV_CMD = {
    NAV_WAYPOINT: 16, NAV_LAND: 21, NAV_RETURN_TO_LAUNCH: 20, NAV_TAKEOFF: 22,
    DO_SET_SERVO: 183, DO_REPOSITION: 192, DO_SET_MODE: 176,
    COMPONENT_ARM_DISARM: 400, DO_SET_HOME: 179
  };

  const MAV_RESULT = {
    0: 'ACCEPTED', 1: 'TEMPORARILY_REJECTED', 2: 'DENIED', 3: 'UNSUPPORTED',
    4: 'FAILED', 5: 'IN_PROGRESS', 6: 'CANCELLED'
  };

  const MAV_MISSION_RESULT = {
    0: 'MAV_MISSION_ACCEPTED', 1: 'MAV_MISSION_ERROR', 2: 'MAV_MISSION_UNSUPPORTED_FRAME',
    3: 'MAV_MISSION_UNSUPPORTED', 4: 'MAV_MISSION_NO_SPACE', 5: 'MAV_MISSION_INVALID',
    6: 'MAV_MISSION_INVALID_PARAM1', 7: 'MAV_MISSION_INVALID_PARAM2', 8: 'MAV_MISSION_INVALID_PARAM3',
    9: 'MAV_MISSION_INVALID_PARAM4', 10: 'MAV_MISSION_INVALID_PARAM5_X', 11: 'MAV_MISSION_INVALID_PARAM6_Y',
    12: 'MAV_MISSION_INVALID_PARAM7', 13: 'MAV_MISSION_INVALID_SEQUENCE', 14: 'MAV_MISSION_DENIED',
    15: 'MAV_MISSION_OPERATION_CANCELLED'
  };

  const MAV_STATE = {
    0: 'UNINIT', 1: 'BOOT', 2: 'CALIBRATING', 3: 'STANDBY', 4: 'ACTIVE', 5: 'CRITICAL', 6: 'EMERGENCY', 7: 'POWEROFF', 8: 'FLIGHT_TERMINATION'
  };

  // ArduCopter 飞行模式 (custom_mode)
  const COPTER_MODES = {
    0: 'STABILIZE', 1: 'ACRO', 2: 'ALT_HOLD', 3: 'AUTO', 4: 'GUIDED', 5: 'LOITER', 6: 'RTL',
    7: 'CIRCLE', 9: 'LAND', 11: 'DRIFT', 13: 'SPORT', 14: 'FLIP', 15: 'AUTOTUNE', 16: 'POSHOLD',
    17: 'BRAKE', 18: 'THROW', 19: 'AVOID_ADSB', 20: 'GUIDED_NOGPS', 21: 'SMART_RTL', 22: 'FLOWHOLD',
    23: 'FOLLOW', 24: 'ZIGZAG', 25: 'SYSTEMID', 26: 'AUTOROTATE', 27: 'AUTO_RTL', 28: 'TURTLE'
  };
  const COPTER_MODE_IDS = {};
  for (const k of Object.keys(COPTER_MODES)) COPTER_MODE_IDS[COPTER_MODES[k]] = +k;

  // MAV_AUTOPILOT: 3 = ARDUPILOTMEGA, 12 = PX4
  function modeName(autopilot, customMode, baseMode) {
    if (baseMode != null && (baseMode & 0x80) === 0 && customMode === 0 && !(baseMode & 1)) {
      // 未解锁且未进入自定义模式时, 仍按模式号显示 (ArduCopter STABILIZE=0)
    }
    if (autopilot === 12) {
      const main = (customMode >>> 16) & 0xff;
      const px4 = { 1: 'MANUAL', 2: 'ALTCTL', 3: 'POSCTL', 4: 'AUTO', 5: 'ACRO', 6: 'OFFBOARD', 7: 'STABILIZED', 8: 'RATTITUDE', 9: 'AUTO.RTL', 10: 'AUTO.LOITER', 11: 'AUTO.TAKEOFF', 12: 'AUTO.LAND', 13: 'AUTO.FOLLOW', 14: 'AUTO.MISSION', 15: 'AUTO.READY', 16: 'AUTO.RTGS' };
      return px4[main] || ('PX4#' + main);
    }
    return COPTER_MODES[customMode] || ('MODE_' + customMode);
  }

  const MAV = {
    DEFS: DEFS, DEFS_BY_ID: DEFS_BY_ID,
    STX_V1: STX_V1, STX_V2: STX_V2,
    crcAccumulate: crcAccumulate, crcCalc: crcCalc,
    encodePayload: encodePayload, decodePayload: decodePayload,
    frame: frame, Parser: Parser,
    MAV_CMD: MAV_CMD, MAV_RESULT: MAV_RESULT, MAV_MISSION_RESULT: MAV_MISSION_RESULT, MAV_STATE: MAV_STATE,
    COPTER_MODES: COPTER_MODES, COPTER_MODE_IDS: COPTER_MODE_IDS, modeName: modeName
  };

  global.MAV = MAV;
  if (typeof module !== 'undefined' && module.exports) module.exports = MAV;
})(typeof window !== 'undefined' ? window : globalThis);
