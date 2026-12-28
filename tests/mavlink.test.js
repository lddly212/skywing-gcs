/* MAVLink 编解码单元测试: node tests/mavlink.test.js
 * 与 pymavlink 生成的黄金向量逐字节比对 (v1/v2 编码、解码、流式解析、CRC 校验) */
const fs = require('fs');
const path = require('path');
const MAV = require('../js/mavlink.js');

let failed = 0;
function assert(cond, msg) {
  if (!cond) { failed++; console.error('  FAIL  ' + msg); }
  else console.log('  ok    ' + msg);
}
const hex = (u8) => Buffer.from(u8).toString('hex');

const vectorFile = path.join(__dirname, 'fixtures', 'mavlink_vectors.json');
const vectors = JSON.parse(fs.readFileSync(vectorFile, 'utf8')).cases;

console.log('\n[1] 报文定义 (CRC_EXTRA / 字段长度) 与 pymavlink 基准一致');
for (const c of vectors) {
  const def = MAV.DEFS[c.name];
  assert(!!def, c.name + ' 已定义');
  if (!def) continue;
  if (def.id !== c.msgid) assert(false, c.name + ' msgid ' + def.id + ' != ' + c.msgid);
  if (def.crcExtra !== c.crcExtra) assert(false, c.name + ' crcExtra ' + def.crcExtra + ' != ' + c.crcExtra);
  if (def.len !== c.baseLen) assert(false, c.name + ' len ' + def.len + ' != ' + c.baseLen);
}
assert(true, vectors.length + ' 条报文的 id / crcExtra / 长度全部核对');

console.log('\n[2] 逐字节编码比对 (MAVLink v2)');
let encOk = 0;
for (const c of vectors) {
  const f = MAV.frame(c.name, c.fields, { seq: c.seq, sysid: c.sysid, compid: c.compid, version: 2 });
  const got = hex(f);
  if (got !== c.v2) {
    assert(false, c.name + ' 帧不一致\n    js  =' + got + '\n    py  =' + c.v2);
  } else encOk++;
}
assert(encOk === vectors.length, '全部 ' + vectors.length + ' 帧与 pymavlink 输出字节级一致');

console.log('\n[3] MAVLink v1 编码比对');
for (const c of vectors.filter((x) => x.v1)) {
  const f = MAV.frame(c.name, c.fields, { seq: c.seq, sysid: c.sysid, compid: c.compid, version: 1 });
  assert(hex(f) === c.v1, c.name + ' v1 帧字节级一致');
}

console.log('\n[4] 解码与流式解析');
{
  const p = new MAV.Parser();
  let count = 0, allFieldsOk = true, namesOk = true;
  // 把全部帧首尾相接并夹带噪声字节, 一次喂入
  const parts = [new Uint8Array([0x00, 0x11, 0x22, 0xff])];
  for (const c of vectors) parts.push(Buffer.from(c.v2, 'hex'));
  parts.push(new Uint8Array([0xfd, 0x05, 0x00]));   // 不完整帧, 留待后续
  const merged = Buffer.concat(parts);
  // 逐字节喂入, 模拟串口零散到达
  const msgs = [];
  for (let i = 0; i < merged.length; i++) msgs.push.apply(msgs, p.push(merged.subarray(i, i + 1)));
  assert(msgs.length === vectors.length, '解析出 ' + msgs.length + ' / ' + vectors.length + ' 帧');
  for (let i = 0; i < vectors.length; i++) {
    const c = vectors[i], m = msgs[i];
    if (!m || m.name !== c.name) { namesOk = false; continue; }
    for (const k of Object.keys(c.fields)) {
      const want = c.fields[k], got = m.fields[k];
      if (typeof want === 'string') {
        if (String(got).replace(/\0+$/, '') !== want) { allFieldsOk = false; console.error('    field', c.name, k, JSON.stringify(got), '!=', JSON.stringify(want)); }
      } else if (typeof want === 'number') {
        // f32 为单精度, 用相对误差比较
        if (Math.abs(got - want) > Math.max(1e-6, Math.abs(want) * 1e-6)) { allFieldsOk = false; console.error('    field', c.name, k, got, '!=', want); }
      }
    }
    if (m.sysid !== c.sysid || m.compid !== c.compid || m.seq !== c.seq) namesOk = false;
  }
  assert(namesOk, '报文顺序 / 名称 / 源地址 / 序号正确');
  assert(allFieldsOk, '全部字段解码值与 pymavlink 输入一致');
  assert(p.stats.rxBadCrc === 0, '无误判 CRC 错误 (badCrc=' + p.stats.rxBadCrc + ')');
}

console.log('\n[5] 错误帧与边界');
{
  const p = new MAV.Parser();
  const good = MAV.frame('HEARTBEAT', { custom_mode: 3, type: 2, autopilot: 3, base_mode: 81, system_status: 4, mavlink_version: 3 }, { seq: 1, sysid: 1, compid: 1 });
  const bad = Uint8Array.from(good); bad[12] ^= 0xff;      // 破坏载荷
  const out1 = p.push(bad);
  assert(out1.length === 0 && p.stats.rxBadCrc >= 1, 'CRC 错误帧被丢弃并计数');
  // 坏帧后紧跟好帧: 解析器重新同步成功
  const out2 = p.push(Uint8Array.from([].slice.call(bad).concat([].slice.call(good))));
  assert(out2.length === 1 && out2[0].fields.custom_mode === 3, '坏帧之后可重新同步并解出后续好帧');
  // 未知 msgid 的帧被整帧跳过, 后续帧仍可解析
  const unk = new Uint8Array(21); unk[0] = 0xfd; unk[1] = 9; unk[4] = 2; unk[7] = 0xee; unk[8] = 0xee; unk[9] = 0x00;
  const out3 = new MAV.Parser().push(Buffer.concat([unk, Buffer.from(good)]));
  assert(out3.length === 1 && out3[0].name === 'HEARTBEAT', '未知 msgid 帧被跳过且不影响后续解析');
  // 截断载荷 v2 帧 (MISSION_CURRENT 只发 1 字节) 应补零解出 seq
  const mc = MAV.frame('MISSION_CURRENT', { seq: 7 }, { seq: 9, sysid: 1, compid: 1 });
  const trunc = mc.slice(0, mc.length - 1); trunc[1] = 1;     // len=1, 去掉一个载荷字节... 重新计算 CRC
  // 手工构造: fd 01 00 00 09 01 01 2a 00 00 07 crc crc
  const body = [0x01, 0x00, 0x00, 0x09, 0x01, 0x01, 0x2a, 0x00, 0x00, 0x07];
  const crc = MAV.crcCalc(new Uint8Array(body), 0, body.length, MAV.DEFS.MISSION_CURRENT.crcExtra);
  const frameT = new Uint8Array([0xfd].concat(body, [crc & 0xff, crc >> 8]));
  const out4 = new MAV.Parser().push(frameT);
  assert(out4.length === 1 && out4[0].name === 'MISSION_CURRENT' && out4[0].fields.seq === 7, '载荷尾零截断的帧可正确解出 seq=7');
  void trunc;
}

console.log('\n[6] 字符串与边界值');
{
  const st = MAV.frame('STATUSTEXT', { severity: 6, text: 'PreArm: Compass not calibrated' }, { seq: 3, sysid: 1, compid: 1 });
  const m = new MAV.Parser().push(st)[0];
  assert(m.fields.text === 'PreArm: Compass not calibrated' && m.fields.severity === 6, 'STATUSTEXT 文本往返一致');
  const long = MAV.frame('STATUSTEXT', { severity: 4, text: 'x'.repeat(80) }, { seq: 3, sysid: 1, compid: 1 });
  const m2 = new MAV.Parser().push(long)[0];
  assert(m2.fields.text.length === 49, '超长文本截断到 49 字节 (预留 NUL), 实得 ' + m2.fields.text.length);
  const ps = MAV.frame('PARAM_SET', { param_value: 9.0, target_system: 1, target_component: 1, param_id: 'WPNAV_SPEED', param_type: 9 }, { seq: 3, sysid: 255 });
  const m3 = new MAV.Parser().push(ps)[0];
  assert(m3.fields.param_id === 'WPNAV_SPEED' && Math.abs(m3.fields.param_value - 9) < 1e-6, 'PARAM_SET 往返一致');
  const neg = MAV.frame('GLOBAL_POSITION_INT', { time_boot_ms: 1, lat: -339688000, lon: -707283000, alt: -1200, relative_alt: 5000, vx: -250, vy: 130, vz: -45, hdg: 35999 }, {});
  const m4 = new MAV.Parser().push(neg)[0];
  assert(m4.fields.lat === -339688000 && m4.fields.lon === -707283000 && m4.fields.vx === -250 && m4.fields.vz === -45, '有符号字段 (南纬/西经/负速度) 往返一致');
}

console.log('\n[7] 模式名映射');
{
  assert(MAV.modeName(3, 4, 0) === 'GUIDED' && MAV.modeName(3, 3, 0) === 'AUTO' && MAV.modeName(3, 6, 0) === 'RTL' && MAV.modeName(3, 9, 0) === 'LAND', 'ArduCopter 模式映射正确');
  assert(MAV.COPTER_MODE_IDS.GUIDED === 4 && MAV.COPTER_MODE_IDS.AUTO === 3 && MAV.COPTER_MODE_IDS.RTL === 6 && MAV.COPTER_MODE_IDS.LAND === 9 && MAV.COPTER_MODE_IDS.LOITER === 5, '模式名反查 ID 正确');
  assert(MAV.modeName(12, (6 << 16) | 0x01000000, 0) === 'OFFBOARD', 'PX4 模式名可读');
}

console.log('\n' + (failed ? '有 ' + failed + ' 项失败' : '完成。全部通过'));
process.exit(failed ? 1 : 0);
