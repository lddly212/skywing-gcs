#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
雁航 SkyWing GCS — MAVLink 中继桥 (server/mavlink_bridge.py)
==============================================================
把浏览器里的 SkyWing GCS（WebSocket，纯 MAVLink 字节流）桥接到真实链路。
仅使用 Python 标准库，零第三方依赖。

三种上游模式（任选其一）:
  1) 外发 UDP (默认): 把字节发往指定地址, 适用于 ArduPilot SITL 或 WiFi 数传
       python server/mavlink_bridge.py --udp 127.0.0.1:14550
  2) 监听 UDP: 接受飞控/数传模块主动上报 (如 ESP32 / 4G DTU 回传模式)
       python server/mavlink_bridge.py --listen 0.0.0.0:14550
       # 客户端连接 ws://127.0.0.1:8765
  3) TCP 客户端: 适用于 SITL tcp:5760、ser2net/socat 转发的串口
       python server/mavlink_bridge.py --tcp 127.0.0.1:5760

地面站在浏览器中打开 index.html → 实机操控 → 连接飞控 → 网络桥接 (WebSocket)
地址填 ws://127.0.0.1:8765 即可。

说明: 本桥只做字节转发, 不解析 MAVLink; 协议解析/命令/任务握手都在浏览器端
(js/mavlink.js + js/fcu.js) 完成, 因此同一套逻辑通用于 虚拟飞控 / USB 直连 / 网络桥接。
"""
import argparse
import base64
import hashlib
import select
import signal
import socket
import struct
import sys
import time

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_WS_FRAME = 1 << 20        # 单帧上限 1 MiB


def log(msg):
    sys.stdout.write("[bridge %s] %s\n" % (time.strftime("%H:%M:%S"), msg))
    sys.stdout.flush()


# ----------------------------------------------------------------------------
# WebSocket (RFC 6455) 服务端最小实现
# ----------------------------------------------------------------------------
class WsClient:
    def __init__(self, sock, addr):
        self.sock = sock
        self.addr = addr
        self.buf = bytearray()
        self.handshaked = False
        self.closed = False

    def service_handshake(self):
        """读取 HTTP 升级请求并回 101。返回 True 表示握手完成。"""
        if b"\r\n\r\n" not in self.buf:
            return False
        head, rest = bytes(self.buf).split(b"\r\n\r\n", 1)
        key = None
        for line in head.decode("latin1").split("\r\n")[1:]:
            if line.lower().startswith("sec-websocket-key:"):
                key = line.split(":", 1)[1].strip()
        if not key:
            self.closed = True
            return False
        accept = base64.b64encode(hashlib.sha1((key + WS_GUID).encode("ascii")).digest()).decode("ascii")
        resp = ("HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                "Sec-WebSocket-Accept: " + accept + "\r\n\r\n")
        self.sock.sendall(resp.encode("ascii"))
        self.buf = bytearray(rest)
        self.handshaked = True
        return True

    def read_frames(self):
        """从缓冲区解析完整帧, 返回 [(opcode, payload_bytes)]。"""
        out = []
        b = self.buf
        while True:
            if len(b) < 2:
                break
            opcode = b[0] & 0x0F
            masked = bool(b[1] & 0x80)
            ln = b[1] & 0x7F
            pos = 2
            if ln == 126:
                if len(b) < 4:
                    break
                ln = struct.unpack(">H", bytes(b[2:4]))[0]
                pos = 4
            elif ln == 127:
                if len(b) < 10:
                    break
                ln = struct.unpack(">Q", bytes(b[2:10]))[0]
                pos = 10
            if ln > MAX_WS_FRAME:
                self.closed = True
                break
            need = pos + (4 if masked else 0) + ln
            if len(b) < need:
                break
            if masked:
                mask = bytes(b[pos:pos + 4])
                raw = bytes(b[pos + 4:need])
                data = bytes(raw[i] ^ mask[i & 3] for i in range(ln))
            else:
                data = bytes(b[pos:need])
            del b[:need]
            out.append((opcode, data))
        return out

    def send_frame(self, payload, opcode=0x2):
        if self.closed:
            return False
        header = bytearray([0x80 | opcode])
        n = len(payload)
        if n < 126:
            header.append(n)
        elif n < 65536:
            header.append(126)
            header += struct.pack(">H", n)
        else:
            header.append(127)
            header += struct.pack(">Q", n)
        try:
            self.sock.sendall(bytes(header) + payload)
            return True
        except OSError:
            self.closed = True
            return False


# ----------------------------------------------------------------------------
# 上游链路
# ----------------------------------------------------------------------------
class Upstream:
    """kind: udp-out / udp-listen / tcp"""

    def __init__(self, args):
        self.kind = None
        self.sock = None
        self.peer = None            # udp 对端地址
        self.target = None          # tcp 目标
        self.args = args
        self.last_reconnect = 0.0
        self._dropped = 0

        if args.udp:
            host, port = split_host_port(args.udp, 14550)
            self.kind = "udp-out"
            self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            self.sock.connect((host, port))
            self.target = (host, port)
            log("上游 UDP 外发 → %s:%d" % (host, port))
        elif args.listen:
            host, port = split_host_port(args.listen, 14550)
            self.kind = "udp-listen"
            self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            self.sock.bind((host, port))
            log("上游 UDP 监听 %s:%d（等待飞控/数传上报）" % (host, port))
        elif args.tcp:
            host, port = split_host_port(args.tcp, 5760)
            self.kind = "tcp"
            self.target = (host, port)
            log("上游 TCP 客户端 → %s:%d" % (host, port))
            self._tcp_connect()

    def _tcp_connect(self):
        self.last_reconnect = time.time()
        if self.sock:
            try:
                self.sock.close()
            except OSError:
                pass
            self.sock = None
        try:
            self.sock = socket.create_connection(self.target, timeout=3)
            self.sock.settimeout(None)
            log("TCP 已连接 %s:%d" % self.target)
        except OSError as e:
            self.sock = None
            log("TCP 连接失败 (%s)，稍后重试" % e)

    def fileno(self):
        return self.sock.fileno() if self.sock else -1

    def send_from_gcs(self, data):
        """地面站 → 飞控"""
        if self.kind == "tcp":
            if not self.sock:
                return False
            try:
                self.sock.sendall(data)
                return True
            except OSError:
                self._tcp_connect()
                return False
        if self.kind == "udp-listen":
            if not self.peer:
                self._dropped += 1
                return False
            try:
                self.sock.sendto(data, self.peer)
                return True
            except OSError:
                return False
        # udp-out
        try:
            self.sock.send(data)
            return True
        except OSError:
            return False

    def recv(self):
        """飞控 → 地面站; 返回 bytes 或 None"""
        if not self.sock:
            return None
        try:
            if self.kind == "tcp":
                data = self.sock.recv(65536)
                if not data:
                    log("TCP 对端关闭，准备重连")
                    self._tcp_connect()
                    return None
                return data
            if self.kind == "udp-listen":
                data, addr = self.sock.recvfrom(65535)
                if addr != self.peer:
                    self.peer = addr
                    log("学习到飞控地址 %s:%d" % addr)
                return data
            return self.sock.recv(65535)
        except (BlockingIOError, socket.timeout, InterruptedError):
            return None
        except OSError:
            return None

    def maintain(self):
        if self.kind == "tcp" and not self.sock and time.time() - self.last_reconnect > 1.0:
            self._tcp_connect()


def split_host_port(text, default_port):
    if ":" in text:
        host, port = text.rsplit(":", 1)
        return (host or "127.0.0.1", int(port))
    return (text, default_port)


# ----------------------------------------------------------------------------
# 主循环
# ----------------------------------------------------------------------------
def main():
    ap = argparse.ArgumentParser(description="SkyWing GCS MAVLink WebSocket 中继桥（零依赖）")
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--udp", help="外发 UDP 地址 host:port，如 127.0.0.1:14550 (SITL 默认)")
    g.add_argument("--listen", help="监听 UDP 地址，如 0.0.0.0:14550（飞控/数传主动上报）")
    g.add_argument("--tcp", help="TCP 目标 host:port，如 127.0.0.1:5760 (SITL tcp 或 ser2net)")
    ap.add_argument("--ws-host", default="127.0.0.1", help="WebSocket 监听地址（默认仅本机 127.0.0.1）")
    ap.add_argument("--ws-port", type=int, default=8765, help="WebSocket 端口（默认 8765）")
    args = ap.parse_args()
    if not (args.udp or args.listen or args.tcp):
        args.udp = "127.0.0.1:14550"

    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind((args.ws_host, args.ws_port))
    server.listen(8)
    log("WebSocket 监听 ws://%s:%d" % (args.ws_host, args.ws_port))

    up = Upstream(args)
    clients = []
    stats = {"up_bytes": 0, "down_bytes": 0, "up_pkts": 0, "down_pkts": 0, "clients": 0}
    running = True

    def on_signal(signum, frame):
        nonlocal running
        running = False

    try:
        signal.signal(signal.SIGINT, on_signal)
        signal.signal(signal.SIGTERM, on_signal)
    except (ValueError, AttributeError):
        pass

    def broadcast_upstream(data):
        """飞控数据 → 所有已握手客户端"""
        stats["down_bytes"] += len(data)
        stats["down_pkts"] += 1
        dead = []
        for c in clients:
            if not c.send_frame(data, 0x2):
                dead.append(c)
        for c in dead:
            drop_client(c, "发送失败")

    def drop_client(c, why):
        if c in clients:
            clients.remove(c)
            stats["clients"] = len(clients)
            log("客户端断开 %s:%d (%s)，当前 %d 个" % (c.addr[0], c.addr[1], why, len(clients)))
        try:
            c.sock.close()
        except OSError:
            pass

    log("就绪：浏览器 实机操控 → 网络桥接 → ws://%s:%d" % (args.ws_host, args.ws_port))

    while running:
        rlist = [server]
        if up.sock is not None:
            rlist.append(up.sock)
        rlist.extend(c.sock for c in clients)
        try:
            readable, _, _ = select.select(rlist, [], [], 0.2)
        except (OSError, ValueError):
            time.sleep(0.05)
            continue

        for s in readable:
            if s is server:
                try:
                    cs, addr = server.accept()
                    cs.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                    clients.append(WsClient(cs, addr))
                    log("新客户端 %s:%d" % addr)
                except OSError:
                    pass
            elif up.sock is not None and s is up.sock:
                data = up.recv()
                if data:
                    broadcast_upstream(data)
            else:
                c = next((x for x in clients if x.sock is s), None)
                if c is None:
                    continue
                try:
                    chunk = s.recv(65536)
                except OSError:
                    chunk = b""
                if not chunk:
                    drop_client(c, "连接关闭")
                    continue
                c.buf += chunk
                if not c.handshaked:
                    if not c.service_handshake():
                        if c.closed:
                            drop_client(c, "握手失败")
                        continue
                    stats["clients"] = len(clients)
                    log("WebSocket 握手完成 %s:%d（在线 %d）" % (c.addr[0], c.addr[1], len(clients)))
                for opcode, payload in c.read_frames():
                    if opcode in (0x2, 0x1):        # 二进制 / 文本 均视为 MAVLink 字节流
                        if payload:
                            stats["up_bytes"] += len(payload)
                            stats["up_pkts"] += 1
                            up.send_from_gcs(payload)
                    elif opcode == 0x8:             # close
                        c.send_frame(b"", 0x8)
                        c.closed = True
                    elif opcode == 0x9:             # ping → pong
                        c.send_frame(payload, 0xA)
                if c.closed:
                    drop_client(c, "关闭")

        up.maintain()

    log("退出。累计 GCS→飞控 %d 包 / %d 字节, 飞控→GCS %d 包 / %d 字节" % (
        stats["up_pkts"], stats["up_bytes"], stats["down_pkts"], stats["down_bytes"]))
    for c in clients:
        try:
            c.sock.close()
        except OSError:
            pass
    try:
        server.close()
    except OSError:
        pass


if __name__ == "__main__":
    main()
