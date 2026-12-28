# 雁航 SkyWing GCS · 低空无人机物资输送地面站

> 对应项目：《自主巡航低空无人机物资输送系统设计》（北京邮电大学 2026 年雏雁计划立项项目，负责人：刘晓博，指导教师：吴建伟）
>
> 本项目预期成果之一为“形成一套包含航线规划、避障和地面站界面在内的开源软件”。本目录即该成果的可运行原型：**零依赖、纯前端、双击即用**的无人机任务地面站。
>
> 软件包含两个并列视图：**任务仿真**（离线推演规划、避障、能耗与全流程状态机）与 **实机操控**（真实卫星/路网地图导航 + 浏览器内 MAVLink v2 直连 Pixhawk / SITL / 数传，真正解锁、起飞、引导、投放、返航与上传航线）。

### 界面预览

| 实机操控 · 卫星影像与航线 | 实机操控 · 引导飞行 |
| --- | --- |
| ![实机操控-初始](docs/screenshots/live-01-init.png) | ![实机操控-引导](docs/screenshots/live-03-guide.png) |
| **实机操控 · 路网图层** | **实机操控 · 自动任务完成** |
| ![实机操控-路网](docs/screenshots/live-02-street.png) | ![实机操控-任务完成](docs/screenshots/live-04-mission-done.png) |
| **任务仿真 · 规划界面** | **任务仿真 · 动态威胁在线重规划** |
| ![任务仿真-初始](docs/screenshots/sim-01-init.png) | ![任务仿真-重规划](docs/screenshots/sim-02-replan.png) |

---

## 一、快速开始

1. 直接双击打开 `index.html`（推荐 Chrome / Edge，无需服务器、无需安装依赖）。
2. 点击右上角 **▶ 开始任务**，默认以 1× 真实速度推演；底部状态栏可切到 2× / 4× / 8× 加速观察。
3. 想先看效果：点 **① 校园快递投送** 预设 → **▶ 开始任务** → 8×，约 45 秒走完“设定任务 → 自主巡航 → 定点投递 → 自动返航”全流程。
4. 点右上角 **ⓘ 设计说明** 可查看系统架构、软件模块、通信协议、路线图四个页签，内容与立项申请书逐项对应。
5. 点右上角 **🛡 实机操控** 进入实机视图（需联网加载 Esri 瓦片）：先在地图上选好起飞点 / 投送点，点 **连接飞控 → 内置虚拟飞控（回环）**，即可无硬件体验 解锁 → 起飞 → 引导 → 返航 / 上传航线 → AUTO 自动任务。接真机见下一节。

**无需构建、无需 `npm install`，整个软件就是 `index.html + css/ + js/` 三个部分。**

---

## 二、实机操控模式（真实导航 + 飞控直连）

点击顶栏 **🛡 实机操控** 进入与“任务仿真”并列的第二个视图（`#liveApp`，`css/live.css` + `js/live.js`）。两套视图共享同一份规划引擎，但实机模式不再使用仿真内核，而是：

- **真实地图导航**：Esri 在线瓦片（卫星影像 `World_Imagery` + 暗色路网 `Canvas/World_Dark_Gray_Base`，需联网；断网自动降级为网格并提示），WGS84 / 局部 ENU / UTM 坐标换算，坐标搜索（十进制度、带半球字母、度分秒），光标与地图中心经纬度、距起飞点距离与方位、比例尺、UTM 网格，圆形 / 多边形电子围栏。
  > 实测 Esri `World_Street_Map` / `World_Topo_Map` 在中国大陆 z≥14 仅返回 “Map data not yet available” 占位瓦片，故街道图层改用暗色路网 `Canvas/World_Dark_Gray_Base`（原生到 z16，更高缩放自动放大显示），与 WGS84 严格对齐、与深色界面协调。
- **真实飞控链路**：浏览器内纯 JS 实现 MAVLink v1/v2 编解码（24 种报文、CRC-16/MCRF4XX、流式解析、v2 载荷截尾），三种链路可选：

| 链路 | 说明 | 适用 |
| --- | --- | --- |
| 内置虚拟飞控（回环） | 浏览器内模拟一台运行 ArduCopter 的 Pixhawk，只收发真实 MAVLink v2 字节流，无需任何硬件 | 演示、培训、无器材时演练全流程 |
| USB 串口直连（Web Serial） | 桌面版 Chrome / Edge 选择 Pixhawk USB 口或数传串口，波特率 57600 / 115200 / 921600 | 电脑 USB 直连飞控 / 数传电台 |
| 网络桥接（WebSocket） | 连接 `server/mavlink_bridge.py`，由桥转发到 SITL UDP、数传 UDP 或 TCP | SITL 联调、WiFi / 4G 远程链路 |

### 连接真机（Pixhawk / ArduCopter）的准备

1. 飞控固件：ArduCopter 4.x（PX4 仅做了模式名映射，未实测）。
2. 飞控参数：TELEM 口（如 `SERIAL1_PROTOCOL=2`）设为 MAVLink2；USB 直连时 `SERIAL0_PROTOCOL` 默认即 MAVLink；数传电台两端波特率一致（常用 57600）；`SYSID_MYGCS=255` 与地面站默认一致。
3. 浏览器要求：USB 串口需 **桌面版 Chrome / Edge**，且页面运行在 `https://`、`localhost` 或 `file://` 下；若被浏览器策略拦截，用中继桥接最稳妥。
4. 建议先在 **SITL** 上联调：`sim_vehicle.py -v ArduCopter --console`，再启动中继桥并连接：
   ```bash
   python server/mavlink_bridge.py --udp 127.0.0.1:14550      # SITL 默认输出端口
   ```
   连接弹窗选「网络桥接」，地址 `ws://127.0.0.1:8765`，点连接。
5. 其他桥接模式（纯标准库实现，Windows / Linux / macOS 通用，`--help` 查看全部参数）：
   ```bash
   python server/mavlink_bridge.py --listen 0.0.0.0:14550     # 监听数传 / 地面站 UDP 遥测
   python server/mavlink_bridge.py --tcp 127.0.0.1:5760       # 串口转 TCP（socat / ser2net 暴露的 5760）
   ```

### 实机操控视图能做什么

| 功能 | 界面位置 | 对应 MAVLink |
| --- | --- | --- |
| 连接 / 断开、链路状态、心跳看门狗（3 s 无心跳判链路中断） | 顶栏「连接飞控」、右侧「飞行操控」连接行 | `HEARTBEAT`（1 Hz） |
| 遥测 HUD：模式、解锁、电池、卫星 / GPS 定位、高度、地速、垂速、航向、电流、遥测速率 | 顶栏芯片 + 右侧 HUD + 地图无人机图标 | `HEARTBEAT / GLOBAL_POSITION_INT / ATTITUDE / VFR_HUD / GPS_RAW_INT / SYS_STATUS` |
| 解锁 / 上锁 | 「解锁 ARM」「上锁 DISARM」 | `COMMAND_LONG MAV_CMD_COMPONENT_ARM_DISARM(400)` |
| 模式切换（GUIDED / LOITER / ALT_HOLD / STABILIZE / AUTO / RTL / LAND） | 模式下拉 +「切换模式」 | `SET_MODE` |
| 起飞 | 起飞高度 +「起飞 TAKEOFF」（自动先切 GUIDED） | `COMMAND_LONG MAV_CMD_NAV_TAKEOFF(22)` |
| 引导飞行 | 「引导飞行」后在卫星图上点选目标点（目标高度取巡航高度滑块） | `COMMAND_LONG MAV_CMD_DO_REPOSITION(192)` |
| 悬停 / 返航 / 降落 | 「悬停 HOLD」「返航 RTL」「降落 LAND」 | `SET_MODE LOITER`、`MAV_CMD_NAV_RETURN_TO_LAUNCH(20)`、`MAV_CMD_NAV_LAND(21)` |
| 投放机构 | 「投放 SERVO9→1900」「舵机复位 1100」 | `COMMAND_LONG MAV_CMD_DO_SET_SERVO(183)` |
| 实景航线规划 | 左栏设起飞点 / 投送点 / 巡航高度 / 投送高度 / 安全裕度；地图上拖动或点选；圆形 / 多边形围栏自动绕行 | 本地 `Planner.plan()`，世界范围随任务动态生成（栅格 10 m，过大自动放大） |
| 上传航线 / 一键执行 | 「上传航线」「上传并执行」（先上传，再解锁并切 AUTO） | `MISSION_COUNT → MISSION_REQUEST_INT → MISSION_ITEM_INT → MISSION_ACK`、`MISSION_CLEAR_ALL` |
| 任务进度 | 「飞控任务序列」逐项高亮：待执行 / 执行中 / 已到达 | `MISSION_CURRENT`、`MISSION_ITEM_REACHED` |
| 参数读写 | 「飞控参数」WPNAV_SPEED / RTL_ALT / LAND_SPEED，读取 / 写入 | `PARAM_REQUEST_LIST`、`PARAM_SET`、`PARAM_VALUE` |
| 导出 | 「导出 .waypoints」QGC WPL 110 | — |

**安全设计**：指令带超时重发与 `COMMAND_ACK` 确认（`IN_PROGRESS` 继续等待）；链路断开时所有挂起操作立即失败并提示；飞机解锁状态下拒绝断开链路；参数写入须由 `PARAM_VALUE` 回读确认；实机模式下仿真视图的快捷键全部被拦截，两套视图互不干扰。

### 实机模式快捷键与鼠标

| 操作 | 说明 |
| --- | --- |
| 左键拖动 / 右键拖动 | 平移地图 |
| 滚轮 | 以指针为中心缩放（3 ~ 19 级） |
| `V` `H` `D` `G` | 选择（可拖动起飞点 / 投送点）/ 点选起飞点 / 点选投送点 / 点选引导目标 |
| `C` `P` | 按住拖动画圆形围栏 / 逐点点击画多边形（点回起点、双击或 `Enter` 闭合，`Backspace` 退一点） |
| `F` `1` `2` `+` `-` `Esc` | 适配视野 / 卫星图 / 街道图 / 缩放 / 取消当前工具 |

---

## 三、界面与操作（任务仿真）

布局为三栏任务控制台：**左栏任务规划 → 中央战术地图 → 右栏遥测与日志**。

| 区域 | 内容 |
| --- | --- |
| 顶栏 | 阶段状态、飞行模式（STANDBY / AUTO.MISSION / RTL / LAND / DISARMED）、链路质量、电量、任务时钟；开始/暂停、立即返航、重置、设计说明 |
| 左栏 | 场景预设；起点/投放点坐标；巡航高度、投放高度、巡航速度、安全裕度（障碍膨胀）、任务载重、规划算法（A* / Dijkstra）；风向风速、动态威胁开关；障碍物列表与增删；统计卡（总航程、预计耗时、预计耗电、航点数、扩展节点、规划耗时）；导出任务 JSON / QGC `.waypoints` |
| 中央地图 | 10 m 坐标网格、建筑区块、道路、绿地、水体、障碍物及安全裕度膨胀图层、去程/返程航线与流向光点、已飞航迹、航点编号、无人机四旋翼（携带包装箱 → 绞盘投放动画）、比例尺、指南针；工具条（选择 / 起点 / 投放点 / 画矩形障碍 / 画圆形障碍） |
| 右栏 | 相位卡、姿态罗盘、电量与电压、高度/地速/垂速/航向/距目标/预计到达/卫星/链路时延；飞行曲线（电量 + 高度/地速双轴）；航点序列（状态：待执行 / 执行中 / 已完成 / 已跳过）；MAVLink 报文日志 |

### 鼠标与快捷键

| 操作 | 说明 |
| --- | --- |
| 滚轮 | 以指针为中心缩放地图（0.65× ~ 3.4×） |
| 右键拖动 | 平移地图 |
| 左键点击障碍物 | 选中（Del 删除） |
| 工具：`V` 选择 / `H` 起点 / `D` 投放点 / `B` 矩形障碍 / `C` 圆形障碍 / `Esc` 取消 | 在地图上直接编辑任务 |
| `空格` | 开始 / 暂停 |
| `R` 返航 | 立即返航并重新规划返航线 |
| `Shift+R` | 重置任务 |
| `1` `2` `3` | 切换场景：校园快递投送 / 跨校区应急投送 / 动态威胁绕行 |
| 运行中 | 自动锁定编辑（工具条变灰并提示），防止推演途中改动任务 |

---

## 四、功能清单（与立项书“研究内容”对应）

| 立项书研究内容 | 本原型实现 |
| --- | --- |
| ① 航线规划算法 | 10 m 栅格 + 障碍按安全裕度向外膨胀；8 邻域 **A\*** 与 **Dijkstra** 可一键切换（二叉最小堆优先队列）；对角移动禁止从两障碍角之间穿过；贪心视线法（string-pulling）平滑；输出航程、拐点数、扩展节点数、规划耗时 |
| ② 避障与实时重规划 | 静态避障：规划期栅格膨胀 + 平滑后逐段安全裕度复检；动态避障：对移动圆形威胁做航段前瞻检测，触发 **航段级在线重规划**，把规避航点插入当前航段之前（日志打印“在线重规划 #N”并生成 `detour` 航点） |
| ③ 任务流程控制 | 内建状态机：`IDLE → TAKEOFF → OUTBOUND → DROP_DESCEND → DROPPING → CLIMB → RETURN → LAND → DONE`，支持中途 `RTL` 与 `FORCED_LAND` 分支；含加减速限制、航向平滑、风对地速的影响 |
| ④ 能耗与续航估算 | 功率模型：悬停（含载重）+ 型阻（v²）+ 爬升（m·g·vz）+ 风阻 + 航电常数；6S 10400 mAh ≈ 230.9 Wh；规划前即给出预计耗时/耗电，并与仿真实测对照（单测误差 < 8% / < 4%） |
| ⑤ 地面站与通信协议 | 地面站界面（本目录）；按 **MAVLink v2** 语义模拟报文流并展示：HEARTBEAT、MISSION_COUNT / REQUEST_INT / ITEM_INT / ACK、MISSION_ITEM_REACHED、COMMAND_LONG（MAV_CMD_DO_SET_SERVO 投放绞盘）、GLOBAL_POSITION_INT、ATTITUDE、SYS_STATUS、STATUSTEXT |
| ⑥ 安全策略 | 电量 < 20% 自动返航（RTL）；电量归零迫降；投放窗口内收到 RTL 时延迟到投放完成后执行；投递完成自动返航、自动降落并锁定 |
| 成果交付物 | 可导出 `skywing-mission/1.0` 任务 JSON 与 QGC WPL 110 `.waypoints` 文件，可被真实地面站软件读取 |

### 三个内置场景

| 预设 | 障碍物 | 特点 |
| --- | --- | --- |
| 01 校园快递投送 | 7 栋建筑（图书馆、教学楼 A/B、体育馆、实验楼等）+ 2 处禁飞/威胁区 | 默认场景，航线绕行教学楼群，演示完整流程 |
| 02 跨校区应急投送 | 密集矩形建筑 + 2 处圆形威胁 | 航程更长（> 2 km），贴边绕行，观察平滑与裕度校验 |
| 03 动态威胁绕行 | 静态障碍 + 1 个移动圆形威胁（`dynamic: true`，沿航线往返巡逻） | 在线重规划，生成规避航点 |

---

## 五、算法与模型要点

**坐标与几何**
- 世界坐标：1200 m × 860 m，x 向东、y 向北，原点约北纬 39.9608°、东经 116.3597°（北京邮电大学西土城校区附近）。
- 屏幕 y 轴翻转；`E/N` 坐标与 `lat/lon` 实时换算（`Planner.toLatLon`）。

**栅格与膨胀（保守）**
- 20×10 网格，10 m 一格。
- 对矩形/圆形障碍外扩 `margin`（默认 12 m）。
- 为避免平滑线擦过障碍角点，**格子中心与四个角点中任一点落入膨胀区即封锁整格**；起终点所在格强制可通行，起终点四邻被占满时清除 3×3 邻域。

**搜索与平滑**
- 8 邻域，对角代价 √2·cell；禁止对角穿越两障碍夹角。
- A* 启发式：欧氏距离（可保证最优）；Dijkstra 等价于启发式置零，单测验证两者路径代价一致。
- 平滑：从当前点向后续最远可见点拉直，可见性判定用“线段每隔 2 m 采样 + 段内不进入膨胀区”。
- 平滑后**逐段复检安全裕度**，不满足则退回栅格折线（单测以 `margin - 0.5` 复检，零违规）。

**能耗与时间估算**
```
power(st) = hover(372 + 58·payloadKg)
          + drag(1.65·v²)
          + climb(9.81·(2.4 + payloadKg)·max(0, vz))
          + wind(6.5·wind·(0.6 + v/14))
          + avionics(22)          [W]
```
- 任务电量 = 去程 + 垂直爬升/下降 + 投放悬停 + 返程 + 降落 各阶段功率 × 时长；电池能量 230.9 Wh，可用区间按 90% DoD 计算。

**仿真内核**
- 固定子步长 ≤ 0.05 s 积分；加速倍率只改变步进速度，不改变物理。
- 航点状态 `pending / active / done / skipped`，到达判定用水平距离 + 高度容差。
- 航迹每 0.25 s 采样一次写入 `history`，驱动右侧飞行曲线。
- 投放动作持续 2.8 s，期间输出 `MAV_CMD_DO_SET_SERVO param2=1900` 与包装箱下降动画。
- 动态威胁每 4.5 s 最多触发一次重规划，前瞻 `max(90, v·9)` m；`replan` 以 `margin + 8` 从无人机**当前瞬时位置**重规划到当前航段终点，`applyDetour` 删除未到达的中间航点并在目标航点前插入 `detour` 航点。

---

## 六、软件架构

```
┌────────────────────────────────────────────────────────────────────┐
│  任务仿真视图  index.html / css/style.css / js/app.js             │
│  战术地图(Canvas 2D) · 规划面板 · 遥测曲线 · 日志 · 导出 · 快捷键    │
├───────────────────────────────┬────────────────────────────────────┤
│  规划引擎 js/planner.js        │  仿真内核 js/sim.js                │
│  栅格/膨胀/A*/Dijkstra/平滑/   │  飞行状态机/运动学/能耗/威胁前瞻/    │
│  能耗模型/坐标换算             │  在线重规划/MAVLink 事件            │
├───────────────────────────────┼────────────────────────────────────┤
│  实机操控视图  js/live.js + js/navmap.js + css/live.css            │
│  真实瓦片地图 · 实景规划/围栏 · 遥测 HUD · 操控面板 · 连接弹窗 · 日志 │
├───────────────────────────────┼────────────────────────────────────┤
│  MAVLink 编解码 js/mavlink.js  │  飞控客户端 js/fcu.js              │
│  v1/v2 帧/CRC/流式解析/24 种   │  Loopback / Web Serial / WebSocket │
│  报文/模式映射                 │  命令重试 ACK · 任务握手 · 参数 · 看门狗│
├───────────────────────────────┼────────────────────────────────────┤
│  虚拟飞控 js/vfcu.js           │  导航内核 js/geo.js                │
│  ArduCopter 行为/运动学/电池    │  WGS84/ENU/UTM/围栏/坐标解析        │
└───────────────────────────────┴────────────────────────────────────┘
        ↓ 浏览器 WebSocket 二进制帧          ↓ USB Web Serial
   server/mavlink_bridge.py（纯标准库中继）   Pixhawk / 数传电台
        ↓ UDP / TCP
   ArduPilot SITL · 数传遥测 · 串口转 TCP
```

- `js/planner.js`、`js/sim.js`、`js/geo.js`、`js/mavlink.js`、`js/vfcu.js`、`js/fcu.js` 均为 **无 DOM 依赖** 的 IIFE 模块，浏览器与 Node 通用——既能在页面里运行，也能被 `tests/*.test.js` 直接 `require` 做单元测试，便于平移到树莓派机载端或用 Python 重写时逐函数对照。
- 任务仿真视图只依赖 `Simulation.snapshot()` 的字段集合；实机视图则由 `FcuClient` 把真实 MAVLink 遥测归一化为同名字段（`lat/lon/relAlt/gs/hdg/battery/sats/...`），两套视图共享规划引擎与遥测呈现逻辑，互不耦合。

### 目录结构

```
skywing-gcs/
├─ index.html              界面骨架（#app 任务仿真 + #liveApp 实机操控）+ 设计说明 / 连接弹窗
├─ css/style.css           深色任务控制台主题与响应式布局
├─ css/live.css            实机操控视图与连接弹窗样式
├─ js/planner.js           航线规划引擎（A*/Dijkstra/平滑/能耗，可 Node 运行）
├─ js/sim.js               任务仿真内核（状态机/在线重规划/遥测）
├─ js/app.js               仿真视图界面逻辑、Canvas 渲染、导出、快捷键
├─ js/geo.js               WGS84 大地测量：大圆/方位/ENU/UTM/坐标解析/围栏
├─ js/navmap.js            瓦片地图引擎（Web Mercator、Esri 瓦片、离线降级）
├─ js/mavlink.js           MAVLink v1/v2 编解码（24 种报文 + 流式解析 + 枚举）
├─ js/vfcu.js              内置虚拟飞控（模拟 ArduCopter 的 Pixhawk）
├─ js/fcu.js               飞控客户端与三种传输（Loopback / Web Serial / WebSocket）
├─ js/live.js              实机操控视图（地图交互、规划、操控、HUD、连接弹窗）
├─ server/mavlink_bridge.py  MAVLink ↔ WebSocket 中继桥（UDP 外发 / UDP 监听 / TCP）
├─ tests/engine.test.js    Node 单元测试（规划/仿真/安全策略，7 组）
├─ tests/mavlink.test.js   MAVLink 编解码（对照 pymavlink 黄金向量，7 组）
├─ tests/geo.test.js       大地测量 / 围栏 / 实景世界规划（6 组）
├─ tests/live.test.js      虚拟飞控 + 客户端全场景（连接/起飞/引导/任务/低电量/断链，13 组）
├─ tests/bridge.test.js    中继桥三模式 + 端到端虚拟飞控经桥操控（3 组）
├─ tests/tools/make_mavlink_vectors.py  用 pymavlink 生成黄金向量
├─ tests/cdp-check.js      仿真视图端到端（全流程/RTH/动态绕行/绘图/模态框）
├─ tests/cdp-extra.js      导出文件校验、暂停冻结、多分辨率溢出检查
├─ tests/cdp-live.js       实机视图端到端（连接/解锁/起飞/引导/参数/返航/上传/AUTO 全程）
├─ tests/shots/            校验截图（运行后生成）
└─ README.md
```

---

## 七、MAVLink v2 报文（仿真语义对齐 + 实机真帧编解码）

| 报文 | 本原型中的用途 |
| --- | --- |
| `HEARTBEAT` | 模式与解锁状态（STANDBY / AUTO.MISSION / RTL / LAND / DISARMED） |
| `MISSION_COUNT` / `MISSION_REQUEST(INT)` / `MISSION_ITEM(INT)` / `MISSION_ACK` | 任务上传握手（日志中按序号输出） |
| `MISSION_ITEM_REACHED` | 航点到达 |
| `COMMAND_LONG (MAV_CMD_DO_SET_SERVO=183)` | 定点投放绞盘释放（param1=9, param2=1900） |
| `GLOBAL_POSITION_INT` / `ATTITUDE` | 位置、高度、航向 |
| `SYS_STATUS` | 电压、电流、剩余电量、卫星数 |
| `STATUSTEXT` | 动态威胁重规划、低电量保护、RTL 指令、迫降等中文/英文提示 |

> **实机模式**收发的是真正的 MAVLink v1/v2 字节帧（含 CRC-16/MCRF4XX、v2 载荷截尾、签名标志兼容），共支持 24 种报文：`HEARTBEAT`、`SYS_STATUS`、`SET_MODE`、`PARAM_REQUEST_LIST / PARAM_VALUE / PARAM_SET`、`GPS_RAW_INT`、`ATTITUDE`、`GLOBAL_POSITION_INT`、`VFR_HUD`、`MISSION_REQUEST_LIST / COUNT / REQUEST / REQUEST_INT / ITEM / ITEM_INT / ACK / CLEAR_ALL / CURRENT / ITEM_REACHED`、`REQUEST_DATA_STREAM`、`COMMAND_LONG`、`COMMAND_ACK`、`STATUSTEXT`。编解码结果与 `pymavlink 2.4.50` 生成的黄金向量逐字节一致（`tests/mavlink.test.js`），`COMMAND_LONG` 覆盖 `ARM_DISARM(400)`、`NAV_TAKEOFF(22)`、`NAV_LAND(21)`、`NAV_RETURN_TO_LAUNCH(20)`、`DO_REPOSITION(192)`、`DO_SET_SERVO(183)`、`DO_SET_HOME(179)`、`SET_MODE(176)`。

---

## 八、导出格式

**`*.json`（`skywing-mission/1.0`）**：含 `home/drop`、参数、`waypoints`（含 `action` 字段）、`legs.out / legs.ret`、`stats`（去程/返程/总航程、预计秒数、预计耗电百分比、扩展节点数、规划耗时）、`obstacles`。

**`*.waypoints`（QGC WPL 110）**：首行为家点，其后依次为
`MAV_CMD_NAV_TAKEOFF(22)` → 去程 `MAV_CMD_NAV_WAYPOINT(16)` → 投放点 `MAV_CMD_DO_SET_SERVO(183)` → 返程 `NAV_WAYPOINT` → `MAV_CMD_NAV_LAND(21)`。

---

## 九、测试与验证

```bash
# 1) 单元 / 集成测试（纯 Node，零依赖；bridge 测试另需本机 python）
node skywing-gcs/tests/engine.test.js     # 规划 / 仿真 / 安全策略（7 组）
node skywing-gcs/tests/mavlink.test.js    # MAVLink 编解码对照 pymavlink 黄金向量（7 组）
node skywing-gcs/tests/geo.test.js        # WGS84/ENU/UTM/围栏/实景世界规划（6 组）
node skywing-gcs/tests/live.test.js       # 虚拟飞控 + 客户端全场景（13 组）
node skywing-gcs/tests/bridge.test.js     # 中继桥 UDP 监听 / UDP 外发 / TCP + 端到端操控（3 组）

# 2) 界面端到端（需要本机安装 Edge 或 Chrome；脚本会自启 headless 实例）
node skywing-gcs/tests/cdp-check.js       # 任务仿真视图
node skywing-gcs/tests/cdp-extra.js       # 导出 / 暂停 / 多分辨率
node skywing-gcs/tests/cdp-live.js        # 实机操控视图（约 3 分钟；LIVE_TEST=smoke 只跑到起飞与引导）

# 3) 重新生成 MAVLink 黄金向量（可选，需要 pymavlink）
python skywing-gcs/tests/tools/make_mavlink_vectors.py
```

已通过的验证项：
- 规划：路径找到、绕行距离 > 直线距离、安全裕度零违规、A* 与 Dijkstra 代价一致、平滑不增长、被完全阻断时 `ok=false`；实景世界（自定义 `world`）下多边形禁飞区绕行全程满足裕度。
- 仿真：阶段序列完整、全部航点 `done`、降落回起点、包裹 `delivered`、预估耗时/耗电与实测误差 < 8% / 4%。
- 安全策略：手动 RTH（6 个去程航点被跳过、物资仍在机）、动态威胁触发在线重规划（`replans ≥ 1` 且存在 `detour` 航点）、低电量自动 RTL（`manualRth === false`）。
- 仿真界面：完整任务 / RTH / 动态绕行 / 绘制矩形障碍 / 滑块联动 / 裕度图层 / 删除障碍 / 模态框四个页签，均无 JS 异常与 console error。
- MAVLink：25 条报文 v2/v1 字节级一致；坏 CRC 丢弃、未知 msgid 跳过、截断帧同步、逐字节流式解析、负值/字符串字段往返。
- 导航：大圆距离/方位/目标点、ENU 往返 ≤ 2 m、UTM 正反算（北京 50S / 赤道 / 南半球）、DD/DMS/多种坐标写法解析、圆形与多边形围栏距离判定。
- 虚拟飞控 + 客户端：连接与首帧遥测、拒绝未解锁/非 GUIDED 指令、解锁→GUIDED→起飞、`DO_REPOSITION` 引导、`PARAM_SET` 回读、RTL 自动降落、任务上传握手、AUTO 自动解锁执行全程（7 项任务、投放、电量消耗）、ACK 丢失重发、低电量 20% RTL / 8% LAND、心跳超时与恢复、断开清理。
- 中继桥：UDP 监听双向转发（含 16 位长度帧）、虚拟飞控经 WebSocket 中继完成连接/解锁/起飞/改参/返航、TCP 上游回显。
- 实机界面（`tests/cdp-live.js`）：卫星与街道瓦片加载、坐标搜索定位、虚拟飞控连接、未解锁起飞被拒、解锁 + 起飞 25 m、引导飞行并爬升到巡航高度、参数写入回读、舵机投放/复位、RTL 返航降落、滑块联动重规划、上传任务、AUTO 全程执行（全部任务项到达 + 投放 + 电量消耗 + 航迹记录）、断开后按钮禁用、返回仿真视图并可再次进入，全程无 JS 异常与 console error。
- 导出：JSON 与 `.waypoints` 内容逐项核对通过；暂停冻结；响应式 1280×800 / 1100×760 / 820×1100 正常。

---

## 十、与立项书的对应关系

| 立项书内容 | 本原型落点 |
| --- | --- |
| 预期成果·软件成果（航线规划、避障、地面站界面开源软件） | `js/planner.js`（规划 + 避障）、`js/sim.js`（流程 + 在线避障）、`index.html/css/app.js`（任务仿真界面）、`js/live.js + navmap.js + geo.js + fcu.js + mavlink.js`（实机操控界面与 MAVLink 栈） |
| 技术路线·Pixhawk/ArduPilot + Python/C++ + 树莓派 + 开源仿真 | 浏览器内 MAVLink v2 直连 ArduPilot：USB Web Serial、WebSocket 中继（`server/mavlink_bridge.py` → SITL UDP / 数传 UDP / TCP）；`js/vfcu.js` 在浏览器内模拟 Pixhawk 以便无硬件联调；导出兼容 QGC WPL 110 |
| 研发周期 2026.10–2027.04 | 设计说明“路线图与成果”页签给出五阶段计划及本原型已实现项勾选 |
| 团队分工（总负责 / 路径规划与避障 / 仿真测试 / 通讯程序） | 模块边界与分工一致：`planner.js` → 路径规划与避障；`sim.js` + `vfcu.js` + `tests/` → 仿真测试；`mavlink.js` + `fcu.js` + `bridge.py` → 通讯；界面与文档 → 总负责 |

### 实机接入现状与后续建议
1. **已实现**：浏览器端 MAVLink v2 栈、三种链路、虚拟飞控、实景规划与电子围栏、解锁/起飞/引导/返航/降落/投放/参数读写、航线上传与 AUTO 执行、遥测 HUD 与通信日志，并已在虚拟飞控与中继桥上完成端到端验证。
2. **上真机前**：先在 SITL 验证，再到实机**卸桨**测试电机与舵机方向；确认飞控 `SERIALx_PROTOCOL=2`、波特率、`SYSID_MYGCS=255`、`FENCE_*`（实机地理围栏需在 Mission Planner / 参数中另行配置，本地面站围栏只约束规划）；`DO_REPOSITION` 与任务项高度均为相对起飞点高度（ArduCopter 默认 `TERRAIN_FOLLOW` 关闭时按相对高度解释）。
3. **可扩展方向**：地图上叠加飞行器实时姿态/云台指示；接入数传 RSSI 与链路质量；用 WebRTC 或 HTTP-FLV 接入机载图传；把 `Planner.plan()` 以 Node 微服务形式部署到树莓派做机载端在线重规划；围栏参数同步写入 `FENCE_*`；航点文件导入（QGC WPL 110 → 地图预览 → 上传）。


---

## 说明

- 地图瓦片来自 Esri（`World_Imagery`、`Canvas/World_Dark_Gray_Base`），版权归 Esri 及其数据提供方（HERE、Garmin、OpenStreetMap 贡献者等）所有，使用时请遵守 Esri 服务条款；本项目代码不包含任何瓦片数据。

---

## 许可

本项目以 **MIT License** 开源，详见 [LICENSE](LICENSE)。你可以自由使用、修改、分发本项目代码（包括商业用途），只需保留版权声明与许可声明。
