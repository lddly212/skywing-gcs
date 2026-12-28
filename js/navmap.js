/* ============================================================
 * 雁航 SkyWing GCS — 瓦片地图引擎 (navmap.js)
 * Web Mercator 投影 · 在线瓦片(Esri 卫星/街道/地形) · 平移缩放 · 离线降级
 * 仅负责底图渲染与坐标换算, 业务图层由调用方通过 overlay 回调绘制
 * ============================================================ */
(function (global) {
  'use strict';

  const TILE = 256;
  const RAD = Math.PI / 180;
  const DEG = 180 / Math.PI;

  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

  // 底图图层: u 为瓦片地址模板(注意 ArcGIS 是 {z}/{y}/{x})
  // 说明: Esri World_Street_Map / World_Topo_Map 在中国大陆高缩放级别(≥z14)仅返回
  //       "Map data not yet available" 占位瓦片, 故街道图层采用 Canvas/World_Dark_Gray_Base,
  //       其在中国大陆 z16 有完整路网与建筑轮廓, 且与深色界面协调、与 WGS84 对齐。
  const LAYERS = {
    sat: {
      name: '卫星影像',
      url: (z, x, y) => 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/' + z + '/' + y + '/' + x,
      minZoom: 3, maxZoom: 19, dim: 0.08,
      attribution: '影像 © Esri, Maxar, Earthstar Geographics'
    },
    street: {
      name: '街道地图',
      url: (z, x, y) => 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/' + z + '/' + y + '/' + x,
      // 该图层在中国大陆仅原生提供到 z16, 更高缩放由 NavMap 放大 z16 瓦片显示
      minZoom: 3, maxZoom: 16, dim: 0.1,
      attribution: '© Esri, HERE, Garmin, © OpenStreetMap contributors'
    }
  };

  /* ---------------- Web Mercator ---------------- */

  // 归一化世界坐标 [0,1] (不依赖缩放级别)
  function lonToX(lon) { return (lon + 180) / 360; }
  function latToY(lat) {
    lat = clamp(lat, -85.05112878, 85.05112878);
    const s = Math.sin(lat * RAD);
    return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
  }
  function xToLon(x) { return x * 360 - 180; }
  function yToLat(y) {
    const n = Math.PI * (1 - 2 * y);
    return Math.atan(Math.sinh(n)) * DEG;
  }

  class NavMap {
    constructor(canvas, opts) {
      opts = opts || {};
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.w = 800; this.h = 600; this.dpr = 1;
      this.center = opts.center ? { lat: opts.center.lat, lon: opts.center.lon } : { lat: 39.9608, lon: 116.3597 };
      this.zoom = opts.zoom || 16;
      this.layerId = LAYERS[opts.layer] ? opts.layer : 'sat';
      this.tiles = new Map();          // key -> { img, state }
      this.onChange = opts.onChange || null;
      this.stats = { ok: 0, error: 0, loading: 0 };
      this._failed = 0;
      this._lastTileAt = 0;
    }

    setLayer(id) {
      if (!LAYERS[id] || id === this.layerId) return;
      this.layerId = id;
      if (this.onChange) this.onChange();
    }
    getLayer() { return Object.assign({ id: this.layerId }, LAYERS[this.layerId]); }

    resize(w, h, dpr) {
      this.w = Math.max(1, w); this.h = Math.max(1, h);
      this.dpr = dpr || 1;
      this.canvas.width = Math.round(this.w * this.dpr);
      this.canvas.height = Math.round(this.h * this.dpr);
    }

    setView(lat, lon, zoom) {
      if (lat != null) this.center.lat = clamp(lat, -85, 85);
      if (lon != null) this.center.lon = clamp(lon, -180, 180);
      if (zoom != null) this.zoom = clamp(zoom, 3, 19);
    }

    getMinZoom() { return LAYERS[this.layerId].minZoom; }
    // 视图缩放上限(19); 瓦片原生最大级别见 LAYERS[id].maxZoom, 超出时自动放大显示
    getMaxZoom() { return 19; }

    // 归一化坐标 → 屏幕像素
    latLonToScreen(lat, lon) {
      const ws = TILE * Math.pow(2, this.zoom);
      const cx = lonToX(this.center.lon) * ws, cy = latToY(this.center.lat) * ws;
      // 经度环绕到中心附近的最短偏移
      let dx = lonToX(lon) - lonToX(this.center.lon);
      if (dx > 0.5) dx -= 1; else if (dx < -0.5) dx += 1;
      return {
        x: this.w / 2 + dx * ws,
        y: this.h / 2 + (latToY(lat) - latToY(this.center.lat)) * ws
      };
    }

    screenToLatLon(sx, sy) {
      const ws = TILE * Math.pow(2, this.zoom);
      const nx = lonToX(this.center.lon) + (sx - this.w / 2) / ws;
      const ny = latToY(this.center.lat) + (sy - this.h / 2) / ws;
      return { lat: yToLat(ny), lon: xToLon(nx) };
    }

    // 每屏幕像素代表的米数 (按中心纬度)
    metersPerPixel(lat) {
      const la = lat == null ? this.center.lat : lat;
      return 156543.03392 * Math.cos(la * RAD) / Math.pow(2, this.zoom);
    }

    panByPixels(dx, dy) {
      const ws = TILE * Math.pow(2, this.zoom);
      const nx = lonToX(this.center.lon) - dx / ws;
      const ny = latToY(this.center.lat) - dy / ws;
      this.center.lon = xToLon(nx);
      this.center.lat = clamp(yToLat(clamp(ny, 0, 1)), -85, 85);
    }

    // 以屏幕点 (sx, sy) 为锚点缩放
    zoomAt(sx, sy, dz) {
      const before = this.screenToLatLon(sx, sy);
      const z = clamp(this.zoom + dz, this.getMinZoom(), this.getMaxZoom());
      if (z === this.zoom) return;
      this.zoom = z;
      const after = this.latLonToScreen(before.lat, before.lon);
      const dx = after.x - sx, dy = after.y - sy;
      if (dx || dy) this.panByPixels(dx, dy);
    }

    // 视野自适应: 让 points 全部落在内边距 pad 之内 (且不超过 maxZoom)
    fitBounds(points, padPx, maxZoom) {
      if (!points || !points.length) return;
      const pad = padPx == null ? 60 : padPx;
      const xs = points.map((p) => lonToX(p.lon)), ys = points.map((p) => latToY(p.lat));
      const x0 = Math.min.apply(null, xs), x1 = Math.max.apply(null, xs);
      const y0 = Math.min.apply(null, ys), y1 = Math.max.apply(null, ys);
      const cxN = (x0 + x1) / 2, cyN = (y0 + y1) / 2;
      const fw = Math.max(1e-9, x1 - x0), fh = Math.max(1e-9, y1 - y0);
      const availW = Math.max(40, this.w - pad * 2), availH = Math.max(40, this.h - pad * 2);
      // ws = TILE * 2^z; 要求 fw * ws <= availW 且 fh * ws <= availH
      const z1 = Math.log2(availW / (fw * TILE));
      const z2 = Math.log2(availH / (fh * TILE));
      let z = Math.min(z1, z2);
      if (points.length === 1) z = maxZoom == null ? 17 : maxZoom;
      z = clamp(z, this.getMinZoom(), Math.min(this.getMaxZoom(), maxZoom == null ? 18 : maxZoom));
      this.zoom = z;
      this.center.lon = xToLon(cxN);
      this.center.lat = clamp(yToLat(cyN), -85, 85);
    }

    /* ---------------- 瓦片缓存 ---------------- */
    _tile(layer, z, x, y) {
      const key = this.layerId + '/' + z + '/' + x + '/' + y;
      let t = this.tiles.get(key);
      if (t) return t;
      t = { img: new Image(), state: 'loading' };
      t.img.decoding = 'async';
      t.img.onload = () => {
        t.state = 'ok';
        // 控制缓存规模
        if (this.tiles.size > 900) {
          let n = 0;
          for (const [k, v] of this.tiles) {
            if (v.state !== 'loading') { this.tiles.delete(k); if (++n > 200) break; }
          }
        }
        if (this.onChange) this.onChange();
      };
      t.img.onerror = () => {
        t.state = 'error';
        if (this.onChange) this.onChange();
      };
      t.img.src = layer.url(z, x, y);
      this.tiles.set(key, t);
      return t;
    }

    countErrors() {
      let e = 0, ok = 0;
      const l = this.layerId;
      for (const [k, v] of this.tiles) {
        if (k.indexOf(l + '/') !== 0) continue;
        if (v.state === 'error') e++; else if (v.state === 'ok') ok++;
      }
      return { error: e, ok: ok };
    }

    /* ---------------- 渲染 ---------------- */

    render(now, overlay) {
      const ctx = this.ctx;
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.clearRect(0, 0, this.w, this.h);
      ctx.fillStyle = '#071120';
      ctx.fillRect(0, 0, this.w, this.h);

      this._drawTiles(ctx, now);

      // 轻量暗色蒙版, 让底图与深色控制台协调并突出航线
      const layer = LAYERS[this.layerId];
      if (layer.dim > 0) {
        ctx.fillStyle = 'rgba(4,10,20,' + layer.dim + ')';
        ctx.fillRect(0, 0, this.w, this.h);
      }

      if (overlay) overlay(ctx, this, now);

      // 版权标注 (底部居中, 避开左下角图例与右下角缩放控件)
      ctx.font = '10px ' + '"Segoe UI","Microsoft YaHei",sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      const attr = layer.attribution;
      const tw = ctx.measureText(attr).width;
      const ax = this.w / 2;
      ctx.fillStyle = 'rgba(4,10,20,0.55)';
      ctx.fillRect(ax - tw / 2 - 7, this.h - 17, tw + 14, 15);
      ctx.fillStyle = 'rgba(210,225,245,0.72)';
      ctx.fillText(attr, ax, this.h - 3);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
    }

    _drawTiles(ctx, now) {
      const layer = LAYERS[this.layerId];
      const z = clamp(Math.round(this.zoom), layer.minZoom, layer.maxZoom);
      const scale = Math.pow(2, this.zoom - z);
      const size = TILE * scale;
      const ws = TILE * Math.pow(2, z);
      const cx = lonToX(this.center.lon) * ws, cy = latToY(this.center.lat) * ws;
      const originX = this.w / 2 - cx * scale, originY = this.h / 2 - cy * scale;

      const n = Math.pow(2, z);
      const tx0 = Math.floor((0 - originX) / size), tx1 = Math.floor((this.w - originX) / size);
      const ty0 = Math.max(0, Math.floor((0 - originY) / size)), ty1 = Math.min(n - 1, Math.floor((this.h - originY) / size));

      const pulse = 0.5 + 0.5 * Math.sin(now / 420);
      for (let ty = ty0; ty <= ty1; ty++) {
        for (let tx = tx0; tx <= tx1; tx++) {
          const wx = ((tx % n) + n) % n;
          const t = this._tile(layer, z, wx, ty);
          const sx = Math.round(originX + tx * size), sy = Math.round(originY + ty * size);
          const s = Math.ceil(size) + 1;
          if (t.state === 'ok') {
            ctx.drawImage(t.img, sx, sy, s, s);
          } else if (t.state === 'error') {
            ctx.fillStyle = '#0a1628';
            ctx.fillRect(sx, sy, s, s);
            ctx.strokeStyle = 'rgba(122,162,220,0.08)';
            ctx.strokeRect(sx + 0.5, sy + 0.5, s - 1, s - 1);
            ctx.fillStyle = 'rgba(124,142,168,0.28)';
            ctx.font = '11px ' + '"Cascadia Mono",Consolas,monospace';
            ctx.fillText('离线', sx + 10, sy + 22);
          } else {
            ctx.fillStyle = 'rgba(16,30,52,' + (0.55 + 0.25 * pulse) + ')';
            ctx.fillRect(sx, sy, s, s);
          }
        }
      }
    }
  }

  global.NavMap = NavMap;
  global.NavLayers = LAYERS;
  if (typeof module !== 'undefined' && module.exports) module.exports = { NavMap: NavMap, LAYERS: LAYERS };
})(typeof window !== 'undefined' ? window : globalThis);
