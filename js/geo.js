/* ============================================================
 * 雁航 SkyWing GCS — 导航大地测量模块 (geo.js)
 * WGS84 椭球 · 经纬度 ↔ 局部 ENU(米) · 大圆距离/方位 · UTM · 坐标格式化/解析
 * 纯函数, 浏览器与 Node 通用 (挂载 global.Geo)
 * ============================================================ */
(function (global) {
  'use strict';

  const A = 6378137;                       // WGS84 长半轴 (m)
  const F = 1 / 298.257223563;             // 扁率
  const E2 = F * (2 - F);                  // 第一偏心率平方
  const KT = 0.9996;                       // UTM 中央经线比例因子
  const RAD = Math.PI / 180;
  const DEG = 180 / Math.PI;
  const EARTH_MEAN_R = 6371008.8;          // 平均地球半径 (m)

  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const normDeg = (d) => { d = d % 360; return d < 0 ? d + 360 : d; };
  const normLon = (lon) => { lon = ((lon + 180) % 360 + 360) % 360 - 180; return lon; };
  const validLL = (p) => !!p && isFinite(p.lat) && isFinite(p.lon) && Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180;

  // 每纬度的子午线弧长 (m/deg) 与每经度的平行圈弧长 (m/deg)
  function meridianRadius(lat) {
    const s = Math.sin(lat * RAD);
    return (A * (1 - E2)) / Math.pow(1 - E2 * s * s, 1.5);
  }
  function primeVerticalRadius(lat) {
    const s = Math.sin(lat * RAD);
    return A / Math.sqrt(1 - E2 * s * s);
  }
  function metersPerDegLat(lat) { return meridianRadius(lat) * RAD; }
  function metersPerDegLon(lat) { return primeVerticalRadius(lat) * Math.cos(lat * RAD) * RAD; }

  /* ---------------- 大圆几何 ---------------- */

  function haversine(a, b) {
    const φ1 = a.lat * RAD, φ2 = b.lat * RAD;
    const dφ = (b.lat - a.lat) * RAD, dλ = (b.lon - a.lon) * RAD;
    const s = Math.sin(dφ / 2), t = Math.sin(dλ / 2);
    const h = s * s + Math.cos(φ1) * Math.cos(φ2) * t * t;
    return 2 * EARTH_MEAN_R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  // 初始方位角 (正北为 0, 顺时针 0..360)
  function bearing(a, b) {
    const φ1 = a.lat * RAD, φ2 = b.lat * RAD, dλ = (b.lon - a.lon) * RAD;
    const y = Math.sin(dλ) * Math.cos(φ2);
    const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(dλ);
    return normDeg(Math.atan2(y, x) * DEG);
  }

  // 由起点沿方位角 brg 前进 dist 米后的球面目标点
  function destination(p, brg, dist) {
    const δ = dist / EARTH_MEAN_R, θ = brg * RAD;
    const φ1 = p.lat * RAD, λ1 = p.lon * RAD;
    const sinφ2 = Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ);
    const φ2 = Math.asin(Math.min(1, Math.max(-1, sinφ2)));
    const λ2 = λ1 + Math.atan2(Math.sin(θ) * Math.sin(δ) * Math.cos(φ1), Math.cos(δ) - Math.sin(φ1) * sinφ2);
    return { lat: φ2 * DEG, lon: normLon(λ2 * DEG) };
  }

  /* ---------------- 局部 ENU 平面 (米) ---------------- */

  // 经纬度 → 相对 origin 的东/北偏移 (m)。使用 origin 处的椭球曲率半径, 数公里内误差 < 1e-4
  function toENU(origin, p) {
    const latM = (origin.lat + p.lat) * 0.5;
    const x = (p.lon - origin.lon) * metersPerDegLon(latM);
    // 经度方向先按平均纬度, 再做二次修正 (高阶项极小, 对 10 km 内可忽略)
    const y = (p.lat - origin.lat) * metersPerDegLat(latM);
    return { x: x, y: y };
  }

  function fromENU(origin, x, y) {
    // toENU 以区间平均纬度处的曲率半径换算: 用同样的平均纬度做固定点迭代即可精确反演
    let dLat = y / metersPerDegLat(origin.lat);
    for (let i = 0; i < 3; i++) dLat = y / metersPerDegLat(origin.lat + dLat * 0.5);
    const lat = origin.lat + dLat;
    const lon = origin.lon + x / metersPerDegLon(origin.lat + dLat * 0.5);
    return { lat: lat, lon: normLon(lon) };
  }

  // 在 p 的局部切平面上取偏移 (东 e, 北 n) 米的新点
  function offset(p, eastM, northM) {
    return fromENU(p, eastM, northM);
  }

  /* ---------------- UTM ---------------- */

  const UTM_ZONE_LETTERS = 'CDEFGHJKLMNPQRSTUVWX';

  function utm(lat, lon) {
    lat = clamp(lat, -80, 84);
    const zone = Math.floor((lon + 180) / 6) + 1;
    const lon0 = ((zone - 1) * 6 - 180 + 3) * RAD;
    const φ = lat * RAD, λ = lon * RAD;
    const s = Math.sin(φ), c = Math.cos(φ), t = Math.tan(φ);
    const e2 = E2, ep2 = e2 / (1 - e2);
    const N = A / Math.sqrt(1 - e2 * s * s);
    const T = t * t, C = ep2 * c * c, Aa = c * (λ - lon0);
    const e4 = e2 * e2, e6 = e4 * e2;
    const M = A * ((1 - e2 / 4 - 3 * e4 / 64 - 5 * e6 / 256) * φ
      - (3 * e2 / 8 + 3 * e4 / 32 + 45 * e6 / 1024) * Math.sin(2 * φ)
      + (15 * e4 / 256 + 45 * e6 / 1024) * Math.sin(4 * φ)
      - (35 * e6 / 3072) * Math.sin(6 * φ));
    const easting = KT * N * (Aa + (1 - T + C) * Math.pow(Aa, 3) / 6
      + (5 - 18 * T + T * T + 72 * C - 58 * ep2) * Math.pow(Aa, 5) / 120) + 500000;
    let northing = KT * (M + N * t * (Aa * Aa / 2 + (5 - T + 9 * C + 4 * C * C) * Math.pow(Aa, 4) / 24
      + (61 - 58 * T + T * T + 600 * C - 330 * ep2) * Math.pow(Aa, 6) / 720));
    let band;
    if (lat < 0) { northing += 10000000; band = UTM_ZONE_LETTERS[clamp(Math.floor((lat + 80) / 8), 0, 9)]; }
    else band = UTM_ZONE_LETTERS[clamp(Math.floor((lat + 80) / 8), 10, 19)];
    return { zone: zone, band: band, hemisphere: lat >= 0 ? 'N' : 'S', easting: easting, northing: northing };
  }

  function utmToLatLon(zone, hemisphere, easting, northing) {
    const e2 = E2, ep2 = e2 / (1 - e2), e4 = e2 * e2, e6 = e4 * e2;
    const x = easting - 500000;
    const y = hemisphere === 'S' ? northing - 10000000 : northing;
    const M = y / KT;
    const mu = M / (A * (1 - e2 / 4 - 3 * e4 / 64 - 5 * e6 / 256));
    const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
    const φ1 = mu + (3 * e1 / 2 - 27 * Math.pow(e1, 3) / 32) * Math.sin(2 * mu)
      + (21 * e1 * e1 / 16 - 55 * Math.pow(e1, 4) / 32) * Math.sin(4 * mu)
      + (151 * Math.pow(e1, 3) / 96) * Math.sin(6 * mu)
      + (1097 * Math.pow(e1, 4) / 512) * Math.sin(8 * mu);
    const s = Math.sin(φ1), c = Math.cos(φ1), t = Math.tan(φ1);
    const N1 = A / Math.sqrt(1 - e2 * s * s);
    const T1 = t * t, C1 = ep2 * c * c, R1 = A * (1 - e2) / Math.pow(1 - e2 * s * s, 1.5);
    const D = x / (N1 * KT);
    const lat = φ1 - (N1 * t / R1) * (D * D / 2 - (5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * ep2) * Math.pow(D, 4) / 24
      + (61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * ep2 - 3 * C1 * C1) * Math.pow(D, 6) / 720);
    const lon0 = ((zone - 1) * 6 - 180 + 3) * RAD;
    const lon = lon0 + (D - (1 + 2 * T1 + C1) * Math.pow(D, 3) / 6
      + (5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * ep2 + 24 * T1 * T1) * Math.pow(D, 5) / 120) / c;
    return { lat: lat * DEG, lon: normLon(lon * DEG) };
  }

  function formatUTM(lat, lon) {
    const u = utm(lat, lon);
    return u.zone + u.band + ' ' + Math.round(u.easting) + 'E ' + Math.round(u.northing) + 'N';
  }

  /* ---------------- 格式化与解析 ---------------- */

  function formatDD(p, digits) {
    const n = digits == null ? 6 : digits;
    return Math.abs(p.lat).toFixed(n) + '°' + (p.lat >= 0 ? 'N' : 'S') + ' ' +
      Math.abs(p.lon).toFixed(n) + '°' + (p.lon >= 0 ? 'E' : 'W');
  }

  function dmsPart(v) {
    const a = Math.abs(v);
    let d = Math.floor(a);
    let mF = (a - d) * 60;
    let m = Math.floor(mF);
    let s = (mF - m) * 60;
    if (Math.round(s * 10) / 10 >= 60) { s = 0; m++; }
    if (m >= 60) { m = 0; d++; }
    return d + '°' + String(m).padStart(2, '0') + '\'' + s.toFixed(1).padStart(4, '0') + '"';
  }

  function formatDMS(p) {
    return dmsPart(p.lat) + (p.lat >= 0 ? 'N' : 'S') + ' ' + dmsPart(p.lon) + (p.lon >= 0 ? 'E' : 'W');
  }

  // 解析多种常见输入: "39.9608, 116.3597" / "39.9608N 116.3597E" / "N39.96 E116.36" / "39°57'38.9\"N 116°21'34.9\"E"
  function parseCoord(text) {
    if (!text) return null;
    const s = String(text).trim();
    if (!s) return null;

    // 1) DMS 形式
    const dmsRe = /(\d{1,3})\s*[°º]\s*(?:(\d{1,2}(?:\.\d+)?)\s*['′’])?\s*(?:(\d{1,2}(?:\.\d+)?)\s*["″”])?\s*([NSEWnsew])/g;
    const dms = [];
    let m;
    while ((m = dmsRe.exec(s))) {
      const val = (+m[1]) + (+(m[2] || 0)) / 60 + (+(m[3] || 0)) / 3600;
      dms.push({ val: val, hemi: m[4].toUpperCase() });
    }
    if (dms.length >= 2) {
      let lat = null, lon = null;
      for (const d of dms) {
        if ((d.hemi === 'N' || d.hemi === 'S') && lat === null) lat = d.hemi === 'S' ? -d.val : d.val;
        else if ((d.hemi === 'E' || d.hemi === 'W') && lon === null) lon = d.hemi === 'W' ? -d.val : d.val;
      }
      if (lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) return { lat: lat, lon: lon };
      return null;
    }

    // 2) 十进制度 (可带半球字母; 后置半球字母不得紧跟数字, 避免把 "E116.3" 的 E 当成前一数字的后缀)
    const re = /([NSEWnsew])?\s*([+-]?\d{1,3}(?:\.\d+)?)\s*([NSEWnsew](?![\d.]))?/g;
    const items = [];
    while ((m = re.exec(s))) {
      if (!m[2]) continue;
      items.push({ val: parseFloat(m[2]), hemi: (m[1] || m[3] || '').toUpperCase() });
    }
    if (items.length < 2) return null;
    let lat = null, lon = null;
    for (const it of items) {
      const v = it.hemi === 'S' || it.hemi === 'W' ? -Math.abs(it.val) : it.val;
      if (it.hemi === 'N' || it.hemi === 'S') { if (lat === null) lat = v; }
      else if (it.hemi === 'E' || it.hemi === 'W') { if (lon === null) lon = v; }
    }
    if (lat === null || lon === null) {
      const a = items[0], b = items[1];
      if (a.hemi || b.hemi) return null;
      lat = a.val; lon = b.val;
    }
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    return { lat: lat, lon: lon };
  }

  /* ---------------- 地理围栏 / 多边形 ---------------- */

  // 点是否在多边形内 (even-odd, 平面近似: 经纬度直接做射线法, 对公里级围栏足够)
  function pointInPolyLL(p, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i].lon, yi = poly[i].lat, xj = poly[j].lon, yj = poly[j].lat;
      const hit = ((yi > p.lat) !== (yj > p.lat)) &&
        (p.lon < (xj - xi) * (p.lat - yi) / (yj - yi) + xi);
      if (hit) inside = !inside;
    }
    return inside;
  }

  // 点到线段的最短距离 (米), 用 p 处切平面投影
  function distToSegmentM(p, a, b) {
    const o = p;
    const A2 = toENU(o, a), B2 = toENU(o, b);
    const dx = B2.x - A2.x, dy = B2.y - A2.y;
    const L2 = dx * dx + dy * dy;
    let t = L2 > 0 ? -(A2.x * dx + A2.y * dy) / L2 : 0;
    t = clamp(t, 0, 1);
    const qx = A2.x + t * dx, qy = A2.y + t * dy;
    return Math.hypot(qx, qy);
  }

  // 点到多边形边界的距离 (点在内部时返回 0 或到边界距离; 这里统一返回正值距离)
  function distToPolygonM(p, poly) {
    let d = Infinity;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const dd = distToSegmentM(p, poly[j], poly[i]);
      if (dd < d) d = dd;
    }
    return d;
  }

  // 点是否在圆形围栏内 (含 margin 外扩)
  function inCircleLL(p, c, radiusM, marginM) {
    return haversine(p, c) <= radiusM + (marginM || 0);
  }

  // 点是否被禁飞区(多边形或圆)覆盖, margin 为外扩裕度
  function insideFence(p, fence, margin) {
    const m = margin || 0;
    if (fence.type === 'circle') return inCircleLL(p, { lat: fence.lat, lon: fence.lon }, fence.r, m);
    if (fence.type === 'poly') {
      const pts = fence.pts || [];
      if (pts.length < 3) return false;
      if (pointInPolyLL(p, pts)) return true;
      return m > 0 && distToPolygonM(p, pts) < m;
    }
    return false;
  }

  function polyLengthLL(poly) {
    let d = 0;
    for (let i = 1; i < poly.length; i++) d += haversine(poly[i - 1], poly[i]);
    return d;
  }

  // 多边形面积 (m²): 以首点为原点投影后 shoelace
  function polyAreaM2(poly) {
    if (!poly || poly.length < 3) return 0;
    const o = poly[0];
    let s = 0;
    for (let i = 0; i < poly.length; i++) {
      const a = toENU(o, poly[i]), b = toENU(o, poly[(i + 1) % poly.length]);
      s += a.x * b.y - b.x * a.y;
    }
    return Math.abs(s) / 2;
  }

  function polyBoundsLL(poly) {
    let minLat = 90, maxLat = -90, minLon = 180, maxLon = -180;
    for (const p of poly) {
      if (p.lat < minLat) minLat = p.lat;
      if (p.lat > maxLat) maxLat = p.lat;
      if (p.lon < minLon) minLon = p.lon;
      if (p.lon > maxLon) maxLon = p.lon;
    }
    return { minLat: minLat, maxLat: maxLat, minLon: minLon, maxLon: maxLon };
  }

  function polyCentroidLL(poly) {
    let lat = 0, lon = 0;
    for (const p of poly) { lat += p.lat; lon += p.lon; }
    return { lat: lat / poly.length, lon: lon / poly.length };
  }

  const Geo = {
    A, F, E2, RAD, DEG, EARTH_MEAN_R,
    clamp, normDeg, normLon, validLL,
    meridianRadius, primeVerticalRadius, metersPerDegLat, metersPerDegLon,
    haversine, bearing, destination, toENU, fromENU, offset,
    utm, utmToLatLon, formatUTM,
    formatDD, formatDMS, parseCoord,
    pointInPolyLL, distToSegmentM, distToPolygonM, inCircleLL, insideFence,
    polyLengthLL, polyAreaM2, polyBoundsLL, polyCentroidLL
  };

  global.Geo = Geo;
  if (typeof module !== 'undefined' && module.exports) module.exports = Geo;
})(typeof window !== 'undefined' ? window : globalThis);
