#!/usr/bin/env python3
"""生成 MAVLink v2/v1 黄金测试向量（需要 pymavlink）。
用法: python tests/tools/make_mavlink_vectors.py
输出: tests/fixtures/mavlink_vectors.json  —— 供 tests/mavlink.test.js 交叉校验 JS 编解码器
"""
import json
import os
import sys

from pymavlink.dialects.v20 import ardupilotmega as m


class Null:
    def write(self, b):
        return len(b)


# (消息名, XML 顺序字段值, 是否额外生成 v1 帧)
CASES = [
    ("HEARTBEAT", dict(custom_mode=393218, type=2, autopilot=3, base_mode=81,
                       system_status=4, mavlink_version=3), True),
    ("SYS_STATUS", dict(onboard_control_sensors_present=4294967295,
                        onboard_control_sensors_enabled=4294967295,
                        onboard_control_sensors_health=4294967295, load=250,
                        voltage_battery=16800, current_battery=123, drop_rate_comm=0,
                        errors_comm=0, errors_count1=0, errors_count2=0,
                        errors_count3=0, errors_count4=0, battery_remaining=76), False),
    ("SET_MODE", dict(target_system=1, base_mode=217, custom_mode=3), False),
    ("PARAM_REQUEST_LIST", dict(target_system=1, target_component=1), False),
    ("PARAM_VALUE", dict(param_value=900.0, param_count=1200, param_index=37,
                         param_id="WPNAV_SPEED", param_type=9), False),
    ("PARAM_SET", dict(param_value=900.0, target_system=1, target_component=1,
                       param_id="WPNAV_SPEED", param_type=9), False),
    ("GPS_RAW_INT", dict(time_usec=123456789, fix_type=3, lat=399608000,
                         lon=1163597000, alt=45000, eph=120, epv=150, vel=250,
                         cog=12000, satellites_visible=14), False),
    ("ATTITUDE", dict(time_boot_ms=1000, roll=0.01, pitch=0.02, yaw=1.5,
                      rollspeed=0.0, pitchspeed=0.0, yawspeed=0.1), False),
    ("GLOBAL_POSITION_INT", dict(time_boot_ms=2000, lat=399608123, lon=1163597456,
                                 alt=50123, relative_alt=45123, vx=250, vy=-130,
                                 vz=12, hdg=9012), False),
    ("MISSION_REQUEST", dict(target_system=255, target_component=190, seq=3), False),
    ("MISSION_CURRENT", dict(seq=2), False),
    ("MISSION_REQUEST_LIST", dict(target_system=1, target_component=1), False),
    ("MISSION_COUNT", dict(target_system=1, target_component=1, count=7), False),
    ("MISSION_CLEAR_ALL", dict(target_system=1, target_component=1), False),
    ("MISSION_ITEM_REACHED", dict(seq=4), False),
    ("MISSION_ACK", dict(target_system=1, target_component=1, type=0), False),
    ("MISSION_REQUEST_INT", dict(target_system=255, target_component=190, seq=5), False),
    ("REQUEST_DATA_STREAM", dict(target_system=1, target_component=1,
                                 req_stream_id=0, req_message_rate=4, start_stop=1), False),
    ("MISSION_ITEM_INT", dict(param1=0.0, param2=0.0, param3=0.0, param4=0.0,
                              x=399675300, y=1163605100, z=60.0, seq=3, command=16,
                              target_system=1, target_component=1, frame=3,
                              current=0, autocontinue=1), False),
    ("VFR_HUD", dict(airspeed=0.0, groundspeed=8.5, alt=412.25, climb=1.25,
                     heading=271, throttle=55), False),
    ("COMMAND_LONG", dict(target_system=1, target_component=1, command=183,
                          confirmation=0, param1=9.0, param2=1900.0, param3=0.0,
                          param4=0.0, param5=0.0, param6=0.0, param7=0.0), True),
    ("COMMAND_LONG", dict(target_system=1, target_component=1, command=400,
                          confirmation=0, param1=1.0, param2=21196.0, param3=0.0,
                          param4=0.0, param5=0.0, param6=0.0, param7=0.0), False),
    ("COMMAND_ACK", dict(command=183, result=0), False),
    ("MISSION_ITEM", dict(target_system=1, target_component=1, seq=3, frame=3,
                          command=16, current=0, autocontinue=1, param1=0.0,
                          param2=0.0, param3=0.0, param4=0.0, x=39.96753,
                          y=116.36051, z=60.0), False),
    ("STATUSTEXT", dict(severity=6, text="PreArm: GPS global position unavailable"), False),
]

# 基础帧长度（不含扩展字段, 用于截断扩展/声明 wire length）
BASE_LEN = {
    "HEARTBEAT": 9, "SYS_STATUS": 31, "SET_MODE": 6, "PARAM_REQUEST_LIST": 2,
    "PARAM_VALUE": 25, "PARAM_SET": 23, "GPS_RAW_INT": 30, "ATTITUDE": 28,
    "GLOBAL_POSITION_INT": 28, "MISSION_REQUEST": 4, "MISSION_CURRENT": 2,
    "MISSION_REQUEST_LIST": 2, "MISSION_COUNT": 4, "MISSION_CLEAR_ALL": 2,
    "MISSION_ITEM_REACHED": 2, "MISSION_ACK": 3, "MISSION_REQUEST_INT": 4,
    "REQUEST_DATA_STREAM": 6, "MISSION_ITEM_INT": 37, "VFR_HUD": 20,
    "COMMAND_LONG": 33, "COMMAND_ACK": 3, "MISSION_ITEM": 37, "STATUSTEXT": 51,
}


def make():
    out = []
    for i, (name, fields, want_v1) in enumerate(CASES):
        cls = getattr(m, "MAVLink_%s_message" % name.lower())
        mid = cls.id
        info = m.mavlink_map[mid]
        kw = dict(fields)
        for k in ("param_id", "text"):
            if k in kw and isinstance(kw[k], str):
                kw[k] = kw[k].encode("ascii")
        msg = cls(**kw)
        mav = m.MAVLink(Null(), srcSystem=255, srcComponent=190)
        mav.seq = (i * 7 + 3) & 0xFF
        v2 = msg.pack(mav).hex()
        # 解码回读自检
        parser = m.MAVLink(Null(), srcSystem=1, srcComponent=1)
        parsed = parser.parse_buffer(bytes.fromhex(v2))
        assert parsed and parsed[0].get_type() == name and parsed[0].get_srcSystem() == 255
        rec = {
            "name": name, "msgid": mid, "crcExtra": info.crc_extra,
            "baseLen": BASE_LEN[name], "seq": mav.seq, "sysid": 255, "compid": 190,
            "fields": fields, "v2": v2,
        }
        if want_v1:
            rec["v1"] = msg.pack(mav, force_mavlink1=True).hex()
        out.append(rec)
    return out


if __name__ == "__main__":
    here = os.path.dirname(os.path.abspath(__file__))
    dest = os.path.join(here, "..", "fixtures", "mavlink_vectors.json")
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    data = {
        "generator": "pymavlink %s / ardupilotmega v2.0" % getattr(__import__("pymavlink"), "__version__", "?"),
        "cases": make(),
    }
    with open(dest, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    print("wrote %d cases -> %s" % (len(data["cases"]), os.path.normpath(dest)))
    sys.exit(0)
