/*!
 * Liquid Glass UI — SwiftUI-Style Declarative UI Library v2.1.0
 * - Natural subtle background-adaptive rim (zero neon blowout!)
 * - Portal-mounted Liquid Morph menus (zero nested backdrop-filter conflict -> ALWAYS real Liquid Glass & ALWAYS opens!)
 * - 1:1 液态融球 metaball arc morph + 1:1 stacked submenu (parent stationary, wider leftward, header divider, width settles before height)
 * - Exact-size MiniPlayer optical filters (414x50 full / 280x58 compact -> ZERO ghosting!)
 * - 0.5x VRAM maps + zero per-frame SVG attribute mutation + 240Hz dirty-checked spring engine + 0% Idle Sleep
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else {
    const api = factory();
    root.LiquidGlassUI = api;
    root.LG = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  // Universal icon renderer: supports inline <svg>, image URLs (png/jpg/webp/gif/svg/avif/ico), data:image/*, or plain text/emoji
  function renderIcon(icon) {
    if (!icon || typeof icon !== 'string') return '';
    const s = icon.trim();
    if (!s) return '';
    if (s.startsWith('<')) return s;
    if (/^(https?:\/\/|data:image\/|blob:|\/|\.\.?\/|.*\.(png|jpe?g|webp|gif|svg|avif|ico)(\?.*)?$)/i.test(s)) {
      return `<img class="lg-icon-img" src="${s.replace(/"/g, '&quot;')}" alt="" />`;
    }
    return `<span class="lg-icon-txt" style="font-size:16px;line-height:1;flex-shrink:0">${s}</span>`;
  }
  const lerp = (a, b, t) => a + (b - a) * t;
  const easeOut = (t) => 1 - (1 - t) ** 3;
  const easeInOut = (t) => t * t * (3 - 2 * t);

  const CHEV_SVG = '<svg class="lg-menu-chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>';

  const Surfaces = {
    convex_circle: (x) => Math.sqrt(Math.max(0, 1 - (1 - x) ** 2)),
    convex_squircle: (x) => Math.pow(Math.max(0, 1 - (1 - x) ** 4), 0.25),
    concave: (x) => 1 - Math.sqrt(Math.max(0, 1 - x * x)),
    lip: (x) => {
      const cv = Math.pow(Math.max(0, 1 - (1 - Math.min(x * 2, 1)) ** 4), 0.25);
      const cc = 1 - Math.sqrt(Math.max(0, 1 - (1 - x) ** 2)) + 0.1;
      const ss = x * x * x * (x * (x * 6 - 15) + 10);
      return cv * (1 - ss) + cc * ss;
    },
  };

  function studioSmin(a, b, k) {
    if (k <= 0) return Math.min(a, b);
    const h = clamp(0.5 + 0.5 * (b - a) / k, 0, 1);
    return lerp(b, a, h) - k * h * (1 - h);
  }

  const supportsSvgBackdrop = (() => {
    if (typeof document === 'undefined') return false;
    const el = document.createElement('div');
    el.style.backdropFilter = 'url(#_t)';
    const ua = navigator.userAgent || '';
    const isGecko = /firefox/i.test(ua);
    const isWebKitOnly = /safari/i.test(ua) && !/chrome|chromium|crios|edg|opr/i.test(ua);
    return el.style.backdropFilter.includes('url') && !isGecko && !isWebKitOnly;
  })();

  let initialized = false, defsEl = null, rafId = 0, lastTs = 0;
  let globalTint = 0.5, globalTheme = 'dark', currentRegBlur = 1.8, currentDockBlur = 0.36, fpsCb = null, fpsN = 0, fpsT = 0, fps = 60;
  let wasmMod = null;
  const mapCache = new Map();

  const ACCENT_PRESETS = {
    multicolor: 'multicolor',
    blue: '#007aff',
    purple: '#af52de',
    pink: '#ff2d55',
    red: '#ff3b30',
    orange: '#ff9500',
    yellow: '#ffcc00',
    green: '#34c759',
    graphite: '#8e8e93',
  };
  let globalAccent = 'multicolor';
  let sliderAccentHex = '#007aff';
  let switchAccentHex = '#34c759';
  let switchAccentRgb = [52, 199, 89];
  const accentListeners = new Set();

  function hexToRgb(hex) {
    const h = String(hex || '#007aff').replace('#', '').trim();
    const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
    const n = parseInt(full, 16);
    if (Number.isNaN(n)) return [0, 122, 255];
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function setAccentColor(color) {
    ensureInit();
    const key = String(color || 'multicolor').toLowerCase();
    globalAccent = key;
    if (key === 'multicolor') {
      sliderAccentHex = '#007aff';
      switchAccentHex = '#34c759';
      switchAccentRgb = [52, 199, 89];
    } else {
      const resolved = ACCENT_PRESETS[key] || (key.startsWith('#') ? key : '#007aff');
      sliderAccentHex = resolved;
      switchAccentHex = resolved;
      switchAccentRgb = hexToRgb(resolved);
    }
    const rs = document.documentElement.style;
    rs.setProperty('--lg-accent', sliderAccentHex);
    rs.setProperty('--lg-slider-accent', sliderAccentHex);
    rs.setProperty('--lg-switch-accent', switchAccentHex);
    accentListeners.forEach((fn) => fn(globalAccent, sliderAccentHex, switchAccentHex));
  }

  async function loadWasm(pkgJsUrl) {
    try {
      const mod = await import(pkgJsUrl);
      if (typeof mod.default === 'function') await mod.default();
      wasmMod = mod;
      return true;
    } catch (_) {
      wasmMod = null;
      return false;
    }
  }
  const filters = {};
  const builtinFilterCfgs = {};
  const filterCfgs = {};
  const dynFilterOrder = [];
  const MAX_DYN_FILTERS = 24;
  const MAX_MAP_CACHE = 48;
  const allSprings = new Set();
  const updaters = new Set();
  const glassElements = new Map();
  let viewObserver = null;
  let pageHidden = typeof document !== 'undefined' && document.hidden;

  function ensureObserver() {
    if (viewObserver || typeof IntersectionObserver === 'undefined') return;
    viewObserver = new IntersectionObserver((entries) => {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const rec = glassElements.get(entry.target);
        if (!rec || rec.fixed) continue;
        rec.inView = entry.isIntersecting;
        syncGlassStyle(entry.target, rec);
      }
    }, { rootMargin: '40px 0px' });
  }

  function ensureFilterReady(filterId) {
    if (!filterId || filters[filterId]) return;
    const cfg = builtinFilterCfgs[filterId] || filterCfgs[filterId];
    if (cfg) registerFilter(filterId, cfg);
  }

  function syncGlassStyle(el, rec) {
    if (!rec || rec.forcedOff || (!rec.fixed && !rec.inView)) {
      el.classList.remove('lg-fallback');
      el.style.backdropFilter = 'none';
      el.style.webkitBackdropFilter = 'none';
      return;
    }
    if (supportsSvgBackdrop) {
      ensureFilterReady(rec.filterId);
      el.classList.remove('lg-fallback');
      el.style.backdropFilter = `url(#${rec.filterId})`;
      el.style.webkitBackdropFilter = `url(#${rec.filterId})`;
    } else {
      el.style.backdropFilter = '';
      el.style.webkitBackdropFilter = '';
      el.classList.add('lg-fallback');
    }
  }

  function applyGlass(el, filterId, opts = {}) {
    ensureInit();
    ensureObserver();
    let rec = glassElements.get(el);
    if (!rec) {
      rec = { filterId, forcedOff: !!opts.initiallyHidden, inView: true, fixed: !!opts.fixed };
      glassElements.set(el, rec);
      if (!rec.fixed && viewObserver) viewObserver.observe(el);
    } else {
      rec.filterId = filterId;
      if (opts.fixed !== undefined) rec.fixed = !!opts.fixed;
      if (opts.initiallyHidden !== undefined) rec.forcedOff = !!opts.initiallyHidden;
    }
    syncGlassStyle(el, rec);
  }

  function setGlassActive(el, active) {
    const rec = glassElements.get(el);
    if (!rec) return;
    const nextOff = !active;
    if (rec.forcedOff === nextOff) return;
    rec.forcedOff = nextOff;
    syncGlassStyle(el, rec);
  }

  function unapplyGlass(el) {
    if (!el) return;
    if (viewObserver) viewObserver.unobserve(el);
    glassElements.delete(el);
    el.style.backdropFilter = 'none';
    el.style.webkitBackdropFilter = 'none';
  }

  function computeDisp1D(thick, bezel, fn, ior, samples = 128) {
    const eta = 1 / ior, out = new Float32Array(samples);
    for (let i = 0; i < samples; i++) {
      const x = i / samples, y = fn(x), dx = x < 1 ? 0.0005 : -0.0005;
      const deriv = (fn(Math.max(0, Math.min(1, x + dx))) - y) / dx;
      const mag = Math.hypot(deriv, 1), nx = -deriv / mag, ny = -1 / mag;
      const k = 1 - eta * eta * (1 - ny * ny);
      if (k < 0) continue;
      const ks = Math.sqrt(k);
      const rx = -(eta * ny + ks) * nx, ry = eta - (eta * ny + ks) * ny;
      out[i] = rx * ((y * bezel + thick) / ry);
    }
    return out;
  }

  // Razor-crisp, subtle background-adaptive rim (1.6px specT, natural saturation, ZERO neon halo!)
  function buildMaps(w, h, r, bezel, thick, ior, surfName, specOp, specAngle = Math.PI / 3, polarVertical = false) {
    const cacheKey = `${w}|${h}|${r}|${bezel}|${thick}|${ior}|${surfName}|${specOp}|${specAngle.toFixed(3)}|${polarVertical ? 'V' : 'A'}`;
    const cached = mapCache.get(cacheKey);
    if (cached) return cached;
    const maxDim = 256;
    const baseScale = (w > 120 || h > 120) ? 0.5 : 1;
    const scale = Math.min(baseScale, maxDim / Math.max(1, w, h));
    const mw = Math.max(24, Math.min(maxDim, Math.round(w * scale)));
    const mh = Math.max(20, Math.min(maxDim, Math.round(h * scale)));
    const mr = r * scale, mBezel = bezel * scale;
    const lut = computeDisp1D(thick, bezel, Surfaces[surfName] || Surfaces.convex_squircle, ior);
    let maxD = 0;
    for (let i = 0; i < lut.length; i++) if (Math.abs(lut[i]) > maxD) maxD = Math.abs(lut[i]);
    const invMax = maxD > 0 ? 1 / maxD : 0;

    const dispCv = document.createElement('canvas'); dispCv.width = mw; dispCv.height = mh;
    const dCtx = dispCv.getContext('2d'), dImg = dCtx.createImageData(mw, mh), d = dImg.data;
    const specCv = document.createElement('canvas'); specCv.width = mw; specCv.height = mh;
    const sCtx = specCv.getContext('2d'), sImg = sCtx.createImageData(mw, mh), s = sImg.data;

    const r2 = mr * mr, rp1_2 = (mr + 1) ** 2, rmb_2 = Math.max(0, mr - mBezel) ** 2;
    const specT = 1.65 * scale;
    const rms_2 = Math.max(0, mr - specT) ** 2;
    const wMid = mw - mr * 2, hMid = mh - mr * 2;
    const svx = Math.cos(specAngle), svy = Math.sin(specAngle);

    for (let y1 = 0; y1 < mh; y1++) {
      const y = y1 < mr ? y1 - mr : (y1 >= mh - mr ? y1 - mr - hMid : 0);
      for (let x1 = 0; x1 < mw; x1++) {
        const idx = (y1 * mw + x1) * 4;
        d[idx] = 128; d[idx + 1] = 128; d[idx + 2] = 0; d[idx + 3] = 255;
        const x = x1 < mr ? x1 - mr : (x1 >= mw - mr ? x1 - mr - wMid : 0);
        const dist2 = x * x + y * y;
        if (dist2 > rp1_2) continue;
        const dist = Math.sqrt(dist2);
        const op = dist2 < r2 ? 1 : Math.max(0, 1 - (dist - mr));
        const dSide = Math.max(0, mr - dist);
        const cos = dist > 0 ? x / dist : 0, sin = dist > 0 ? y / dist : 0;

        if (dist2 >= rmb_2) {
          const bIdx = Math.min(lut.length - 1, Math.floor(Math.min(1, dSide / Math.max(0.5, mBezel)) * lut.length));
          const mag = lut[bIdx] * invMax;
          d[idx] = Math.max(0, Math.min(255, 128 - cos * mag * 127 * op));
          d[idx + 1] = Math.max(0, Math.min(255, 128 - sin * mag * 127 * op));
        }
        if (polarVertical) {
          // Apple Music Lyric Tools polar top/bottom crescent highlight & refraction:
          // Crisp bright top & bottom arcs, strictly zero specular on left/right sides
          const absSin = Math.abs(sin);
          const rimW = Math.max(2.4, specT * 1.25);
          if (dSide <= mBezel * 0.44 && absSin > 0.56) {
            const vert = Math.pow((absSin - 0.56) / 0.44, 2.4);
            const rimCore = dSide <= rimW ? Math.pow(Math.max(0, 1 - (dSide / rimW) * 0.52), 1.15) : 0;
            const innerSheen = 0.22 * Math.pow(Math.max(0, 1 - dSide / (mBezel * 0.46)), 1.6);
            const a = clamp(Math.round(255 * Math.min(1, (rimCore + innerSheen) * Math.min(1.38, specOp)) * vert * op), 0, 255);
            s[idx] = 255; s[idx + 1] = 255; s[idx + 2] = 255; s[idx + 3] = a;
          }
        } else if (dist2 >= rms_2) {
          const er = Math.min(1, dSide / Math.max(0.5, specT));
          const fresnel = Math.sqrt(Math.max(0, 1 - (1 - er) ** 2));
          const dir = 0.45 + 0.55 * Math.abs(cos * svx - sin * svy);
          const coeff = dir * fresnel;
          const col = Math.min(255, 255 * coeff);
          s[idx] = col; s[idx + 1] = col; s[idx + 2] = col;
          s[idx + 3] = Math.min(255, col * coeff * op * specOp);
        }
      }
    }
    dCtx.putImageData(dImg, 0, 0);
    sCtx.putImageData(sImg, 0, 0);
    const res = { dispUrl: dispCv.toDataURL(), specUrl: specCv.toDataURL(), maxD };
    if (mapCache.size >= MAX_MAP_CACHE) {
      const oldestKey = mapCache.keys().next().value;
      if (oldestKey !== undefined) mapCache.delete(oldestKey);
    }
    mapCache.set(cacheKey, res);
    return res;
  }

  function registerFilter(id, cfg) {
    ensureInit();
    const {
      w, h, r, bezel, thick, ior = 1.52, surf = 'convex_squircle',
      blur = 0, sat = 3.2, specOp = 0.34, refr = 1.15, rimBoost = 1.12,
      rimAngle, specAngle, rimBrightness = 1.0, rimMode = 'adaptive',
      tier = 'regular'
    } = cfg;
    filterCfgs[id] = cfg;
    const angleRad = specAngle !== undefined ? specAngle : (rimAngle !== undefined ? (rimAngle * Math.PI) / 180 : Math.PI / 3);
    const isPolarVert = rimMode === 'vertical';
    const effRimMode = isPolarVert ? 'fixed' : rimMode;
    const effSpecOp = clamp(specOp * rimBrightness, 0, 1.6);
    const maps = buildMaps(w, h, r, bezel, thick, ior, surf, effSpecOp, angleRad, isPolarVert);
    const ns = 'http://www.w3.org/2000/svg';
    let f = document.getElementById(id);
    if (f) f.remove();
    f = document.createElementNS(ns, 'filter');
    f.setAttribute('id', id);
    f.setAttribute('x', '0%'); f.setAttribute('y', '0%');
    f.setAttribute('width', '100%'); f.setAttribute('height', '100%');
    f.setAttribute('color-interpolation-filters', 'sRGB');

    const initBlur = tier === 'regular' ? currentRegBlur : (tier === 'dock' ? currentDockBlur : blur);
    const useBlurNode = tier !== 'fixed' || blur > 0.05;
    const srcIn = useBlurNode ? 'b' : 'SourceGraphic';
    const blurNode = useBlurNode ? `<feGaussianBlur in="SourceGraphic" stdDeviation="${initBlur.toFixed(2)}" edgeMode="duplicate" result="b"/>` : '';
    let rimChain;
    if (effRimMode === 'fixed') {
      const alphaSlope = clamp(rimBrightness, 0, 2.5);
      rimChain = Math.abs(alphaSlope - 1) < 0.02
        ? `<feImage href="${maps.specUrl}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="sp"/>
      <feBlend in="sp" in2="disp" mode="screen"/>`
        : `<feImage href="${maps.specUrl}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="sp"/>
      <feComponentTransfer in="sp" result="rim_fixed"><feFuncA type="linear" slope="${alphaSlope.toFixed(2)}"/></feComponentTransfer>
      <feBlend in="rim_fixed" in2="disp" mode="screen"/>`;
    } else {
      const g = rimBoost * clamp(rimBrightness, 0.2, 2.0);
      const s = sat, is = 1 - s;
      const lr = 0.2126 * is, lg = 0.7152 * is, lb = 0.0722 * is;
      const m = [
        (lr + s) * g, lg * g, lb * g, 0, 0.02,
        lr * g, (lg + s) * g, lb * g, 0, 0.02,
        lr * g, lg * g, (lb + s) * g, 0, 0.02,
        0, 0, 0, 1, 0,
      ].map((n) => n.toFixed(3)).join(' ');
      rimChain = `<feColorMatrix in="disp" type="matrix" values="${m}" result="bright"/>
      <feImage href="${maps.specUrl}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="sp"/>
      <feComposite in="bright" in2="sp" operator="in" result="rim_live"/>
      <feBlend in="rim_live" in2="disp" mode="normal"/>`;
    }
    f.innerHTML = `
      ${blurNode}
      <feImage href="${maps.dispUrl}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="dm"/>
      <feDisplacementMap in="${srcIn}" in2="dm" scale="${(maps.maxD * refr).toFixed(1)}" xChannelSelector="R" yChannelSelector="G" result="disp"/>
      ${rimChain}`;
    defsEl.appendChild(f);
    if (id.startsWith('lgMenu_') || id.startsWith('lgSub_') || id.startsWith('lgBtn_')) {
      const idx = dynFilterOrder.indexOf(id);
      if (idx !== -1) dynFilterOrder.splice(idx, 1);
      dynFilterOrder.push(id);
      if (dynFilterOrder.length > MAX_DYN_FILTERS) {
        const activeIds = new Set();
        for (const rec of glassElements.values()) activeIds.add(rec.filterId);
        for (let i = 0; i < dynFilterOrder.length && dynFilterOrder.length > MAX_DYN_FILTERS; ) {
          const oldId = dynFilterOrder[i];
          if (activeIds.has(oldId)) { i++; continue; }
          dynFilterOrder.splice(i, 1);
          const oldNode = oldId ? document.getElementById(oldId) : null;
          if (oldNode) oldNode.remove();
          if (oldId) { delete filters[oldId]; delete filterCfgs[oldId]; }
        }
      }
    }
    filters[id] = { maxD: maps.maxD, tier, dispEl: f.querySelector('feDisplacementMap'), blurEl: f.querySelector('feGaussianBlur') };
    return filters[id];
  }

  class Spring {
    constructor(v, stiffness = 420, damping = 28) {
      this.v = v; this.t = v; this.vel = 0; this.k = stiffness; this.c = damping;
      this.dirty = true;
      allSprings.add(this);
    }
    destroy() { allSprings.delete(this); }
    set(target) { if (this.t !== target) { this.t = target; this.dirty = true; } }
    snap(val) { this.v = val; this.t = val; this.vel = 0; this.dirty = true; }
    step(dt) {
      if (!this.dirty && Math.abs(this.t - this.v) < 0.0008 && Math.abs(this.vel) < 0.002) return false;
      const sub = Math.max(1, Math.ceil(dt * 240)), h = dt / sub;
      for (let i = 0; i < sub; i++) {
        this.vel += ((this.t - this.v) * this.k - this.vel * this.c) * h;
        this.v += this.vel * h;
      }
      if (Math.abs(this.t - this.v) < 0.0008 && Math.abs(this.vel) < 0.002) {
        this.v = this.t; this.vel = 0; this.dirty = false; return true;
      }
      this.dirty = true;
      return true;
    }
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      pageHidden = document.hidden;
      if (pageHidden && rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      } else if (!pageHidden) {
        for (const s of allSprings) { if (s.dirty) { wake(); break; } }
      }
    });
  }

  function wake() {
    if (!pageHidden && !rafId && typeof requestAnimationFrame !== 'undefined') {
      lastTs = performance.now();
      fpsT = lastTs;
      rafId = requestAnimationFrame(loop);
    }
  }

  function loop(ts) {
    const dt = clamp((ts - lastTs) * 0.001, 0.001, 0.032);
    lastTs = ts;
    let moving = false;
    for (const s of allSprings) if (s.step(dt)) moving = true;
    for (const u of updaters) u();
    fpsN++;
    if (ts - fpsT >= 350) { fps = Math.round(fpsN * 1000 / (ts - fpsT)); fpsN = 0; fpsT = ts; }
    if (fpsCb) fpsCb(moving, fps);
    if (moving) rafId = requestAnimationFrame(loop);
    else rafId = 0;
  }

  // Fast 48-sample Liquid Morph Metaball Contour (precomputed trig table)
  const MB_SAMPLES = 48;
  const MB_COS = new Float32Array(MB_SAMPLES);
  const MB_SIN = new Float32Array(MB_SAMPLES);
  for (let i = 0; i < MB_SAMPLES; i++) {
    const a = (i / MB_SAMPLES) * Math.PI * 2;
    MB_COS[i] = Math.cos(a);
    MB_SIN[i] = Math.sin(a);
  }
  const mbPtsX = new Float32Array(MB_SAMPLES);
  const mbPtsY = new Float32Array(MB_SAMPLES);

  function sdRoundedBox(px, py, cx, cy, hw, hh, r) {
    const dx = px - cx, dy = py - cy;
    const qx = (dx < 0 ? -dx : dx) - hw + r;
    const qy = (dy < 0 ? -dy : dy) - hh + r;
    const ox = qx > 0 ? qx : 0, oy = qy > 0 ? qy : 0;
    const out = (ox > 0 && oy > 0) ? Math.sqrt(ox * ox + oy * oy) : (ox + oy);
    return out + (qx > qy ? (qx < 0 ? qx : 0) : (qy < 0 ? qy : 0)) - r;
  }
  function sminQuad(a, b, k) {
    if (k <= 0.01) return a < b ? a : b;
    const diff = a - b;
    const h = Math.max(k - (diff < 0 ? -diff : diff), 0) / k;
    return (a < b ? a : b) - h * h * k * 0.25;
  }
  // Exact polynomial smin ported from liquid-glass-studio/src/shaders/lib/sdf.glsl
  function studioSmoothUnion(a, b, k) {
    if (k <= 0.001) return a < b ? a : b;
    const h = clamp(0.5 + 0.5 * (b - a) / k, 0, 1);
    return b * (1 - h) + a * h - k * h * (1 - h);
  }
  // Exact smooth closed contour for Dock Pill (left) + Search Orb (right):
  // - Analytical SVG semicircle arcs (A 30 30) on both outer ends -> ZERO polygonal facets!
  // - Dense 2px studioSmoothUnion (liquid-glass-studio sdf.glsl smin) ONLY across the ~64px waist!
  function buildDockFusionPath(pillLeft, pillW, orbCx, orbR, k) {
    const cy = 30, r = 30, pillHw = pillW * 0.5, pillCx = pillLeft + pillHw;
    const leftArcX = pillLeft + r;
    const rightArcX = pillLeft + pillW - r;
    const gapMidX = (pillLeft + pillW + (orbCx - orbR)) * 0.5;
    const dBridge = studioSmoothUnion(
      sdRoundedBox(gapMidX, cy, pillCx, cy, pillHw, r, r),
      Math.abs(gapMidX - orbCx) - orbR,
      k
    );
    // Separated state: 2 exact analytical subpaths (left stadium pill + right circle) inside ONE single glass layer!
    if (dBridge >= -0.05) {
      const p1 = `M ${leftArcX.toFixed(2)} 0 L ${rightArcX.toFixed(2)} 0 A ${r} ${r} 0 0 1 ${rightArcX.toFixed(2)} ${(cy + r).toFixed(2)} L ${leftArcX.toFixed(2)} ${(cy + r).toFixed(2)} A ${r} ${r} 0 0 1 ${leftArcX.toFixed(2)} 0 Z`;
      const p2 = `M ${orbCx.toFixed(2)} ${(cy - orbR).toFixed(2)} A ${orbR} ${orbR} 0 1 1 ${orbCx.toFixed(2)} ${(cy + orbR).toFixed(2)} A ${orbR} ${orbR} 0 1 1 ${orbCx.toFixed(2)} ${(cy - orbR).toFixed(2)} Z`;
      return `${p1} ${p2}`;
    }
    // Connected state: 1 unified smooth contour (analytical outer arcs + dense 28-sample liquid-glass-studio smin waist)
    const neckX0 = rightArcX;
    const neckX1 = orbCx;
    const steps = 28;
    let topNeck = '', botNeck = '';
    for (let i = 0; i <= steps; i++) {
      const x = neckX0 + (neckX1 - neckX0) * (i / steps);
      let lo = 0, hi = r + 0.5;
      for (let it = 0; it < 7; it++) {
        const mid = (lo + hi) * 0.5;
        const py = cy - mid;
        const dA = sdRoundedBox(x, py, pillCx, cy, pillHw, r, r);
        const dx = x - orbCx, dy = py - cy;
        const dB = Math.sqrt(dx * dx + dy * dy) - orbR;
        if (studioSmoothUnion(dA, dB, k) < 0) lo = mid; else hi = mid;
      }
      const halfH = (lo + hi) * 0.5;
      const xs = x.toFixed(2), yt = (cy - halfH).toFixed(2), yb = (cy + halfH).toFixed(2);
      topNeck += ` L ${xs} ${yt}`;
      botNeck = ` L ${xs} ${yb}` + botNeck;
    }
    return `M ${leftArcX.toFixed(2)} 0${topNeck} A ${orbR} ${orbR} 0 0 1 ${neckX1.toFixed(2)} ${(cy + orbR).toFixed(2)}${botNeck} L ${leftArcX.toFixed(2)} ${(cy + r).toFixed(2)} A ${r} ${r} 0 0 1 ${leftArcX.toFixed(2)} 0 Z`;
  }
  function buildMetaballPath(a, b, k) {
    const ox = a.cx * 0.42 + b.cx * 0.58;
    const oy = a.cy * 0.42 + b.cy * 0.58;
    const maxR = Math.hypot(Math.max(a.hw, b.hw) * 2 + Math.abs(a.cx - b.cx), Math.max(a.hh, b.hh) * 2 + Math.abs(a.cy - b.cy)) + 20;
    for (let i = 0; i < MB_SAMPLES; i++) {
      const dx = MB_COS[i], dy = MB_SIN[i];
      let lo = 0, hi = 4;
      while (hi < maxR) {
        const px = ox + dx * hi, py = oy + dy * hi;
        const d = sminQuad(sdRoundedBox(px, py, a.cx, a.cy, a.hw, a.hh, a.r), sdRoundedBox(px, py, b.cx, b.cy, b.hw, b.hh, b.r), k);
        if (d >= 0) break;
        lo = hi;
        hi += Math.max(3.5, -d * 0.88);
      }
      for (let s = 0; s < 5; s++) {
        const mid = (lo + hi) * 0.5;
        const px = ox + dx * mid, py = oy + dy * mid;
        const d = sminQuad(sdRoundedBox(px, py, a.cx, a.cy, a.hw, a.hh, a.r), sdRoundedBox(px, py, b.cx, b.cy, b.hw, b.hh, b.r), k);
        if (d < 0) lo = mid; else hi = mid;
      }
      const rad = (lo + hi) * 0.5;
      mbPtsX[i] = ox + dx * rad;
      mbPtsY[i] = oy + dy * rad;
    }
    let dStr = `M ${mbPtsX[0].toFixed(1)} ${mbPtsY[0].toFixed(1)}`;
    for (let i = 0; i < MB_SAMPLES; i++) {
      const i0 = (i - 1 + MB_SAMPLES) % MB_SAMPLES;
      const i2 = (i + 1) % MB_SAMPLES;
      const i3 = (i + 2) % MB_SAMPLES;
      const c1x = mbPtsX[i] + (mbPtsX[i2] - mbPtsX[i0]) / 6;
      const c1y = mbPtsY[i] + (mbPtsY[i2] - mbPtsY[i0]) / 6;
      const c2x = mbPtsX[i2] - (mbPtsX[i3] - mbPtsX[i]) / 6;
      const c2y = mbPtsY[i2] - (mbPtsY[i3] - mbPtsY[i]) / 6;
      dStr += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${mbPtsX[i2].toFixed(1)} ${mbPtsY[i2].toFixed(1)}`;
    }
    return dStr + ' Z';
  }

  function ensureInit() {
    if (initialized || typeof document === 'undefined') return;
    initialized = true;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.id = 'lgSvgFilterBank';
    svg.setAttribute('style', 'position:fixed;width:0;height:0;pointer-events:none');
    svg.setAttribute('color-interpolation-filters', 'sRGB');
    svg.setAttribute('aria-hidden', 'true');
    defsEl = document.createElementNS(ns, 'defs');
    defsEl.innerHTML = `
      <linearGradient id="lgMorphRimGrad" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="rgba(255,255,255,0.52)"/>
        <stop offset="50%" stop-color="rgba(255,255,255,0.12)"/>
        <stop offset="100%" stop-color="rgba(255,255,255,0.42)"/>
      </linearGradient>
      <linearGradient id="lgBridgeFillGrad" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="rgba(255,255,255,0.20)"/>
        <stop offset="50%" stop-color="rgba(160,165,180,0.18)"/>
        <stop offset="100%" stop-color="rgba(255,255,255,0.14)"/>
      </linearGradient>
      <linearGradient id="lgBridgeRimGrad" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="rgba(255,255,255,0.45)"/>
        <stop offset="50%" stop-color="rgba(255,255,255,0.04)"/>
        <stop offset="100%" stop-color="rgba(255,255,255,0.28)"/>
      </linearGradient>`;
    svg.appendChild(defsEl);
    document.body.prepend(svg);

    // Calibrated optical filters with iOS 27 3-tier visibility curves:
    // - tier:'fixed'   (Slider, Switch, Magnifier): constant crystal-clear optics
    // - tier:'regular' (Menus, Search, Buttons, iOS 27 bar): full iOS 27 Clear -> Frosted visibility curve
    // - tier:'dock'    (Floating Dock & MiniPlayer): subtle ~1/4 amplitude visibility response
    // Lazy built-in filter definitions: materialized on first applyGlass() use so startup has ZERO Canvas/PNG stall!
    Object.assign(builtinFilterCfgs, {
      lgSlider: { w: 60, h: 36, r: 18, bezel: 12, thick: 68, ior: 1.48, blur: 0, sat: 4.0, specOp: 0.36, refr: 1.05, tier: 'fixed' },
      lgSliderCompact: { w: 38, h: 24, r: 12, bezel: 9, thick: 54, ior: 1.5, blur: 0, sat: 4.0, specOp: 0.38, refr: 1.08, tier: 'fixed' },
      lgSliderVert: { w: 14, h: 32, r: 7, bezel: 6, thick: 52, ior: 1.5, blur: 0, sat: 4.2, specOp: 0.42, refr: 1.12, tier: 'fixed' },
      lgPadPill: { w: 380, h: 48, r: 24, bezel: 22, thick: 132, ior: 1.56, blur: 0, sat: 4.8, specOp: 0.44, refr: 1.52, rimBoost: 1.22, tier: 'regular' },
      lgPadLens: { w: 86, h: 40, r: 20, bezel: 9.5, thick: 78, ior: 1.54, blur: 0, sat: 4.2, specOp: 0.44, refr: 1.16, rimBoost: 1.20, tier: 'fixed' },
      lgAlert: { w: 312, h: 204, r: 32, bezel: 34, thick: 148, ior: 1.56, blur: 0, sat: 4.8, specOp: 0.46, refr: 1.56, rimBoost: 1.22, tier: 'fixed' },
      lgDockCtx: { w: 214, h: 196, r: 24, bezel: 24, thick: 116, ior: 1.52, blur: 0, sat: 3.8, specOp: 0.38, refr: 1.24, tier: 'regular' },
      lgSwitch: { w: 146, h: 92, r: 46, bezel: 19, thick: 47, ior: 1.5, surf: 'lip', blur: 0, sat: 4.0, specOp: 0.38, refr: 1.0, tier: 'fixed' },
      lgMag: { w: 200, h: 140, r: 70, bezel: 30, thick: 150, ior: 1.52, blur: 0, sat: 5.5, specOp: 0.44, refr: 1.28, tier: 'fixed' },
      lgYzrtCircle: { w: 100, h: 100, r: 50, bezel: 24, thick: 112, ior: 1.5, blur: 0, sat: 2.8, specOp: 0.32, refr: 1.15, rimBoost: 1.12, tier: 'regular' },
      lgYzrtPill: { w: 280, h: 88, r: 44, bezel: 24, thick: 112, ior: 1.5, blur: 0, sat: 2.8, specOp: 0.32, refr: 1.15, rimBoost: 1.12, tier: 'regular' },
      lgMiniCircle: { w: 46, h: 46, r: 23, bezel: 13, thick: 78, ior: 1.5, blur: 0, sat: 2.6, specOp: 0.28, refr: 1.05, rimBoost: 1.10, tier: 'regular' },
      lgMiniPill: { w: 86, h: 46, r: 23, bezel: 13, thick: 78, ior: 1.5, blur: 0, sat: 2.6, specOp: 0.28, refr: 1.02, rimBoost: 1.10, tier: 'regular' },
      lgRow: { w: 274, h: 54, r: 27, bezel: 16, thick: 78, ior: 1.5, blur: 0, sat: 2.8, specOp: 0.28, refr: 0.95, rimBoost: 1.08, tier: 'regular' },
      lgSearch: { w: 420, h: 56, r: 28, bezel: 22, thick: 90, ior: 1.52, blur: 0, sat: 3.4, specOp: 0.36, refr: 1.1, tier: 'regular' },
      lgDock: { w: 344, h: 60, r: 30, bezel: 26, thick: 138, ior: 1.56, blur: 0, sat: 4.8, specOp: 0.44, refr: 1.54, rimBoost: 1.22, tier: 'dock' },
      lgDockMerged: { w: 414, h: 60, r: 30, bezel: 26, thick: 140, ior: 1.56, blur: 0, sat: 4.8, specOp: 0.44, refr: 1.54, rimBoost: 1.22, tier: 'dock' },
      lgDockOrb: { w: 60, h: 60, r: 30, bezel: 24, thick: 136, ior: 1.56, blur: 0, sat: 4.8, specOp: 0.44, refr: 1.52, rimBoost: 1.22, tier: 'dock' },
      lgDockSearch: { w: 344, h: 60, r: 30, bezel: 26, thick: 138, ior: 1.56, blur: 0, sat: 4.8, specOp: 0.44, refr: 1.52, rimBoost: 1.22, tier: 'dock' },
      lgDockLens: { w: 92, h: 52, r: 26, bezel: 11.5, thick: 88, ior: 1.54, blur: 0, sat: 4.2, specOp: 0.44, refr: 1.18, rimBoost: 1.20, tier: 'fixed' },
      lgMiniFull: { w: 414, h: 50, r: 25, bezel: 22, thick: 130, ior: 1.56, blur: 0, sat: 4.6, specOp: 0.42, refr: 1.48, rimBoost: 1.20, tier: 'dock' },
      lgMiniCompact: { w: 280, h: 58, r: 29, bezel: 24, thick: 134, ior: 1.56, blur: 0, sat: 4.6, specOp: 0.42, refr: 1.50, rimBoost: 1.20, tier: 'dock' },
      lgIos27Circle: { w: 44, h: 44, r: 22, bezel: 14, thick: 92, ior: 1.52, blur: 0, sat: 3.8, specOp: 0.40, refr: 1.22, tier: 'regular' },
      lgIos27Search: { w: 294, h: 44, r: 22, bezel: 17, thick: 88, ior: 1.52, blur: 0, sat: 3.6, specOp: 0.38, refr: 1.15, tier: 'regular' },
      lgLyricOrb: { w: 46, h: 46, r: 23, bezel: 11, thick: 138, ior: 1.56, blur: 0, sat: 2.2, specOp: 1.25, refr: 1.95, rimMode: 'vertical', rimBrightness: 1.0, tier: 'fixed' },
      lgKaraokePill: { w: 46, h: 98, r: 23, bezel: 11, thick: 142, ior: 1.56, blur: 0, sat: 2.2, specOp: 1.28, refr: 2.00, rimMode: 'vertical', rimBrightness: 1.0, tier: 'fixed' },
    });
  }

  function setTheme(theme) {
    globalTheme = theme === 'light' ? 'light' : 'dark';
    if (typeof document !== 'undefined') document.body.classList.toggle('light', globalTheme === 'light');
    setTint(globalTint);
  }


  let lastQuantBlur = -1;
  const tintListeners = new Set();
  function setTint(v, opts = {}) {
    ensureInit();
    globalTint = clamp(v, 0, 1);
    const t = globalTint;
    const isLight = globalTheme === 'light' || (typeof document !== 'undefined' && document.body.classList.contains('light'));
    // Apple iOS 27 piecewise visibility curve: gentle growth Clear (0) -> Default (0.5), steeper frost toward Tinted (1)
    const eased = t < 0.5 ? lerp(0, 0.24, t * 2) : lerp(0.24, 1.0, (t - 0.5) * 2);

    // Primary iOS 27 mechanism: backdrop visibility (frost diffusion before refraction)
    // Dark/Light mode is controlled ONLY by setTheme(); slider controls visibility & gentle neutral wash
    const regBlur = Math.round(lerp(0, 13.5, eased) * 4) / 4;            // 0 -> 3.25 -> 13.5 px
    const dockBlur = Math.round((regBlur * 0.20) * 4) / 4;               // Exact 20% of regular controls (0 -> 0.65 -> 2.7 px)
    currentRegBlur = regBlur;
    currentDockBlur = dockBlur;

    const regDelta = isLight ? 0.30 : 0.22;
    const alpha = (isLight ? 0.14 : 0.12) + regDelta * eased;
    const menuAlpha = (isLight ? 0.14 : 0.11) + regDelta * 0.95 * eased;
    const subAlpha = (isLight ? 0.18 : 0.14) + regDelta * 1.05 * eased;
    const btnAlpha = (isLight ? 0.10 : 0.08) + regDelta * 0.85 * eased;

    // Tier 2: Floating Bottom Dock & MiniPlayer = EXACTLY 20% of regular transparency delta!
    const dockAlpha = (isLight ? 0.22 : 0.15) + (regDelta * 0.20) * eased;

    // Tier 3: GlassSlider & GlassToggle are exempt (constant transparency & blur=0)
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty('--lg-glass-tint-alpha', alpha.toFixed(3));
    rootStyle.setProperty('--lg-menu-tint-alpha', menuAlpha.toFixed(3));
    rootStyle.setProperty('--lg-sub-tint-alpha', subAlpha.toFixed(3));
    rootStyle.setProperty('--lg-btn-tint-alpha', btnAlpha.toFixed(3));
    rootStyle.setProperty('--lg-dock-tint-alpha', dockAlpha.toFixed(3));
    rootStyle.setProperty('--lg-glass-rim', isLight
      ? `rgba(255, 255, 255, ${lerp(0.78, 0.62, t).toFixed(2)})`
      : `rgba(255, 255, 255, ${lerp(0.26, 0.18, t).toFixed(2)})`);
    rootStyle.setProperty('--lg-dock-rim', isLight
      ? `rgba(255, 255, 255, ${lerp(0.78, 0.70, t).toFixed(2)})`
      : `rgba(255, 255, 255, ${lerp(0.26, 0.22, t).toFixed(2)})`);

    const blurKey = `${regBlur}|${dockBlur}`;
    if (blurKey !== lastQuantBlur) {
      lastQuantBlur = blurKey;
      Object.values(filters).forEach((f) => {
        if (!f.blurEl) return;
        if (f.tier === 'regular') f.blurEl.setAttribute('stdDeviation', regBlur.toFixed(2));
        else if (f.tier === 'dock') f.blurEl.setAttribute('stdDeviation', dockBlur.toFixed(2));
      });
    }
    if (!opts || !opts.silent) tintListeners.forEach((fn) => fn(globalTint, eased));
  }

  function init(opts = {}) {
    ensureInit();
    if (opts.onFps) fpsCb = opts.onFps;
    if (opts.theme) setTheme(opts.theme);
    if (opts.accentColor) setAccentColor(opts.accentColor);
    if (opts.tint !== undefined) setTint(opts.tint);
    return api;
  }

  class State {
    constructor(initial) { this._v = initial; this._subs = new Set(); }
    get value() { return this._v; }
    set value(next) { if (Object.is(this._v, next)) return; this._v = next; this._subs.forEach((fn) => fn(next)); }
    get() { return this._v; }
    set(next) { this.value = next; }
    subscribe(fn) { this._subs.add(fn); return () => this._subs.delete(fn); }
  }
  function createState(initial) { return new State(initial); }
  function isState(x) { return x instanceof State; }

  class View {
    constructor(el) { this.el = el; }
    padding(v) { this.el.style.padding = typeof v === 'number' ? `${v}px` : v; return this; }
    frame({ width, height, minWidth, maxWidth, minHeight } = {}) {
      if (width !== undefined) this.el.style.width = typeof width === 'number' ? `${width}px` : width;
      if (height !== undefined) this.el.style.height = typeof height === 'number' ? `${height}px` : height;
      if (minWidth !== undefined) this.el.style.minWidth = typeof minWidth === 'number' ? `${minWidth}px` : minWidth;
      if (maxWidth !== undefined) this.el.style.maxWidth = typeof maxWidth === 'number' ? `${maxWidth}px` : maxWidth;
      if (minHeight !== undefined) this.el.style.minHeight = typeof minHeight === 'number' ? `${minHeight}px` : minHeight;
      return this;
    }
    cornerRadius(r) { this.el.style.borderRadius = typeof r === 'number' ? `${r}px` : r; return this; }
    background(bg) { this.el.style.background = bg; return this; }
    foregroundColor(c) { this.el.style.color = c; return this; }
    font({ size, weight, family } = {}) {
      if (size !== undefined) this.el.style.fontSize = typeof size === 'number' ? `${size}px` : size;
      if (weight !== undefined) this.el.style.fontWeight = String(weight);
      if (family !== undefined) this.el.style.fontFamily = family;
      return this;
    }
    glassEffect(filterId = 'lgRow') { this.el.classList.add('lg-surface'); applyGlass(this.el, filterId); return this; }
    id(idStr) { this.el.id = idStr; return this; }
    className(cls) { cls.split(/\s+/).filter(Boolean).forEach((c) => this.el.classList.add(c)); return this; }
    style(obj) { Object.assign(this.el.style, obj); return this; }
    onTap(fn) { this.el.addEventListener('click', fn); return this; }
    mount(target) {
      const host = typeof target === 'string' ? document.querySelector(target) : target;
      if (host) host.appendChild(this.el);
      return this;
    }
  }

  function appendChildView(parent, child) {
    if (child == null || child === false) return;
    if (Array.isArray(child)) { child.forEach((c) => appendChildView(parent, c)); return; }
    if (child instanceof View) parent.appendChild(child.el);
    else if (child instanceof Node) parent.appendChild(child);
    else parent.appendChild(document.createTextNode(String(child)));
  }

  function VStack(opts, ...children) {
    let cfg = opts;
    if (opts instanceof View || opts instanceof Node || typeof opts === 'string' || Array.isArray(opts)) { children.unshift(opts); cfg = {}; }
    const el = document.createElement('div'); el.className = 'lg-vstack';
    if (cfg.spacing !== undefined) el.style.gap = `${cfg.spacing}px`;
    if (cfg.alignment) el.style.alignItems = cfg.alignment === 'leading' ? 'flex-start' : cfg.alignment === 'trailing' ? 'flex-end' : cfg.alignment;
    children.forEach((c) => appendChildView(el, c));
    return new View(el);
  }
  function HStack(opts, ...children) {
    let cfg = opts;
    if (opts instanceof View || opts instanceof Node || typeof opts === 'string' || Array.isArray(opts)) { children.unshift(opts); cfg = {}; }
    const el = document.createElement('div'); el.className = 'lg-hstack';
    if (cfg.spacing !== undefined) el.style.gap = `${cfg.spacing}px`;
    if (cfg.alignment) el.style.alignItems = cfg.alignment === 'top' ? 'flex-start' : cfg.alignment === 'bottom' ? 'flex-end' : cfg.alignment;
    if (cfg.wrap) el.style.flexWrap = 'wrap';
    children.forEach((c) => appendChildView(el, c));
    return new View(el);
  }
  function ZStack(opts, ...children) {
    let cfg = opts;
    if (opts instanceof View || opts instanceof Node || typeof opts === 'string' || Array.isArray(opts)) { children.unshift(opts); cfg = {}; }
    const el = document.createElement('div'); el.className = 'lg-zstack';
    children.forEach((c) => appendChildView(el, c));
    return new View(el);
  }
  function GlassCard(opts, ...children) {
    let cfg = opts;
    if (opts instanceof View || opts instanceof Node || typeof opts === 'string' || Array.isArray(opts)) { children.unshift(opts); cfg = {}; }
    const el = document.createElement('section'); el.className = 'lg-card';
    children.forEach((c) => appendChildView(el, c));
    return new View(el);
  }
  function Text(content) {
    const el = document.createElement('span'); el.className = 'lg-text';
    if (isState(content)) { el.textContent = String(content.value); content.subscribe((v) => { el.textContent = String(v); }); }
    else el.textContent = String(content);
    return new View(el);
  }
  function Spacer() { const el = document.createElement('div'); el.className = 'lg-spacer'; return new View(el); }
  function Divider() { const el = document.createElement('div'); el.className = 'lg-divider'; return new View(el); }

  function GlassSlider(opts = {}) {
    ensureInit();
    const binding = isState(opts.binding) ? opts.binding : null;
    const min = opts.min ?? 0, max = opts.max ?? 1;
    const isVert = opts.variant === 'tick-vertical';
    const isCompact = opts.variant === 'compact-horizontal';
    const tickStyle = opts.tickStyle || 'dot';
    const snapToTicks = !!opts.snapToTicks;
    let syncGlobal = !!opts.syncGlobalTint;
    let tickNorms = [];

    const wrap = document.createElement('div');
    wrap.className = 'lg-slider-wrap' + (isVert ? ' is-vertical' : isCompact ? ' is-compact' : '');
    const track = document.createElement('div'); track.className = 'lg-slider-track';
    const fill = document.createElement('div'); fill.className = 'lg-slider-fill';
    const ticksEl = document.createElement('div'); ticksEl.className = 'lg-slider-ticks';
    const thumb = document.createElement('div'); thumb.className = 'lg-slider-thumb';
    track.appendChild(fill); wrap.append(track, ticksEl, thumb);
    applyGlass(thumb, isVert ? 'lgSliderVert' : isCompact ? 'lgSliderCompact' : 'lgSlider', { initiallyHidden: true });

    const thumbW = isVert ? 14 : isCompact ? 38 : 60;
    const restScale = isVert ? 0.62 : isCompact ? 0.64 : 0.62;
    const restW = thumbW * restScale;
    const padX = restW * 0.5;

    function renderTicks(list) {
      ticksEl.innerHTML = '';
      tickNorms = (Array.isArray(list) ? list : []).map((raw) => {
        const n = (max !== min && (raw > 1 || raw < 0)) ? (raw - min) / (max - min) : raw;
        return clamp(n, 0, 1);
      });
      tickNorms.forEach((n) => {
        const el = document.createElement('div');
        el.className = tickStyle === 'line' ? 'lg-slider-tick-line' : 'lg-slider-tick-dot';
        el.style.left = `${(n * 100).toFixed(2)}%`;
        ticksEl.appendChild(el);
      });
    }
    renderTicks(opts.ticks || []);

    const initNorm = clamp(((binding ? binding.value : (opts.value ?? 0.5)) - min) / (max - min), 0, 1);
    const st = { val: initNorm, down: false, force: false, pid: -1 };
    const sc = new Spring(restScale, 560, 34), wh = new Spring(1, 680, 38), posS = new Spring(initNorm, 480, 32);
    let lastKey = '';

    function syncTargets() {
      const act = st.down || st.force;
      sc.set(act ? 1.0 : restScale);
      wh.set(act ? 0.06 : 1.0);
      wake();
    }
    function maybeSnap(n) {
      if (!snapToTicks || !tickNorms.length) return clamp(n, 0, 1);
      let best = tickNorms[0], bestD = Math.abs(n - best);
      for (let i = 1; i < tickNorms.length; i++) {
        const d = Math.abs(n - tickNorms[i]);
        if (d < bestD) { bestD = d; best = tickNorms[i]; }
      }
      return best;
    }
    let cachedTrackW = 0;
    const measureTrackW = () => {
      const w = track.clientWidth;
      if (w > 0) cachedTrackW = w;
      return cachedTrackW || 260;
    };
    let trackRO = null;
    if (typeof ResizeObserver !== 'undefined') {
      trackRO = new ResizeObserver(() => {
        const w = track.clientWidth;
        if (w > 0 && w !== cachedTrackW) {
          cachedTrackW = w;
          applyLayout(clamp(posS.v, 0, 1));
        }
      });
      trackRO.observe(track);
    }
    function applyLayout(v) {
      const tw = cachedTrackW || measureTrackW();
      const cx = padX + v * Math.max(1, tw - restW);
      fill.style.width = `${clamp((cx / Math.max(1, tw)) * 100, 0, 100).toFixed(2)}%`;
      thumb.style.left = `${(cx - thumbW * 0.5).toFixed(1)}px`;
    }
    function setNorm(norm, fromExternal = false) {
      const target = maybeSnap(norm);
      const changed = Math.abs(target - st.val) > 0.0005;
      st.val = target;
      if (snapToTicks && !fromExternal) { posS.set(target); wake(); }
      else { posS.snap(target); applyLayout(target); }
      if (!fromExternal && (changed || !snapToTicks)) {
        const mapped = lerp(min, max, st.val);
        if (binding) binding.value = mapped;
        if (syncGlobal) setTint(st.val);
        if (opts.onChange) opts.onChange(mapped);
      }
    }
    const unsubBind = binding ? binding.subscribe((v) => setNorm((v - min) / (max - min), true)) : null;

    const tickUpdater = () => {
      const pv = clamp(posS.v, 0, 1);
      const activeGlass = wh.v < 0.985 || st.down || st.force;
      const k = `${pv.toFixed(4)}|${sc.v.toFixed(3)}|${wh.v.toFixed(2)}|${activeGlass ? 1 : 0}`;
      if (k === lastKey) return; lastKey = k;
      setGlassActive(thumb, activeGlass);
      applyLayout(pv);
      thumb.style.transform = `translate3d(0,0,0) scale(${sc.v.toFixed(4)})`;
      thumb.style.backgroundColor = `rgba(255,255,255,${wh.v.toFixed(3)})`;
    };
    updaters.add(tickUpdater);

    const rel = () => {
      if (!st.down) return;
      if (st.pid >= 0) { try { wrap.releasePointerCapture(st.pid); } catch (_) {} st.pid = -1; }
      st.down = false; syncTargets();
    };
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const evOpts = ac ? { signal: ac.signal } : undefined;
    wrap.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault(); st.down = true; st.pid = e.pointerId;
      try { wrap.setPointerCapture(e.pointerId); } catch (_) {}
      const r = track.getBoundingClientRect();
      if (r.width > 0) cachedTrackW = r.width;
      setNorm((e.clientX - (r.left + padX)) / Math.max(1, r.width - restW));
      syncTargets();
    }, evOpts);
    wrap.addEventListener('pointermove', (e) => {
      if (!st.down) return;
      if (e.pointerType === 'mouse' && e.buttons === 0) { rel(); return; }
      const r = track.getBoundingClientRect();
      setNorm((e.clientX - (r.left + padX)) / Math.max(1, r.width - restW));
    }, evOpts);
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((ev) => wrap.addEventListener(ev, rel, evOpts));
    window.addEventListener('blur', rel, evOpts);
    requestAnimationFrame(() => { posS.snap(st.val); applyLayout(st.val); });
    wake();

    const view = new View(wrap);
    view.glassTintSync = (enabled = true) => { syncGlobal = !!enabled; if (enabled) setTint(st.val); return view; };
    view.setForceActive = (f) => { st.force = !!f; syncTargets(); return view; };
    view.setValue = (v) => { setNorm((v - min) / (max - min), false); return view; };
    view.getValue = () => lerp(min, max, st.val);
    view.setTicks = (list) => { renderTicks(list); return view; };
    view.destroy = () => {
      trackRO?.disconnect(); trackRO = null;
      ac?.abort();
      unsubBind?.();
      updaters.delete(tickUpdater);
      sc.destroy(); wh.destroy(); posS.destroy();
      unapplyGlass(thumb);
    };
    return view;
  }

  function GlassToggle(opts = {}) {
    ensureInit();
    const binding = isState(opts.binding) ? opts.binding : null;
    const track = document.createElement('div'); track.className = 'lg-switch-track';
    const thumb = document.createElement('div'); thumb.className = 'lg-switch-thumb';
    track.appendChild(thumb);
    applyGlass(thumb, 'lgSwitch', { initiallyHidden: true });

    const travel = 160 - 67 - (146 - 92) * 0.65;
    const initOn = binding ? !!binding.value : (opts.isOn ?? true);
    const st = { on: initOn, down: false, force: false, holdLg: false, sx: 0, sr: initOn ? 1 : 0, t0: 0, moved: false, pid: -1 };
    let holdTid = 0, lastKey = '';
    const sx = new Spring(initOn ? 1 : 0, 220, 24), sc = new Spring(0.65, 320, 26), wh = new Spring(1, 300, 26);

    function syncTargets() { const act = st.down || st.force || st.holdLg; sc.set(act ? 0.92 : 0.65); wh.set(act ? 0.04 : 1.0); wake(); }
    const unsubBind = binding ? binding.subscribe((v) => { st.on = !!v; sx.set(st.on ? 1 : 0); wake(); }) : null;

    const onAccent = () => { lastKey = ''; wake(); };
    accentListeners.add(onAccent);

    const tickUpdater = () => {
      const r = clamp(sx.v, 0, 1);
      const activeGlass = wh.v < 0.985 || st.down || st.force || st.holdLg;
      const k = `${r.toFixed(3)}|${sc.v.toFixed(3)}|${wh.v.toFixed(2)}|${switchAccentHex}|${activeGlass ? 1 : 0}`;
      if (k === lastKey) return; lastKey = k;
      setGlassActive(thumb, activeGlass);
      track.style.backgroundColor = `rgba(${Math.round(lerp(137, switchAccentRgb[0], r))},${Math.round(lerp(137, switchAccentRgb[1], r))},${Math.round(lerp(143, switchAccentRgb[2], r))},${lerp(0.42, 0.94, r).toFixed(2)})`;
      thumb.style.transform = `translate3d(${(r * travel).toFixed(2)}px, -50%, 0) scale(${sc.v.toFixed(4)})`;
      thumb.style.backgroundColor = `rgba(255,255,255,${wh.v.toFixed(3)})`;
    };
    updaters.add(tickUpdater);

    const rel = (e, cancel = false) => {
      if (!st.down) return;
      if (st.pid >= 0) { try { track.releasePointerCapture(st.pid); } catch (_) {} st.pid = -1; }
      const prev = st.on, dx = e ? Math.abs(e.clientX - st.sx) : 0;
      // Both tap AND long-press without sliding toggle the switch state cleanly!
      if (!cancel) { if (!st.moved && dx < 6) st.on = !st.on; else if (st.moved) st.on = sx.t >= 0.5; }
      sx.set(st.on ? 1 : 0); st.down = false; clearTimeout(holdTid);
      if (st.on !== prev) {
        st.holdLg = true; holdTid = setTimeout(() => { st.holdLg = false; syncTargets(); }, 300);
        if (binding) binding.value = st.on;
        if (opts.onChange) opts.onChange(st.on);
      } else st.holdLg = false;
      syncTargets();
    };
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const evOpts = ac ? { signal: ac.signal } : undefined;
    track.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault(); clearTimeout(holdTid);
      st.holdLg = false; st.down = true; st.pid = e.pointerId;
      st.sx = e.clientX; st.sr = sx.v; st.t0 = performance.now(); st.moved = false;
      try { track.setPointerCapture(e.pointerId); } catch (_) {}
      syncTargets();
    }, evOpts);
    track.addEventListener('pointermove', (e) => {
      if (!st.down) return;
      if (e.pointerType === 'mouse' && e.buttons === 0) { rel(null, true); return; }
      if (Math.abs(e.clientX - st.sx) >= 6) st.moved = true;
      sx.set(clamp(st.sr + (e.clientX - st.sx) / travel, 0, 1)); wake();
    }, evOpts);
    track.addEventListener('pointerup', (e) => rel(e, false), evOpts);
    track.addEventListener('pointercancel', () => rel(null, true), evOpts);
    track.addEventListener('lostpointercapture', () => rel(null, true), evOpts);
    window.addEventListener('blur', () => rel(null, true), evOpts);
    wake();

    const view = new View(track);
    view.setForceActive = (f) => { st.force = !!f; syncTargets(); return view; };
    view.setChecked = (v) => { st.on = !!v; sx.set(st.on ? 1 : 0); wake(); return view; };
    view.getChecked = () => st.on;
    view.destroy = () => {
      clearTimeout(holdTid);
      ac?.abort();
      unsubBind?.();
      accentListeners.delete(onAccent);
      updaters.delete(tickUpdater);
      sx.destroy(); sc.destroy(); wh.destroy();
      unapplyGlass(thumb);
    };
    return view;
  }

  function GlassButton(label, opts = {}) {
    ensureInit();
    const variant = opts.style || 'yzrt-circle';
    const btn = document.createElement('div');
    const baseFilterCfg = variant === 'yzrt-pill'
      ? { id: 'lgYzrtPill', w: 280, h: 88, r: 44, bezel: 24, thick: 112, ior: 1.5, blur: 0, sat: 2.8, specOp: 0.32, refr: 1.15, rimBoost: 1.12, tier: 'regular' }
      : variant === 'yzrt-mini'
        ? { id: 'lgMiniCircle', w: 46, h: 46, r: 23, bezel: 13, thick: 78, ior: 1.5, blur: 0, sat: 2.6, specOp: 0.28, refr: 1.05, rimBoost: 1.10, tier: 'regular' }
        : { id: 'lgYzrtCircle', w: 100, h: 100, r: 50, bezel: 24, thick: 112, ior: 1.5, blur: 0, sat: 2.8, specOp: 0.32, refr: 1.15, rimBoost: 1.12, tier: 'regular' };

    if (variant === 'yzrt-pill') {
      btn.className = 'lg-yzrt-btn lg-yzrt-pill';
      btn.innerHTML = `<span>${label || 'Get started'}</span><div class="lg-btn-icon"><svg viewBox="0 0 24 24" fill="none" stroke="#f5f5f5" stroke-width="2.6" stroke-linecap="round"><path d="M9 6l6 6-6 6"/></svg></div><div class="lg-yzrt-inner-ring"></div>`;
    } else if (variant === 'yzrt-mini') {
      btn.className = 'lg-yzrt-mini lg-yzrt-mini-circle';
      btn.innerHTML = renderIcon(opts.icon) || label || '+';
    } else {
      btn.className = 'lg-yzrt-btn';
      btn.innerHTML = `${renderIcon(opts.icon) || '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>'}<div class="lg-yzrt-inner-ring"></div>`;
    }
    function applyBtnRim(rimOpts = {}) {
      const hasCustom = rimOpts.rimMode !== undefined || rimOpts.rimAngle !== undefined || rimOpts.rimBrightness !== undefined;
      if (!hasCustom) { applyGlass(btn, baseFilterCfg.id); return; }
      const mode = rimOpts.rimMode ?? 'adaptive';
      const angle = Math.round(rimOpts.rimAngle ?? 60);
      const brightness = Number(rimOpts.rimBrightness ?? 1.0);
      const sharedId = `lgBtn_${baseFilterCfg.id}_${mode}_${angle}_${Math.round(brightness * 100)}`;
      if (!filters[sharedId]) {
        registerFilter(sharedId, {
          ...baseFilterCfg,
          rimMode: mode,
          rimAngle: angle,
          rimBrightness: brightness,
        });
      }
      applyGlass(btn, sharedId);
    }
    applyBtnRim(opts);
    const jx = new Spring(1, 360, 18), jy = new Spring(1, 360, 18);
    let tx = 0, ty = 0, dragging = false, sx = 0, sy = 0, ox = 0, oy = 0, moved = false, lastK = '';
    const tickUpdater = () => {
      const k = `${tx.toFixed(1)}|${ty.toFixed(1)}|${jx.v.toFixed(3)}|${jy.v.toFixed(3)}`;
      if (k === lastK) return; lastK = k;
      btn.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) scale(${clamp(jx.v, 0.9, 1.14).toFixed(4)}, ${clamp(jy.v, 0.9, 1.14).toFixed(4)})`;
    };
    updaters.add(tickUpdater);
    btn.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      jx.set(1.05); jy.set(0.96); jx.vel += 1.1; jy.vel -= 1.1;
      if (opts.draggable) {
        dragging = true; moved = false; sx = e.clientX; sy = e.clientY; ox = tx; oy = ty;
        try { btn.setPointerCapture(e.pointerId); } catch (_) {}
      }
      wake();
    });
    if (opts.draggable) {
      btn.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const dx = e.clientX - sx, dy = e.clientY - sy;
        if (Math.hypot(dx, dy) > 4) moved = true;
        tx = clamp(ox + dx, -180, 180); ty = clamp(oy + dy, -54, 54);
        wake();
      });
    }
    const up = () => { dragging = false; jx.set(1); jy.set(1); jx.vel -= 1.4; jy.vel += 1.4; wake(); };
    btn.addEventListener('pointerup', up);
    btn.addEventListener('pointercancel', up);
    btn.addEventListener('pointerleave', () => { if (!dragging) up(); });
    if (opts.action) btn.addEventListener('click', (e) => { if (!moved) opts.action(e); });
    wake();
    const view = new View(btn);
    view.setRimStyle = (rimOpts) => { applyBtnRim(rimOpts); return view; };
    view.destroy = () => {
      updaters.delete(tickUpdater); jx.destroy(); jy.destroy(); unapplyGlass(btn);
    };
    return view;
  }

  function GlassSearchField(opts = {}) {
    ensureInit();
    const binding = isState(opts.binding) ? opts.binding : null;
    const box = document.createElement('div'); box.className = 'lg-searchbox lg-surface';
    box.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.8-3.8"/></svg><input type="search" value="${binding ? binding.value : (opts.value || '')}" placeholder="${opts.placeholder || 'Search...'}" aria-label="Search" />`;
    applyGlass(box, 'lgSearch');
    const input = box.querySelector('input');
    input.addEventListener('input', () => { if (binding) binding.value = input.value; if (opts.onInput) opts.onInput(input.value); });
    const unsubBind = binding ? binding.subscribe((v) => { if (input.value !== v) input.value = v; }) : null;
    const view = new View(box);
    view.input = input;
    view.destroy = () => { unsubBind?.(); unapplyGlass(box); };
    return view;
  }

  /**
   * Portal-Mounted Liquid Morph Metaball Menu + 1:1 Stacked Submenu
   * - Mounted directly on document.body (position: fixed) so ZERO ancestor backdrop-filter conflict!
   * - Crystal-clear blur=0 Snell-Descartes perimeter refraction (true Liquid Glass, NOT frosted blur!)
   * - 1:1 液态融球 submenu: parent stays stationary & hands off shadow; submenu settles wider leftward
   *   before height finishes unfolding; header lands pixel-exact on opening row with divider underneath!
   */
  const openMenus = new Set();

  function GlassMenu(opts = {}) {
    ensureInit();
    const anchor = document.createElement('div'); anchor.className = 'lg-menu-anchor';
    const isDrop = opts.variant === 'dropdown';
    const baseW = opts.width || (isDrop ? 228 : 238);
    let fullW = baseW;
    const subExtraW = 16; // Submenu settles wider leftward
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const evOpts = ac ? { signal: ac.signal } : undefined;

    const trigger = document.createElement('div');
    trigger.className = isDrop ? 'lg-picker-inline' : 'lg-yzrt-mini lg-yzrt-mini-circle';
    if (isDrop) {
      trigger.innerHTML = `<span class="lg-drop-label">${opts.label || '默认'}</span><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 10l5-5 5 5"/><path d="M7 14l5 5 5-5"/></svg>`;
      applyGlass(trigger, 'lgMiniPill', { initiallyHidden: true });
    } else {
      trigger.innerHTML = opts.label || '+';
      applyGlass(trigger, 'lgMiniCircle');
    }
    anchor.appendChild(trigger);

    // Portal platter directly on document.body -> NEVER blocked by ancestor backdrop-filter or overflow!
    const platter = document.createElement('div'); platter.className = 'lg-menu-portal';
    platter.style.width = `${fullW}px`;

    const mainCard = document.createElement('div'); mainCard.className = 'lg-menu-main lg-surface';
    const ghost = document.createElement('div'); ghost.className = 'lg-bulb-ghost';
    ghost.style.color = isDrop ? 'var(--lg-text)' : '#fff';
    ghost.style.fontSize = isDrop ? '14px' : '22px';
    ghost.style.fontWeight = isDrop ? '500' : '400';
    ghost.innerHTML = trigger.innerHTML;

    const inner = document.createElement('div'); inner.className = 'lg-menu-inner';
    inner.style.width = `${fullW}px`;

    const rimSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    rimSvg.setAttribute('class', 'lg-menu-rim-svg');
    const rimPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    rimPath.setAttribute('fill', 'none');
    rimPath.setAttribute('stroke', 'url(#lgMorphRimGrad)');
    rimPath.setAttribute('stroke-width', '1.35');
    rimSvg.appendChild(rimPath);

    mainCard.append(ghost, inner, rimSvg);
    const subCard = document.createElement('div'); subCard.className = 'lg-sub-card';
    platter.append(mainCard, subCard);
    document.body.appendChild(platter);

    let items = opts.items || [];
    let selectedValue = opts.selectedValue ?? null;
    let activeSubChildren = [];
    let activeSubRowEl = null;
    let subFullH = 248, subRowH = 44, fullH = 320;
    let anchorW = isDrop ? 84 : 46, anchorH = isDrop ? 36 : 46, anchorR = anchorH * 0.5, anchorRelX = fullW - anchorW, anchorRelY = 0, openUp = false;

    function renderContent() {
      inner.innerHTML = '';
      if (opts.quickActions && opts.quickActions.length) {
        const qr = document.createElement('div'); qr.className = 'lg-quick-row';
        opts.quickActions.forEach((q, idx) => {
          const b = document.createElement('div'); b.className = 'lg-quick-btn';
          b.dataset.quickIdx = String(idx);
          b.innerHTML = `${renderIcon(q.icon)}<span>${q.label}</span>`;
          qr.appendChild(b);
        });
        inner.appendChild(qr);
      }
      items.forEach((it, idx) => {
        if (it.dividerBefore || it.sep) { const s = document.createElement('div'); s.className = 'lg-menu-sep'; inner.appendChild(s); }
        const row = document.createElement('div');
        const hasChildren = Array.isArray(it.children) && it.children.length > 0;
        const isSel = selectedValue !== null && (it.value === selectedValue || it.label === selectedValue);
        const childSel = hasChildren && selectedValue !== null && it.children.some((c) => (c.value ?? c.label) === selectedValue);
        row.className = 'lg-menu-item' + (it.danger ? ' danger' : '') + (it.disabled ? ' disabled' : '') + (isSel ? ' selected' : '');
        const lead = isDrop
          ? `<span style="width:16px">${(hasChildren ? childSel : isSel) ? '✓' : ''}</span>`
          : (it.icon ? `<span style="width:20px;display:inline-flex;justify-content:center">${renderIcon(it.icon)}</span>` : '');
        if (hasChildren) {
          if (!it.disabled) row.dataset.subIdx = String(idx);
          row.innerHTML = `${lead}<span>${it.label}</span>${CHEV_SVG}`;
        } else {
          if (!it.disabled) row.dataset.itemIdx = String(idx);
          row.innerHTML = `${lead}<span>${it.label}</span>`;
        }
        inner.appendChild(row);
      });
    }

    function populateSubCard(parentItem, rowEl) {
      activeSubChildren = parentItem.children || [];
      activeSubRowEl = rowEl;
      const lead = isDrop ? '<span style="width:16px"></span>' : (parentItem.icon ? `<span style="width:20px;display:inline-flex;justify-content:center">${renderIcon(parentItem.icon)}</span>` : '');
      subCard.innerHTML = `
        <div class="lg-sub-head">${lead}<span>${parentItem.label}</span>${CHEV_SVG}</div>
        <div class="lg-sub-divider"></div>
        <div class="lg-sub-list">${activeSubChildren.map((c, ci) => {
          const isSel = selectedValue !== null && (c.value ?? c.label) === selectedValue;
          const cLead = isDrop ? `<span style="width:16px">${isSel ? '✓' : ''}</span>` : (c.icon ? `<span style="width:20px;display:inline-flex;justify-content:center">${renderIcon(c.icon)}</span>` : '');
          return `<div class="lg-menu-item${isSel ? ' selected' : ''}${c.disabled ? ' disabled' : ''}" ${c.disabled ? '' : `data-sub-child-idx="${ci}"`}>${cLead}<span>${c.label}</span></div>`;
        }).join('')}</div>`;
      subCard.style.width = 'max-content';
      subCard.style.minWidth = `${fullW + subExtraW}px`;
      subCard.style.height = 'auto';
      const sfW = Math.min(Math.max(fullW + subExtraW, Math.ceil(subCard.scrollWidth + 12)), Math.max(180, window.innerWidth - 24));
      subCard.style.minWidth = '';
      subCard.style.width = `${sfW}px`;
      const maxSubH = Math.max(140, window.innerHeight - 28);
      subFullH = Math.min(Math.max(130, Math.ceil(subCard.scrollHeight || 248)), maxSubH);
      subRowH = Math.max(44, rowEl ? rowEl.offsetHeight : 46);
      const platterTop = parseFloat(platter.style.top) || 12;
      const platterLeft = parseFloat(platter.style.left) || 12;
      const desiredTop = Math.max(4, (rowEl ? rowEl.offsetTop - inner.scrollTop : 120) - 4);
      const maxSubTop = Math.max(4, window.innerHeight - platterTop - subFullH - 12);
      subCard.style.top = `${Math.min(desiredTop, maxSubTop)}px`;
      const platterRight = platterLeft + fullW;
      const overflowLeft = Math.max(0, (sfW + 12) - platterRight);
      subCard.style.right = `${-overflowLeft}px`;
      // Register crystal-clear blur=0 optical filter for exact submenu dimensions
      const sfId = `lgSub_${sfW}x${subFullH}`;
      if (!filters[sfId]) registerFilter(sfId, { w: sfW, h: subFullH, r: 26, bezel: 30, thick: 132, ior: 1.54, blur: 0, sat: 4.4, specOp: 0.42, refr: 1.44, rimBoost: 1.18 });
      applyGlass(subCard, sfId, { fixed: true, initiallyHidden: false });
    }

    renderContent();

    // Authentic Liquid Morph springs: metaball arc (175, 20), submenu unfold (290, 25), trigger press/rebound (420, 22)
    const progress = new Spring(0, 162, 18.0);
    const subProg = new Spring(0, 230, 21);
    const trigSc = new Spring(1, 155, 9.2);
    const trigY = new Spring(0, 145, 8.8);
    const elScale = new Spring(1, 460, 26), elX = new Spring(0, 460, 26), elY = new Spring(0, 460, 26);
    const elSx = new Spring(1, 440, 22), elSy = new Spring(1, 440, 22);

    let isOpen = false, subOpen = false, openingDir = true, closeLanded = true, pillTid = 0, slideGesture = null, hoveredEl = null, pendingAction = null;
    let lastKey = '';

    function syncPortalPosition() {
      const tr = trigger.getBoundingClientRect();
      anchorW = Math.max(36, Math.round(tr.width));
      anchorH = Math.max(32, Math.round(tr.height));
      anchorR = anchorH * 0.5;
      const maxL = Math.max(12, window.innerWidth - fullW - 12);
      let rawLeft;
      if (opts.align === 'left') rawLeft = tr.left;
      else if (opts.align === 'center') rawLeft = tr.left + (tr.width - fullW) * 0.5;
      else if (opts.align === 'right') rawLeft = tr.right - fullW;
      else rawLeft = (tr.right < fullW + 12 && tr.left + fullW <= window.innerWidth - 12) ? tr.left : tr.right - fullW;
      const left = clamp(rawLeft, 12, maxL);
      const spaceBelow = window.innerHeight - tr.top - 16;
      const spaceAbove = tr.bottom - 16;
      openUp = opts.preferUp === true || (opts.preferUp !== false && spaceBelow < fullH && spaceAbove > spaceBelow);
      const rawTop = openUp ? (tr.bottom - fullH) : tr.top;
      const top = clamp(rawTop, 12, Math.max(12, window.innerHeight - fullH - 12));
      anchorRelX = clamp(tr.left - left, 0, Math.max(0, fullW - anchorW));
      anchorRelY = clamp(tr.top - top, 0, Math.max(0, fullH - anchorH));
      ghost.style.width = `${anchorW}px`;
      ghost.style.height = `${anchorH}px`;
      ghost.style.left = `${Math.round(anchorRelX)}px`;
      ghost.style.top = `${Math.round(anchorRelY)}px`;
      mainCard.style.transformOrigin = `${(anchorRelX + anchorW * 0.5).toFixed(1)}px ${(anchorRelY + anchorH * 0.5).toFixed(1)}px`;
      platter.style.left = `${Math.round(left)}px`;
      platter.style.top = `${Math.round(top)}px`;
    }

    function setSubOpen(next, parentItem, rowEl) {
      if (subOpen === next) return;
      subOpen = next;
      if (next && parentItem) populateSubCard(parentItem, rowEl);
      if (next) {
        if (subProg.v < 0.02) subProg.v = 0.02;
        setGlassActive(subCard, true);
      }
      lastKey = '';
      subProg.set(next ? 1 : 0);
      wake();
    }

    function setOpen(next) {
      if (isOpen === next) return;
      isOpen = next; openingDir = next;
      if (next) {
        openMenus.forEach((ctrl) => { if (ctrl !== controller && ctrl.isOpen()) ctrl.setOpen(false); });
        openMenus.add(controller);
        inner.style.width = 'max-content';
        inner.style.minWidth = `${baseW}px`;
        inner.style.height = 'auto';
        const measuredW = Math.ceil(inner.scrollWidth + 14);
        fullW = Math.min(Math.max(baseW, measuredW), Math.max(160, window.innerWidth - 24));
        inner.style.minWidth = '';
        inner.style.width = `${fullW}px`;
        platter.style.width = `${fullW}px`;
        const maxMenuH = Math.max(120, Math.min(640, window.innerHeight - 36));
        fullH = Math.min(Math.max(54, Math.ceil(inner.scrollHeight || 64)), maxMenuH);
        inner.style.height = `${fullH}px`;
        mainCard.style.height = `${fullH}px`;
        rimSvg.setAttribute('viewBox', `0 0 ${fullW} ${fullH}`);
        syncPortalPosition();
        // Register crystal-clear blur=0 optical refraction filter for exact menu size
        const mfId = `lgMenu_${fullW}x${fullH}`;
        if (!filters[mfId]) {
          registerFilter(mfId, { w: fullW, h: fullH, r: 26, bezel: 32, thick: 138, ior: 1.54, blur: 0, sat: 4.4, specOp: 0.42, refr: 1.48, rimBoost: 1.18 });
        }
        applyGlass(mainCard, mfId, { fixed: true, initiallyHidden: false });
        setGlassActive(mainCard, true);
        trigger.style.pointerEvents = 'none';
        closeLanded = true;
        progress.k = 162; progress.c = 18.0;
        if (progress.v < 0.025) progress.snap(0.025);
        trigSc.set(0.84);
        lastKey = '';
        progress.set(1);
        tickUpdater();
      } else {
        setSubOpen(false);
        elScale.set(1); elX.set(0); elY.set(0); elSx.set(1); elSy.set(1);
        trigger.style.pointerEvents = 'auto';
        // Exact Liquid Morph close: NO artificial outward explosion;
        // smooth curved horizontal-first retraction (back > up + 0.1) + crisp elastic trigger rebound on landing!
        closeLanded = false;
        progress.k = 86; progress.c = 12.8;
        trigSc.set(1.0);
        lastKey = '';
        progress.set(0);
      }
      platter.classList.toggle('open', next);
      wake();
    }

    window.addEventListener('scroll', () => { if (isOpen) syncPortalPosition(); }, ac ? { passive: true, signal: ac.signal } : { passive: true });
    window.addEventListener('resize', () => { if (isOpen) syncPortalPosition(); }, ac ? { passive: true, signal: ac.signal } : { passive: true });

    function updateHoverAt(clientX, clientY, markPressed = false) {
      const scope = subOpen ? subCard : inner;
      const targets = [...scope.querySelectorAll('.lg-menu-item, .lg-quick-btn, .lg-sub-head')];
      let hit = null;
      targets.forEach((el) => {
        const r = el.getBoundingClientRect();
        const over = clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom;
        el.classList.toggle('hovered', over);
        el.classList.toggle('pressed', over && markPressed);
        if (over) hit = el;
      });
      hoveredEl = hit;
    }

    const tickUpdater = () => {
      const p = clamp(progress.v, 0, 1.12), pc = clamp(p, 0, 1);
      const sp = clamp(subProg.v, 0, 1.03), spc = clamp(sp, 0, 1);
      if (!isOpen && pc <= 0.012 && pendingAction) { const act = pendingAction; pendingAction = null; act(); }

      const key = `${isOpen ? 1 : 0}|${subOpen ? 1 : 0}|${pc.toFixed(3)}|${spc.toFixed(3)}|${trigSc.v.toFixed(3)}|${trigY.v.toFixed(2)}|${elX.v.toFixed(1)}|${elY.v.toFixed(1)}|${elScale.v.toFixed(3)}`;
      if (key === lastKey) return;
      lastKey = key;

      if (!isOpen && !closeLanded && pc <= 0.16) {
        closeLanded = true;
        // Dropdown condenses into a visible Liquid Glass capsule around the text during rebound, then dissolves smoothly!
        if (isDrop) {
          clearTimeout(pillTid);
          trigger.classList.add('pill-rebound');
          setGlassActive(trigger, true);
          pillTid = setTimeout(() => {
            trigger.classList.remove('pill-rebound');
            setTimeout(() => { if (!trigger.classList.contains('pill-rebound')) setGlassActive(trigger, false); }, 320);
          }, 240);
        }
        // Lush, clearly visible closing rebound: larger vertical overshoot (±8.5px) + elastic scale bounce (0.78 -> ~1.18 -> 1.00)
        trigSc.snap(0.78);
        trigSc.set(1.0);
        trigSc.vel = 4.6;
        trigY.snap(openUp ? 8.5 : -8.5);
        trigY.set(0);
        trigY.vel = openUp ? -32 : 32;
        wake();
      }
      if (!isOpen && pc <= 0.012) {
        trigger.style.opacity = '1';
        trigger.style.pointerEvents = 'auto';
        trigger.style.transform = `translate3d(0, ${clamp(trigY.v, -12, 12).toFixed(2)}px, 0) scale(${clamp(trigSc.v, 0.72, 1.24).toFixed(4)})`;
        platter.style.visibility = 'hidden';
        mainCard.style.opacity = '0';
        mainCard.style.clipPath = 'none';
        mainCard.classList.remove('morphing');
        rimSvg.style.opacity = '0';
        subCard.style.visibility = 'hidden';
        subCard.style.pointerEvents = 'none';
        setGlassActive(mainCard, false);
        setGlassActive(subCard, false);
        return;
      }

      // Guarantee platter & Liquid Glass refraction stay attached on every active frame (fixes 120Hz/240Hz Frame-1 race)
      platter.style.visibility = 'visible';
      setGlassActive(mainCard, true);

      // Trigger smoothly shrinks & fades as droplet pulls out of it
      const trigFade = clamp(1 - pc * 2.2, 0, 1);
      trigger.style.opacity = trigFade.toFixed(3);
      trigger.style.transform = `scale(${(lerp(1, 0.78, pc) * trigSc.v).toFixed(4)})`;

      // 1. 1:1 Frame-by-Frame Asymmetric Liquid Metaball Animation
      //    Open  (d_026..d_033, p_026..p_030): droplet buds down-left from anchor A with concave neck,
      //          large circular/stadium radius morphing smoothly into 26px, content de-blurs & scales in.
      //    Close (d_058..d_067, p_068..p_077): content blurs & fades out FIRST (pc: 1.0 -> 0.58),
      //          trigger icon reappears EARLY inside top-right bulb A, empty liquid tail sucks back into A!
      // Pixel-measured Liquid Morph trajectory (p_068..p_077):
      // - Open:  drops down first (tY = easeOut(pc)), then expands across (tX = pc^1.55)
      // - Close: anchor right edge stays PINNED (swingMag=0!), width collapses FIRST (tX = pc^2.15),
      //          height stays tall then whips rapidly back into trigger (tY = pc^0.72) with vertical rebound!
      const tX = openingDir ? Math.pow(pc, 1.55) : Math.pow(pc, 2.15);
      const tY = openingDir ? easeOut(pc) : Math.pow(pc, 0.72);
      const curW = lerp(Math.max(44, anchorW * 0.96), fullW, tX);
      const curH = lerp(Math.max(44, anchorH * 1.06), fullH, tY);
      const hang = Math.sin(pc * Math.PI) * Math.pow(1 - pc * 0.25, 1.08);
      const dropMag = openingDir ? hang * Math.min(48, fullH * 0.18) : hang * Math.min(22, fullH * 0.08);
      const swingMag = openingDir ? hang * Math.min(20, fullW * 0.09) : 0;
      // Exact geometric mirror between upward & downward morph (zero tY^2 distortion!):
      // - Anchor on right: bx = (fullW - curW) - swingMag; Anchor on left: bx = swingMag
      // - Anchor at top (openUp=false): by = dropMag (expands DOWN, retracts UP into top anchor)
      // - Anchor at bottom (openUp=true): by = (fullH - curH) - dropMag (expands UP, retracts DOWN into bottom anchor!)
      const anchorRight = (anchorRelX + anchorW * 0.5) >= fullW * 0.5;
      const maxBx = Math.max(0, fullW - curW);
      const maxBy = Math.max(0, fullH - curH);
      const bx = clamp(anchorRight ? (maxBx - swingMag) : swingMag, 0, maxBx);
      const by = clamp(openUp ? (maxBy - dropMag) : dropMag, 0, maxBy);
      // Keep stadium/circular bulb shape longer during mid-flight (matches d_028..d_031 & p_071..p_075!)
      const maxR = Math.min(curW, curH) * 0.49;
      const curR = lerp(maxR, 26, Math.pow(pc, openingDir ? 1.25 : 0.95));

      const isMorphing = pc < 0.988;
      mainCard.classList.toggle('morphing', isMorphing);

      if (isMorphing) {
        const shapeA = { cx: anchorRelX + anchorW * 0.5, cy: anchorRelY + anchorH * 0.5, hw: anchorW * 0.5, hh: anchorH * 0.5, r: anchorR };
        const shapeB = { cx: bx + curW * 0.5, cy: by + curH * 0.5, hw: curW * 0.5, hh: curH * 0.5, r: Math.min(curR, maxR) };
        const neckK = openingDir
          ? lerp(28, 1.2, Math.pow(pc, 1.25))
          : lerp(26, 2.0, Math.pow(pc, 1.05));
        const pathD = buildMetaballPath(shapeA, shapeB, neckK);
        mainCard.style.clipPath = `path('${pathD}')`;
        rimPath.setAttribute('d', pathD);
        rimSvg.style.opacity = '1';
      } else {
        mainCard.style.clipPath = 'none';
        rimSvg.style.opacity = '0';
      }

      // Asymmetric trigger ghost:
      // - Opening: fades out briskly as droplet pulls away
      // - Closing: reappears EARLY inside top-right bulb A while liquid tail retracts (p_071..p_076, d_062..d_066!)
      const ghostOp = openingDir
        ? clamp(1 - pc * 2.1, 0, 1)
        : clamp((0.76 - pc) / 0.42, 0, 1);
      ghost.style.opacity = ghostOp.toFixed(3);
      ghost.style.transform = `scale(${lerp(1, openingDir ? 0.78 : 0.88, pc).toFixed(3)})`;

      const overSc = p > 1 ? 1 + (p - 1) * 0.32 : 1;
      const cardTx = elX.v;
      const cardTy = elY.v;
      const cardSx = elScale.v * elSx.v * overSc;
      const cardSy = elScale.v * elSy.v * overSc;

      mainCard.style.opacity = (spc > 0.008 ? lerp(1.0, 0.84, spc) : clamp(pc * 3.4, 0, 1)).toFixed(3);
      mainCard.style.transform = `translate3d(${cardTx.toFixed(2)}px, ${cardTy.toFixed(2)}px, 0) scale(${cardSx.toFixed(4)}, ${cardSy.toFixed(4)})`;

      // Asymmetric menu content reveal/retract:
      // - Opening: emerges scaled & blurred, crisping smoothly into place
      // - Closing: blurs & fades out FIRST (pc: 1.0 -> 0.56), leaving pure empty liquid glass tail!
      const cOp = openingDir
        ? clamp((pc - 0.14) / 0.68, 0, 1)
        : clamp((pc - 0.52) / 0.44, 0, 1);
      const cBlur = openingDir
        ? (pc < 0.92 ? (1 - pc) * 7.2 : 0)
        : (pc < 0.98 ? clamp((1 - pc) * 16.5, 0, 9.0) : 0);
      inner.style.transform = isMorphing
        ? `translate3d(${bx.toFixed(1)}px, ${by.toFixed(1)}px, 0) scale(${(curW / fullW).toFixed(4)}, ${(curH / fullH).toFixed(4)})`
        : 'none';
      inner.style.opacity = cOp.toFixed(3);
      inner.style.filter = cBlur > 0.15 ? `blur(${cBlur.toFixed(1)}px)` : 'none';

      // 2. 1:1 液态融球 Submenu (sibling of mainCard inside un-composited portal -> REAL Liquid Glass!)
      if (subOpen || spc > 0.008) {
        setGlassActive(subCard, true);
        mainCard.style.boxShadow = `0 12px 32px rgba(0,0,0,${(0.36 * (1 - spc * 0.65)).toFixed(3)}), inset 0 1px 1px var(--lg-glass-rim)`;
        if (activeSubRowEl) activeSubRowEl.style.opacity = spc > 0.08 ? '0' : '1';

        const tW = easeOut(clamp(spc * 1.45, 0, 1));
        const curSubW = lerp(fullW, fullW + subExtraW, tW);
        const curSubH = lerp(subRowH, subFullH, sp);
        subCard.style.visibility = 'visible';
        subCard.style.pointerEvents = subOpen ? 'auto' : 'none';
        subCard.style.width = `${curSubW.toFixed(1)}px`;
        subCard.style.height = `${Math.max(subRowH, curSubH).toFixed(1)}px`;
        subCard.style.opacity = clamp(spc * 3.5, 0, 1).toFixed(3);
        subCard.style.transform = `translate3d(${cardTx.toFixed(2)}px, ${cardTy.toFixed(2)}px, 0) scale(${(elScale.v * elSx.v).toFixed(4)}, ${(elScale.v * elSy.v).toFixed(4)})`;

        const subList = subCard.querySelector('.lg-sub-list');
        if (subList) {
          subList.style.transform = spc < 0.99 ? `translate3d(0, ${lerp(-8, 0, spc).toFixed(1)}px, 0) scale(${lerp(0.94, 1, spc).toFixed(4)})` : 'none';
          subList.style.opacity = clamp((spc - 0.08) / 0.75, 0, 1).toFixed(3);
        }
        const headChev = subCard.querySelector('.lg-sub-head .lg-menu-chev');
        if (headChev) headChev.style.transform = `rotate(${(spc * 90).toFixed(1)}deg)`;
      } else {
        mainCard.style.boxShadow = '';
        if (activeSubRowEl) activeSubRowEl.style.opacity = '1';
        subCard.style.visibility = 'hidden';
        subCard.style.pointerEvents = 'none';
        setGlassActive(subCard, false);
      }
    };
    updaters.add(tickUpdater);

    trigger.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.stopPropagation(); e.preventDefault();
      if (!isOpen) {
        trigSc.set(0.86);
        setOpen(true);
        slideGesture = { startX: e.clientX, startY: e.clientY, downTime: performance.now(), moved: false, fromTrigger: true };
      } else {
        setOpen(false);
      }
    });
    mainCard.addEventListener('pointerdown', (e) => {
      if (!isOpen) return;
      e.stopPropagation();
      if (subOpen) { setSubOpen(false); return; }
      slideGesture = { startX: e.clientX, startY: e.clientY, downTime: performance.now(), moved: true, fromMenu: true };
      elScale.set(1.028); updateHoverAt(e.clientX, e.clientY, true); wake();
    });
    subCard.addEventListener('pointerdown', (e) => {
      if (!isOpen || !subOpen) return;
      e.stopPropagation();
      slideGesture = { startX: e.clientX, startY: e.clientY, downTime: performance.now(), moved: true, fromMenu: true };
      elScale.set(1.022); updateHoverAt(e.clientX, e.clientY, true); wake();
    });
    window.addEventListener('pointermove', (e) => {
      if (!slideGesture || !isOpen) return;
      const dist = Math.hypot(e.clientX - slideGesture.startX, e.clientY - slideGesture.startY);
      const threshold = slideGesture.fromTrigger ? 14 : 6;
      if (dist > threshold) slideGesture.moved = true;
      if (slideGesture.fromMenu || slideGesture.moved) {
        updateHoverAt(e.clientX, e.clientY, true);
      }
      const r = (subOpen ? subCard : mainCard).getBoundingClientRect();
      const overX = e.clientX < r.left ? e.clientX - r.left : (e.clientX > r.right ? e.clientX - r.right : 0);
      const overY = e.clientY < r.top ? e.clientY - r.top : (e.clientY > r.bottom ? e.clientY - r.bottom : 0);
      if (overX !== 0 || overY !== 0) {
        const pullX = Math.tanh(overX / 110) * 14, pullY = Math.tanh(overY / 110) * 14;
        elX.set(pullX); elY.set(pullY);
        elSx.set(1 + Math.abs(pullX) * 0.008 - Math.abs(pullY) * 0.004);
        elSy.set(1 + Math.abs(pullY) * 0.008 - Math.abs(pullX) * 0.004);
      } else { elX.set(0); elY.set(0); elSx.set(1); elSy.set(1); }
      wake();
    }, evOpts);
    window.addEventListener('pointerup', () => {
      if (!slideGesture) return;
      const g = slideGesture; slideGesture = null;
      elScale.set(1); elX.set(0); elY.set(0); elSx.set(1); elSy.set(1);
      const elapsed = performance.now() - g.downTime;
      // Jitter-proof opening: a quick tap on trigger ALWAYS leaves the menu open (metaball tap state machine)!
      const allowPick = g.fromMenu || (g.moved && elapsed > 150);
      if (hoveredEl && allowPick) {
        if (hoveredEl.dataset.subIdx !== undefined) {
          const pItem = items[Number(hoveredEl.dataset.subIdx)];
          setSubOpen(true, pItem, hoveredEl);
        } else if (hoveredEl.classList.contains('lg-sub-head')) {
          setSubOpen(false);
        } else if (hoveredEl.dataset.subChildIdx !== undefined) {
          const ci = Number(hoveredEl.dataset.subChildIdx);
          const child = activeSubChildren[ci];
          pendingAction = () => {
            if (isDrop) {
              selectedValue = child.value ?? child.label;
              const lbl = trigger.querySelector('.lg-drop-label');
              if (lbl) lbl.textContent = child.label;
              ghost.innerHTML = trigger.innerHTML;
              renderContent();
            }
            if (opts.onSubSelect) opts.onSubSelect(ci, child);
            else if (opts.onSelect) opts.onSelect(-1, child);
          };
          setOpen(false);
        } else if (hoveredEl.dataset.quickIdx !== undefined) {
          const qi = Number(hoveredEl.dataset.quickIdx);
          pendingAction = () => opts.onQuick && opts.onQuick(qi, opts.quickActions[qi]);
          setOpen(false);
        } else if (hoveredEl.dataset.itemIdx !== undefined) {
          const mi = Number(hoveredEl.dataset.itemIdx);
          const item = items[mi];
          pendingAction = () => {
            if (isDrop) {
              selectedValue = item.value ?? item.label;
              const lbl = trigger.querySelector('.lg-drop-label');
              if (lbl) lbl.textContent = item.label;
              ghost.innerHTML = trigger.innerHTML;
              renderContent();
            }
            if (opts.onSelect) opts.onSelect(mi, item);
          };
          setOpen(false);
        }
      }
      hoveredEl = null;
      platter.querySelectorAll('.hovered, .pressed').forEach((el) => { el.classList.remove('hovered'); el.classList.remove('pressed'); });
      wake();
    }, evOpts);
    document.addEventListener('pointerdown', (e) => {
      if (isOpen && !platter.contains(e.target) && !trigger.contains(e.target)) setOpen(false);
    }, evOpts);

    const controller = {
      setOpen, setSubOpen, isOpen: () => isOpen,
      setSelected: (val) => {
        selectedValue = val;
        const lbl = trigger.querySelector('.lg-drop-label');
        if (lbl) lbl.textContent = String(val);
        ghost.innerHTML = trigger.innerHTML;
        renderContent();
      },
    };
    const view = new View(anchor);
    Object.assign(view, controller);
    view.destroy = () => {
      clearTimeout(pillTid);
      openMenus.delete(controller);
      ac?.abort();
      updaters.delete(tickUpdater);
      progress.destroy(); subProg.destroy(); trigSc.destroy(); trigY.destroy();
      elScale.destroy(); elX.destroy(); elY.destroy(); elSx.destroy(); elSy.destroy();
      unapplyGlass(trigger);
      unapplyGlass(mainCard);
      unapplyGlass(subCard);
      platter.remove();
    };
    return view;
  }

  function GlassPicker(opts = {}) {
    const binding = isState(opts.binding) ? opts.binding : null;
    const initVal = binding ? binding.value : (opts.selectedValue || opts.label || '默认');
    const menu = GlassMenu({
      ...opts,
      variant: 'dropdown',
      label: initVal,
      selectedValue: initVal,
      onSelect: (idx, item) => { if (binding) binding.value = item.value ?? item.label; if (opts.onSelect) opts.onSelect(idx, item); },
      onSubSelect: (idx, item) => {
        if (binding) binding.value = item.value ?? item.label;
        if (opts.onSubSelect) opts.onSubSelect(idx, item);
        else if (opts.onSelect) opts.onSelect(-1, item);
      },
    });
    if (binding) binding.subscribe((v) => menu.setSelected(v));
    return menu;
  }

  function GlassTabBar(opts = {}) {
    ensureInit();
    const binding = isState(opts.binding) ? opts.binding : null;
    const tabs = opts.tabs || [
      { label: '仪表盘', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/></svg>' },
      { label: '探索', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 3v18M3 12h18"/></svg>' },
      { label: '配置', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="3" width="16" height="18" rx="3"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>' },
      { label: '工具', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1L7 17M17 7l2.1-2.1"/></svg>' },
    ];
    const hasMini = !!opts.miniPlayer;
    const mp = opts.miniPlayer || {};
    const bar = document.createElement('div'); bar.className = 'lg-dock-bar unified-glass' + (hasMini ? ' has-mini' : '');
    const miniHtml = hasMini ? `
      <div class="lg-mini-player">
        <div class="lg-mini-art">♫</div>
        <div class="lg-mini-meta">
          <div class="lg-mini-title">${mp.title || '给我你的爱'}</div>
          <div class="lg-mini-sub">${mp.subtitle || 'Tank Lu'}</div>
        </div>
        <button class="lg-mini-btn lg-mini-play" type="button" aria-label="播放/暂停">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>
        </button>
        <button class="lg-mini-btn lg-mini-next" type="button" aria-label="下一首">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><polygon points="4 5 14 12 4 19 4 5"/><polygon points="13 5 22 12 13 19 13 5"/></svg>
        </button>
      </div>` : '';
    bar.innerHTML = miniHtml + `
      <div class="lg-dock-fusion"></div>
      <svg class="lg-dock-fusion-svg" viewBox="0 0 414 60" preserveAspectRatio="none">
        <path class="lg-dock-fusion-path" fill="none" stroke="url(#lgMorphRimGrad)" stroke-width="1.25"/>
      </svg>
      <div class="lg-dock-left">
        <div class="lg-dock-grid">
          <div class="lg-dock-lens"></div>
          ${tabs.map((t, i) => `<div class="lg-dock-tab${i === 0 ? ' active' : ''}" data-tab="${i}">${t.icon}<span>${t.label}</span></div>`).join('')}
        </div>
        <div class="lg-dock-collapsed" title="返回导航栏"></div>
      </div>
      <div class="lg-dock-right" title="打开 iOS 26 液态玻璃搜索栏">
        <svg class="mag-ic" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.8-3.8"/></svg>
        <input type="text" placeholder="${opts.searchPlaceholder || 'Artists, Songs, Lyrics, and More'}" autocomplete="off" />
        <div class="lg-dock-tail">
          <button class="lg-dock-clear" type="button" aria-label="清除搜索"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg></button>
          <button class="lg-dock-mic" type="button" aria-label="语音输入"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 19v3"/></svg></button>
        </div>
      </div>`;

    const miniEl = bar.querySelector('.lg-mini-player');
    const leftShell = bar.querySelector('.lg-dock-left');
    const rightShell = bar.querySelector('.lg-dock-right');
    const fusionShell = bar.querySelector('.lg-dock-fusion');
    const fusionSvg = bar.querySelector('.lg-dock-fusion-svg');
    const fusionPath = bar.querySelector('.lg-dock-fusion-path');
    applyGlass(fusionShell, 'lgDockMerged', { fixed: true, initiallyHidden: false });
    const grid = bar.querySelector('.lg-dock-grid');
    const lens = bar.querySelector('.lg-dock-lens');
    const collapsed = bar.querySelector('.lg-dock-collapsed');
    const tabEls = [...grid.querySelectorAll('.lg-dock-tab')];
    const searchInput = rightShell.querySelector('input');
    const clearBtn = rightShell.querySelector('.lg-dock-clear');
    const micBtn = rightShell.querySelector('.lg-dock-mic');

    applyGlass(leftShell, 'lgDock', { fixed: true, initiallyHidden: true });
    applyGlass(rightShell, 'lgDockOrb', { fixed: true, initiallyHidden: true });

    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const evOpts = ac ? { signal: ac.signal } : undefined;
    let isMinimized = false, isPlaying = false, lastScrollY = typeof window !== 'undefined' ? window.scrollY : 0;
    if (miniEl) {
      // Exact 414x50 MiniPlayer filter -> ZERO 344px ghosting!
      applyGlass(miniEl, 'lgMiniFull', { fixed: true });
      const playBtn = miniEl.querySelector('.lg-mini-play');
      const nextBtn = miniEl.querySelector('.lg-mini-next');
      playBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        isPlaying = !isPlaying;
        playBtn.innerHTML = isPlaying
          ? '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="4" width="5" height="16" rx="1.2"/><rect x="14" y="4" width="5" height="16" rx="1.2"/></svg>'
          : '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>';
        if (mp.onPlayToggle) mp.onPlayToggle(isPlaying);
      });
      nextBtn.addEventListener('click', (e) => { e.stopPropagation(); if (mp.onNext) mp.onNext(); });
    }
    function setMinimized(min) {
      const next = !!min;
      if (isMinimized === next) return;
      isMinimized = next;
      bar.classList.toggle('minimized', next);
      if (miniEl) applyGlass(miniEl, next ? 'lgMiniCompact' : 'lgMiniFull', { fixed: true });
      if (!bar.classList.contains('search-mode')) {
        applyGlass(leftShell, next ? 'lgDockOrb' : 'lgDock', { fixed: true, initiallyHidden: !next });
      }
      lastKey = ''; wake();
    }
    if (opts.scrollMinimize && typeof window !== 'undefined') {
      window.addEventListener('scroll', () => {
        if (bar.classList.contains('search-mode')) return;
        const y = window.scrollY, dy = y - lastScrollY;
        lastScrollY = y;
        if (y < 36) setMinimized(false);
        else if (dy > 8 && y > 80) setMinimized(true);
        else if (dy < -12) setMinimized(false);
      }, ac ? { passive: true, signal: ac.signal } : { passive: true });
    }

    let sel = binding ? clamp(binding.value, 0, tabs.length - 1) : 0;
    let hoverIdx = sel;
    let down = false, lastX = 0, prevSign = 0, tapTimer = 0, impactFired = true, isFusing = false;
    let lastKey = '', lastLg = null;

    function syncCollapsed() { const svg = tabEls[sel]?.querySelector('svg'); collapsed.innerHTML = svg ? svg.outerHTML : ''; }
    syncCollapsed();

    const dxS = new Spring(0, 310, 21), liftS = new Spring(0, 340, 20);
    const jxS = new Spring(1, 290, 14), jyS = new Spring(1, 290, 14);
    const shiftS = new Spring(0, 250, 19), mergeS = new Spring(0, 240, 22);

    const dockTick = () => {
      const lift = clamp(liftS.v, 0, 1.18);
      const speedX = Math.abs(dxS.vel);
      // 1:1 iOS 26 WeChat/Music dock lens deformation (230f04d0.mp4):
      // - Stationary press (f_033..f_037): plump water-drop bulge protruding above & below bar (sx ~1.22, sy ~1.48)
      // - Fast horizontal drag (f_045..f_048): dramatic horizontal elongation (sx -> ~1.54) + vertical squash (sy -> ~1.06)
      // - Deceleration / reversal (f_039, f_053): juicy horizontal compression + vertical bulge jiggle!
      // Normal press/slow drag stays clean & compact (1.16x); dramatic stretch/squash triggers ONLY on high-speed swipe!
      const fastFactor = Math.pow(clamp((speedX - 240) / 1050, 0, 1), 1.35);
      if (!impactFired && Math.abs(dxS.t - dxS.v) < 12 && speedX > 280) {
        impactFired = true;
        const imp = clamp((speedX - 220) / 620, 0.4, 1.45);
        jxS.vel -= 3.4 * imp; jyS.vel += 3.6 * imp;
      }
      const sc = lerp(1.0, 1.16, clamp(lift, 0, 1.08));
      const sx = clamp(sc * jxS.v + fastFactor * 0.40, 0.80, 1.56);
      const sy = clamp(sc * jyS.v - fastFactor * 0.24, 0.84, 1.36);
      const lgActive = down || lift > 0.04 || speedX > 14 || Math.abs(jxS.v - 1) > 0.016 || Math.abs(jyS.v - 1) > 0.016;
      const inSearch = bar.classList.contains('search-mode');
      const barShift = (inSearch || isMinimized) ? 0 : clamp(shiftS.v, -8, 11);

      const k = `${dxS.v.toFixed(1)}|${sx.toFixed(3)}|${sy.toFixed(3)}|${barShift.toFixed(2)}|${mergeS.v.toFixed(3)}|${lgActive ? 1 : 0}`;
      if (k === lastKey) return; lastKey = k;

      lens.style.transform = `translate3d(${dxS.v.toFixed(2)}px, 0, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;
      leftShell.style.transform = `translate3d(${barShift.toFixed(2)}px, 0, 0)`;

      // Single permanent unified glass surface -> ZERO layer swaps, ZERO material mutation when sticking/separating!
      const useUnified = !inSearch && !isMinimized;
      if (useUnified) {
        const mVal = clamp(mergeS.v, 0, 1);
        const effShift = clamp(barShift + mVal * 5.2, -8, 10.5);
        const orbShift = -mVal * 3.2;
        leftShell.style.transform = `translate3d(${effShift.toFixed(2)}px, 0, 0)`;
        rightShell.style.transform = `translate3d(${orbShift.toFixed(2)}px, 0, 0)`;
        const dPath = buildDockFusionPath(effShift, 344, 384 + orbShift, 30, mVal * 26);
        fusionShell.style.visibility = 'visible';
        fusionShell.style.opacity = '1';
        fusionShell.style.clipPath = `path('${dPath}')`;
        fusionPath.setAttribute('d', dPath);
        fusionSvg.style.opacity = '1';
        setGlassActive(fusionShell, true);
        setGlassActive(leftShell, false);
        setGlassActive(rightShell, false);
      } else {
        leftShell.style.transform = 'translate3d(0, 0, 0)';
        rightShell.style.transform = 'translate3d(0, 0, 0)';
        fusionShell.style.visibility = 'hidden';
        fusionSvg.style.opacity = '0';
        setGlassActive(fusionShell, false);
        setGlassActive(leftShell, true);
        setGlassActive(rightShell, true);
      }

      if (lgActive !== lastLg) {
        lastLg = lgActive;
        if (lgActive) {
          if (supportsSvgBackdrop) { ensureFilterReady('lgDockLens'); lens.style.backdropFilter = 'url(#lgDockLens)'; lens.style.webkitBackdropFilter = 'url(#lgDockLens)'; }
          else lens.style.backdropFilter = 'blur(4px) saturate(1.8)';
          lens.style.background = 'rgba(255,255,255,0.03)';
          lens.style.border = '1px solid rgba(255,255,255,0.28)';
          lens.style.boxShadow = '0 10px 24px rgba(0,0,0,0.24), inset 0 1px 1.5px rgba(255,255,255,0.55), inset 0 -1px 2px rgba(0,0,0,0.16)';
        } else {
          lens.style.backdropFilter = 'none'; lens.style.webkitBackdropFilter = 'none';
          lens.style.background = document.body.classList.contains('light') ? 'rgba(0,0,0,0.065)' : 'rgba(255,255,255,0.12)';
          lens.style.border = '1px solid transparent'; lens.style.boxShadow = 'none';
        }
      }
    };
    updaters.add(dockTick);

    function commitTab(nextIdx) {
      const target = clamp(nextIdx, 0, tabs.length - 1);
      if (target !== sel) {
        sel = target;
        tabEls.forEach((t, i) => t.classList.toggle('active', i === sel));
        syncCollapsed();
        if (binding) binding.value = sel;
        if (opts.onSelect) opts.onSelect(sel, tabs[sel]);
      }
    }
    function updateFromX(clientX, isDrag) {
      const r = grid.getBoundingClientRect(), innerW = r.width - 8, cellW = innerW / tabs.length;
      const idx = clamp(Math.floor((clientX - r.left - 4) / cellW), 0, tabs.length - 1);
      if (idx !== hoverIdx) {
        const jump = idx - hoverIdx;
        hoverIdx = idx;
        impactFired = false;
        if (Math.abs(jump) >= 1) shiftS.vel += jump * 58;
      }
      // During drag, move the Liquid Glass lens smoothly WITHOUT switching active page or accent highlight!
      dxS.set(isDrag ? clamp(clientX - r.left - 4 - cellW / 2, 0, innerW - cellW) : hoverIdx * cellW);
    }

    function syncSearchTail() {
      const hasVal = searchInput.value.length > 0;
      clearBtn.classList.toggle('visible', hasVal);
      micBtn.classList.toggle('hidden', hasVal);
    }
    function setSearchMode(open) {
      bar.classList.toggle('search-mode', open);
      shiftS.set(0); mergeS.set(0);
      applyGlass(rightShell, open ? 'lgDockSearch' : 'lgDockOrb', { fixed: true, initiallyHidden: !open && !isMinimized });
      applyGlass(leftShell, (open || isMinimized) ? 'lgDockOrb' : 'lgDock', { fixed: true, initiallyHidden: !open && !isMinimized });
      lastKey = '';
      if (open) { syncCollapsed(); syncSearchTail(); setTimeout(() => searchInput.focus(), 160); }
      else searchInput.blur();
      wake();
    }

    leftShell.addEventListener('pointerdown', (e) => {
      if (bar.classList.contains('search-mode')) { e.stopPropagation(); setSearchMode(false); return; }
      if (isMinimized) { e.stopPropagation(); setMinimized(false); return; }
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault(); clearTimeout(tapTimer);
      down = true; liftS.set(1); lastX = e.clientX; pressStartX = e.clientX; pressStartY = e.clientY; prevSign = 0;
      closeDockCtx();
      try { leftShell.setPointerCapture(e.pointerId); } catch (_) {}
      updateFromX(e.clientX, false);
      clearTimeout(ctxTimer);
      ctxTimer = setTimeout(() => { if (down) openDockCtx(hoverIdx); }, 380);
      wake();
    });
    leftShell.addEventListener('pointermove', (e) => {
      if (!down) return;
      if (Math.hypot(e.clientX - pressStartX, e.clientY - pressStartY) > 10) clearTimeout(ctxTimer);
      const dx = e.clientX - lastX; lastX = e.clientX;
      // Slide right -> immediately fuse with Search Orb; slide left -> smoothly pull apart & separate!
      if (dx > 0.8) mergeS.set(1);
      else if (dx < -1.2) mergeS.set(0);
      const absDx = Math.abs(dx);
      if (absDx > 2) shiftS.set(clamp(dx * 0.55, -7, 10.5));
      const sign = dx > 3 ? 1 : (dx < -3 ? -1 : 0);
      if (sign !== 0 && prevSign !== 0 && sign !== prevSign && absDx > 4) { jxS.vel -= 2.4; jyS.vel += 2.4; }
      if (sign !== 0) prevSign = sign;
      const fastDrag = Math.pow(clamp((absDx - 9) / 28, 0, 1), 1.3) * 0.28;
      jxS.set(1 + fastDrag); jyS.set(1 - fastDrag * 0.72);
      updateFromX(e.clientX, true); wake();
    });
    // iOS 26 Long-Press Floating Dock Context Options Popover
    const ctxEl = document.createElement('div');
    ctxEl.className = 'lg-dock-ctx';
    document.body.appendChild(ctxEl);
    applyGlass(ctxEl, 'lgDockCtx', { fixed: true, initiallyHidden: true });
    let ctxOpen = false, ctxTabIdx = -1, ctxTimer = 0, pressStartX = 0, pressStartY = 0;
    const ctxProg = new Spring(0, 320, 24);
    let lastCtxKey = '';

    function closeDockCtx() {
      if (!ctxOpen) return;
      ctxOpen = false;
      ctxEl.classList.remove('open');
      ctxProg.set(0);
      wake();
    }
    function openDockCtx(tabIdx) {
      const tabObj = tabs[tabIdx];
      if (!tabObj) return;
      const acts = tabObj.longPressActions;
      if (!Array.isArray(acts) || acts.length === 0) return;
      ctxTabIdx = tabIdx;
      ctxEl.innerHTML = '';
      acts.forEach((a, i) => {
        if (a.dividerBefore) { const d = document.createElement('div'); d.className = 'lg-menu-sep'; ctxEl.appendChild(d); }
        const row = document.createElement('div');
        row.className = 'lg-menu-item' + (a.danger ? ' danger' : '');
        row.dataset.ctxIdx = String(i);
        row.innerHTML = `${renderIcon(a.icon)}<span>${a.label}</span>`;
        row.addEventListener('click', (ev) => {
          ev.stopPropagation();
          closeDockCtx();
          if (opts.onTabAction) opts.onTabAction(tabIdx, a);
        });
        ctxEl.appendChild(row);
      });
      const br = leftShell.getBoundingClientRect();
      const cellW = (br.width - 8) / tabs.length;
      const tabCenterX = br.left + 4 + (tabIdx + 0.5) * cellW;
      const left = clamp(tabCenterX - 107, 12, window.innerWidth - 226);
      const bottom = Math.max(88, window.innerHeight - br.top + 12);
      ctxEl.style.left = `${Math.round(left)}px`;
      ctxEl.style.bottom = `${Math.round(bottom)}px`;
      ctxEl.style.visibility = 'visible';
      ctxEl.classList.add('open');
      setGlassActive(ctxEl, true);
      ctxOpen = true;
      if (ctxProg.v < 0.04) ctxProg.v = 0.04;
      ctxProg.set(1);
      // Immediately spring the Liquid Glass lens BACK to the currently committed tab (sel) without switching pages!
      hoverIdx = sel;
      dxS.set(sel * cellW);
      shiftS.set(0);
      liftS.set(0);
      jxS.set(1); jyS.set(1);
      jxS.vel += 1.6; jyS.vel += 1.6;
      wake();
    }
    const ctxTick = () => {
      const p = clamp(ctxProg.v, 0, 1.08), pc = clamp(p, 0, 1);
      const ck = `${ctxOpen ? 1 : 0}|${pc.toFixed(3)}`;
      if (ck === lastCtxKey) return;
      lastCtxKey = ck;
      if (!ctxOpen && pc <= 0.015) {
        ctxEl.style.visibility = 'hidden';
        ctxEl.style.opacity = '0';
        setGlassActive(ctxEl, false);
        return;
      }
      ctxEl.style.visibility = 'visible';
      setGlassActive(ctxEl, true);
      const scVal = lerp(0.66, 1.0, p);
      const ty = lerp(18, 0, pc);
      ctxEl.style.opacity = clamp(pc * 2.2, 0, 1).toFixed(3);
      ctxEl.style.transform = `translate3d(0, ${ty.toFixed(1)}px, 0) scale(${scVal.toFixed(4)})`;
    };
    updaters.add(ctxTick);
    document.addEventListener('pointerdown', (e) => {
      if (ctxOpen && !ctxEl.contains(e.target) && !leftShell.contains(e.target)) closeDockCtx();
    }, evOpts);

    const relDock = (ev) => {
      clearTimeout(ctxTimer);
      if (!down) return;
      down = false;
      const cancelled = ev && (ev.type === 'pointercancel' || ev.type === 'lostpointercapture');
      if (!cancelled && !ctxOpen) commitTab(hoverIdx);
      else hoverIdx = sel;
      const cellW = (grid.clientWidth - 8) / tabs.length;
      dxS.set(sel * cellW); shiftS.set(0); mergeS.set(0);
      tapTimer = setTimeout(() => { liftS.set(0); jxS.set(1); jyS.set(1); wake(); }, 150);
      wake();
    };
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((ev) => leftShell.addEventListener(ev, relDock));
    rightShell.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!bar.classList.contains('search-mode')) setSearchMode(true);
      else searchInput.focus();
    });
    clearBtn.addEventListener('click', (e) => { e.stopPropagation(); searchInput.value = ''; syncSearchTail(); searchInput.focus(); });
    micBtn.addEventListener('click', (e) => { e.stopPropagation(); if (opts.onVoice) opts.onVoice(); });
    searchInput.addEventListener('input', () => { syncSearchTail(); if (opts.onSearch) opts.onSearch(searchInput.value); });
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') setSearchMode(false);
      else if (e.key === 'Enter' && opts.onSearchSubmit) opts.onSearchSubmit(searchInput.value);
    });
    searchInput.addEventListener('click', (e) => e.stopPropagation());
    syncSearchTail();
    wake();

    const view = new View(bar);
    view.setSearchMode = setSearchMode;
    view.setMinimized = setMinimized;
    view.isMinimized = () => isMinimized;
    view.setMiniPlayerVisible = (vis) => {
      if (!miniEl) return;
      const show = !!vis;
      miniEl.style.display = show ? '' : 'none';
      bar.classList.toggle('has-mini', show);
      setGlassActive(miniEl, show);
      wake();
    };
    view.setSelected = (idx) => {
      const target = clamp(idx, 0, tabs.length - 1);
      sel = target;
      hoverIdx = target;
      tabEls.forEach((t, i) => t.classList.toggle('active', i === sel));
      syncCollapsed();
      const cellW = ((grid.clientWidth || 344) - 8) / tabs.length;
      dxS.set(sel * cellW);
      wake();
    };
    view.resetThemeCache = () => { lastLg = null; lastCtxKey = ''; lastKey = ''; wake(); };
    view.destroy = () => {
      clearTimeout(tapTimer);
      clearTimeout(ctxTimer);
      ac?.abort();
      updaters.delete(dockTick);
      updaters.delete(ctxTick);
      dxS.destroy(); liftS.destroy(); jxS.destroy(); jyS.destroy(); shiftS.destroy(); mergeS.destroy(); ctxProg.destroy();
      unapplyGlass(leftShell);
      unapplyGlass(rightShell);
      unapplyGlass(fusionShell);
      unapplyGlass(ctxEl);
      if (miniEl) unapplyGlass(miniEl);
      ctxEl.remove();
    };
    return view;
  }

  function mount(target, rootView) {
    ensureInit();
    const host = typeof target === 'string' ? document.querySelector(target) : target;
    if (host && rootView) appendChildView(host, rootView);
    return rootView;
  }

  /* ============================================================================
     iPadOS 26 Floating Liquid Glass Tab Bar (Pure Floating Pill + Q-Bounce Lens)
     ============================================================================ */
  function GlassPadTabBar(opts = {}) {
    ensureInit();
    const binding = isState(opts.binding) ? opts.binding : null;
    const tabs = opts.tabs || [
      { label: '今天' },
      { label: '探索' },
      { label: '资料库' },
      { label: '广播' },
      { label: '搜索' },
    ];

    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const evOpts = ac ? { signal: ac.signal } : undefined;
    const stage = document.createElement('div'); stage.className = 'lg-pad-stage' + ((opts.bare || opts.hideBody) ? ' bare' : '');
    const topBar = document.createElement('div'); topBar.className = 'lg-pad-top';
    const pill = document.createElement('div'); pill.className = 'lg-pad-pill';
    applyGlass(pill, 'lgPadPill');
    const lens = document.createElement('div'); lens.className = 'lg-pad-lens';
    pill.appendChild(lens);

    const body = document.createElement('div'); body.className = 'lg-pad-body';
    const bodyTitle = document.createElement('div');
    bodyTitle.style.cssText = 'font-family:var(--lg-sf-display);font-size:22px;font-weight:700;margin-bottom:6px;';
    const bodyDesc = document.createElement('div');
    bodyDesc.style.cssText = 'font-size:13.5px;color:var(--lg-sub);line-height:1.55;max-width:520px;margin:0 auto;';
    body.append(bodyTitle, bodyDesc);

    let sel = binding ? clamp(binding.value, 0, tabs.length - 1) : 0;
    let hoverIdx = sel, down = false, lastX = 0, prevSign = 0, tapTimer = 0, impactFired = true;
    const tabEls = [];
    const lxS = new Spring(0, 340, 22), lwS = new Spring(72, 340, 22);
    const liftS = new Spring(0, 380, 22), jxS = new Spring(1, 340, 16), jyS = new Spring(1, 340, 16);
    let lastK = '', lastLg = null;

    function syncBody() {
      const t = tabs[sel];
      bodyTitle.textContent = t.label;
      bodyDesc.textContent = t.description || `当前处于 iPadOS 26「${t.label}」视图。按住并左右拖动上方液态玻璃悬浮标签栏，可体验与 iOS 26 底栏同款的 Q 弹透镜滑行与松手切换效果。`;
    }
    function targetMetrics(idx) {
      const el = tabEls[idx];
      if (!el) return { x: 0, w: 48 };
      const padLeft = parseFloat(getComputedStyle(pill).paddingLeft) || 4;
      return { x: el.offsetLeft - padLeft, w: Math.max(36, el.offsetWidth) };
    }
    function commitTab(idx) {
      const next = clamp(idx, 0, tabs.length - 1);
      if (next !== sel) {
        sel = next;
        tabEls.forEach((el, i) => el.classList.toggle('active', i === sel));
        syncBody();
        if (binding) binding.value = sel;
        if (opts.onSelect) opts.onSelect(sel, tabs[sel]);
      }
      const m = targetMetrics(sel);
      lxS.set(m.x); lwS.set(m.w);
      wake();
    }

    tabs.forEach((t, i) => {
      const te = document.createElement('div');
      te.className = 'lg-pad-tab' + (i === sel ? ' active' : '');
      te.textContent = t.label;
      pill.appendChild(te); tabEls.push(te);
    });
    const unsubBind = binding ? binding.subscribe((v) => { if (v !== sel) commitTab(v); }) : null;

    function idxFromX(clientX) {
      let best = 0, bestDist = 1e9;
      tabEls.forEach((el, i) => {
        const r = el.getBoundingClientRect();
        const d = Math.abs(clientX - (r.left + r.width * 0.5));
        if (d < bestDist) { bestDist = d; best = i; }
      });
      return best;
    }

    pill.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault(); clearTimeout(tapTimer);
      down = true; liftS.set(1); lastX = e.clientX; prevSign = 0;
      try { pill.setPointerCapture(e.pointerId); } catch (_) {}
      hoverIdx = idxFromX(e.clientX);
      const m = targetMetrics(hoverIdx);
      lxS.set(m.x); lwS.set(m.w);
      wake();
    });
    pill.addEventListener('pointermove', (e) => {
      if (!down) return;
      const dx = e.clientX - lastX; lastX = e.clientX;
      const absDx = Math.abs(dx);
      const sign = dx > 3 ? 1 : (dx < -3 ? -1 : 0);
      if (sign !== 0 && prevSign !== 0 && sign !== prevSign && absDx > 4) { jxS.vel -= 2.4; jyS.vel += 2.4; }
      if (sign !== 0) prevSign = sign;
      const fastDrag = clamp((absDx - 4) / 36, 0, 0.16);
      jxS.set(1 + fastDrag); jyS.set(1 - fastDrag * 0.72);
      const nextH = idxFromX(e.clientX);
      if (nextH !== hoverIdx) { hoverIdx = nextH; impactFired = false; }
      const pr = pill.getBoundingClientRect();
      const m = targetMetrics(hoverIdx);
      const padLeft = parseFloat(getComputedStyle(pill).paddingLeft) || 4;
      lxS.set(clamp(e.clientX - pr.left - padLeft - m.w * 0.5, 0, Math.max(0, pr.width - padLeft * 2 - m.w)));
      lwS.set(m.w);
      wake();
    });
    const relPad = (ev) => {
      if (!down) return;
      down = false;
      const cancelled = ev && (ev.type === 'pointercancel' || ev.type === 'lostpointercapture');
      if (!cancelled) commitTab(hoverIdx);
      else { hoverIdx = sel; const m = targetMetrics(sel); lxS.set(m.x); lwS.set(m.w); }
      tapTimer = setTimeout(() => { liftS.set(0); jxS.set(1); jyS.set(1); wake(); }, 150);
      wake();
    };
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((ev) => pill.addEventListener(ev, relPad, evOpts));

    const padTick = () => {
      const lift = clamp(liftS.v, 0, 1.18);
      const speedX = Math.abs(lxS.vel);
      const fastFactor = Math.pow(clamp((speedX - 240) / 1050, 0, 1), 1.35);
      if (!impactFired && Math.abs(lxS.t - lxS.v) < 12 && speedX > 280) {
        impactFired = true;
        const imp = clamp((speedX - 220) / 620, 0.4, 1.40);
        jxS.vel -= 3.2 * imp; jyS.vel += 3.4 * imp;
      }
      const sc = lerp(1.0, 1.16, clamp(lift, 0, 1.08));
      const sx = clamp(sc * jxS.v + fastFactor * 0.38, 0.80, 1.52);
      const sy = clamp(sc * jyS.v - fastFactor * 0.22, 0.84, 1.34);
      const lgActive = down || lift > 0.04 || speedX > 14 || Math.abs(jxS.v - 1) > 0.016 || Math.abs(jyS.v - 1) > 0.016;
      const k = `${lxS.v.toFixed(1)}|${lwS.v.toFixed(1)}|${sx.toFixed(3)}|${sy.toFixed(3)}|${lgActive ? 1 : 0}`;
      if (k === lastK) return; lastK = k;
      lens.style.transform = `translate3d(${lxS.v.toFixed(1)}px, 0, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;
      lens.style.width = `${lwS.v.toFixed(1)}px`;
      if (lgActive !== lastLg) {
        lastLg = lgActive;
        if (lgActive) {
          if (supportsSvgBackdrop) { ensureFilterReady('lgPadLens'); lens.style.backdropFilter = 'url(#lgPadLens)'; lens.style.webkitBackdropFilter = 'url(#lgPadLens)'; }
          else lens.style.backdropFilter = 'blur(4px) saturate(1.8)';
          lens.style.background = 'rgba(255,255,255,0.04)';
          lens.style.border = '1px solid rgba(255,255,255,0.32)';
          lens.style.boxShadow = '0 10px 24px rgba(0,0,0,0.24), inset 0 1px 1.5px rgba(255,255,255,0.58)';
        } else {
          lens.style.backdropFilter = 'none'; lens.style.webkitBackdropFilter = 'none';
          lens.style.background = document.body.classList.contains('light') ? 'rgba(0,0,0,0.065)' : 'rgba(255,255,255,0.14)';
          lens.style.border = '1px solid transparent'; lens.style.boxShadow = 'none';
        }
      }
    };
    updaters.add(padTick);

    topBar.appendChild(pill);
    stage.append(topBar, body);
    syncBody();
    requestAnimationFrame(() => { const m = targetMetrics(sel); lxS.snap(m.x); lwS.snap(m.w); wake(); });

    const view = new View(stage);
    view.setSelected = (idx) => commitTab(idx);
    view.resetThemeCache = () => { lastLg = null; lastK = ''; wake(); };
    view.destroy = () => {
      clearTimeout(tapTimer);
      ac?.abort();
      unsubBind?.();
      updaters.delete(padTick);
      lxS.destroy(); lwS.destroy(); liftS.destroy(); jxS.destroy(); jyS.destroy();
      unapplyGlass(pill);
    };
    return view;
  }

  /* ============================================================================
     iOS 26 In-Place Liquid Glass Alert Dialog (showAlert / GlassAlert)
     ============================================================================ */
  function GlassAlert(opts = {}) {
    ensureInit();
    const portal = document.createElement('div'); portal.className = 'lg-alert-portal';
    const backdrop = document.createElement('div'); backdrop.className = 'lg-alert-backdrop';
    const card = document.createElement('div'); card.className = 'lg-alert-card';
    applyGlass(card, 'lgAlert', { fixed: true, initiallyHidden: true });

    const titleEl = document.createElement('h3'); titleEl.className = 'lg-alert-title';
    titleEl.textContent = opts.title || '提示';
    const msgEl = document.createElement('p'); msgEl.className = 'lg-alert-msg';
    msgEl.textContent = opts.message || '';
    if (!opts.message) msgEl.style.display = 'none';

    const acts = opts.actions && opts.actions.length ? opts.actions : [
      { label: '取消', role: 'cancel' },
      { label: '确认', role: 'primary' },
    ];
    const actRow = document.createElement('div');
    actRow.className = 'lg-alert-actions' + (acts.length > 2 ? ' vertical' : '');

    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const evOpts = ac ? { signal: ac.signal } : undefined;
    let isOpen = false, closing = false;
    const prog = new Spring(0, 340, 27);
    let lastKey = '';

    function close() {
      if (!isOpen) return;
      isOpen = false;
      closing = true;
      portal.classList.remove('open');
      prog.k = 300; prog.c = 32; // Crisp, non-bouncing smooth fade-out (1.00 -> 0.94)
      prog.set(0);
      wake();
    }
    function open() {
      isOpen = true;
      closing = false;
      portal.classList.add('open');
      portal.style.visibility = 'visible';
      setGlassActive(card, true);
      prog.k = 340; prog.c = 27; // Classic iOS zoom-down pop-in (1.14 -> 1.00)
      prog.snap(0.01);
      prog.set(1);
      wake();
    }

    acts.forEach((a) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lg-alert-btn' + (a.role === 'primary' ? ' primary' : a.role === 'destructive' ? ' destructive' : '');
      btn.textContent = a.label;
      btn.addEventListener('click', () => {
        close();
        if (a.onPress) a.onPress(); else if (a.onClick) a.onClick();
      });
      actRow.appendChild(btn);
    });

    const frost = document.createElement('div');
    frost.className = 'lg-alert-frost';
    frost.append(titleEl, msgEl, actRow);
    card.appendChild(frost);
    portal.append(backdrop, card);
    document.body.appendChild(portal);

    if (opts.dismissOnBackdrop !== false) backdrop.addEventListener('click', close, evOpts);
    window.addEventListener('keydown', (e) => { if (isOpen && e.key === 'Escape') close(); }, evOpts);

    const alertTick = () => {
      const p = clamp(prog.v, 0, 1.06), pc = clamp(p, 0, 1);
      const k = `${isOpen ? 1 : 0}|${closing ? 1 : 0}|${pc.toFixed(3)}`;
      if (k === lastKey) return; lastKey = k;
      if (!isOpen && pc <= 0.015) {
        portal.style.visibility = 'hidden';
        card.style.opacity = '0';
        setGlassActive(card, false);
        return;
      }
      portal.style.visibility = 'visible';
      setGlassActive(card, true);
      // Native iOS Alert: Pop-in zooms DOWN smoothly (1.14 -> 1.00); Dismiss fades out cleanly in place (1.00 -> 0.94)
      const scVal = closing ? lerp(0.94, 1.0, pc) : lerp(1.14, 1.0, p);
      const opVal = closing ? pc : clamp(pc * 1.85, 0, 1);
      card.style.opacity = opVal.toFixed(3);
      card.style.transform = `translate3d(0, 0, 0) scale(${scVal.toFixed(4)})`;
    };
    updaters.add(alertTick);

    const destroy = () => {
      ac?.abort();
      updaters.delete(alertTick);
      prog.destroy();
      unapplyGlass(card);
      portal.remove();
    };
    return { open, close, destroy, el: portal };
  }

  function showAlert(opts = {}) {
    const dlg = GlassAlert(opts);
    dlg.open(opts.anchor || null);
    return {
      close: () => {
        dlg.close();
        setTimeout(() => { try { dlg.destroy(); } catch (_) {} }, 500);
      },
    };
  }


  /* =========================================================================
   *  11. Apple Music iOS 26/27 Lyric Tools: GlassKaraokeButton & GlassTranslateButton
   * ========================================================================= */
  function GlassKaraokeButton(opts = {}) {
    ensureInit();
    // Pre-warm both filters upfront so first toggle never stalls!
    ensureFilterReady('lgLyricOrb');
    ensureFilterReady('lgKaraokePill');

    const collapsedH = opts.size || 46;
    const expandedH = opts.expandedHeight || Math.round(collapsedH * 2.13);
    const minFillRatio = clamp(opts.minFillRatio ?? 0.88, 0.2, 1.0);
    const minFillPx = collapsedH * minFillRatio;
    const iconSize = Math.round((collapsedH * 0.56) / 2) * 2; // 26px at 46px (matches Apple Music 50% visible ratio)
    const bindingActive = isState(opts.activeBinding) ? opts.activeBinding : null;
    const bindingVocal = isState(opts.vocalBinding) ? opts.vocalBinding : null;

    const root = document.createElement('div');
    root.className = 'lg-karaoke-btn';
    root.setAttribute('role', 'slider');
    root.setAttribute('aria-label', opts.ariaLabel || 'Karaoke Vocal Control');
    root.style.width = `${collapsedH}px`;
    root.style.height = `${collapsedH}px`;

    const fill = document.createElement('div');
    fill.className = 'lg-karaoke-fill';
    const iconWrap = document.createElement('div');
    iconWrap.className = 'lg-karaoke-icon';
    iconWrap.style.width = '100%';
    iconWrap.style.height = `${collapsedH}px`;
    const fallbackIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="5"/></svg>`;
    iconWrap.innerHTML = opts.iconSvg || opts.icon || fallbackIcon;
    const svgEl = iconWrap.querySelector('svg');
    if (svgEl) { svgEl.style.width = `${iconSize}px`; svgEl.style.height = `${iconSize}px`; svgEl.style.display = 'block'; }
    root.append(fill, iconWrap);

    let active = bindingActive ? !!bindingActive.value : !!opts.active;
    let vocal = clamp(bindingVocal ? Number(bindingVocal.value) : (opts.vocalLevel ?? 0.0), 0, 1);

    applyGlass(root, active ? 'lgKaraokePill' : 'lgLyricOrb', { fixed: !!opts.fixed });

    // Bouncy elastic jelly springs (restored)
    const expS = new Spring(active ? 1 : 0, 360, 24);
    const fillS = new Spring(active ? vocal : 0, 420, 30);
    const pressS = new Spring(1, 520, 26);
    const stretchS = new Spring(1, 380, 22);
    let lastKey = '';
    let dragging = false, moved = false, startY = 0, startVocal = vocal, pid = -1;

    function syncVisualState(emit = false) {
      root.classList.toggle('active', active);
      root.setAttribute('role', active ? 'slider' : 'button');
      if (active) {
        root.setAttribute('aria-orientation', 'vertical');
        root.setAttribute('aria-valuemin', '0');
        root.setAttribute('aria-valuemax', '100');
        root.setAttribute('aria-valuenow', String(Math.round(vocal * 100)));
      } else {
        root.removeAttribute('aria-orientation');
        root.removeAttribute('aria-valuemin');
        root.removeAttribute('aria-valuemax');
        root.removeAttribute('aria-valuenow');
      }
      root.setAttribute('aria-pressed', active ? 'true' : 'false');
      applyGlass(root, active ? 'lgKaraokePill' : 'lgLyricOrb', { fixed: !!opts.fixed });
      expS.set(active ? 1 : 0);
      fillS.set(active ? vocal : 0);
      root.classList.remove('sparkling');
      void root.offsetWidth;
      root.classList.add('sparkling');
      wake();
      if (emit) {
        if (bindingActive) bindingActive.value = active;
        if (opts.onToggle) opts.onToggle(active, vocal);
      }
    }

    const tickUpdater = () => {
      const e = clamp(expS.v, 0, 1.08);
      const ec = clamp(e, 0, 1);
      const fv = clamp(fillS.v, 0, 1);
      const sc = clamp(pressS.v, 0.84, 1.08);
      const stY = clamp(stretchS.v, 0.92, 1.08);
      const k = `${e.toFixed(4)}|${fv.toFixed(4)}|${sc.toFixed(4)}|${stY.toFixed(4)}|${active ? 1 : 0}`;
      if (k === lastKey) return;
      lastKey = k;
      const curH = lerp(collapsedH, expandedH, Math.max(0, e));
      root.style.height = `${curH.toFixed(2)}px`;
      // Elastic jelly horizontal squash on vertical expansion/collapse
      const velSq = 1 + clamp((expS.vel || 0) * -0.008, -0.07, 0.07);
      const sx = sc * velSq * (1 / Math.sqrt(stY));
      const sy = sc * stY;
      root.style.transform = `translate3d(0,0,0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;
      const fillH = lerp(minFillPx, curH, fv);
      fill.style.height = `${fillH.toFixed(2)}px`;
      fill.style.opacity = clamp(ec * 1.35, 0, 1).toFixed(3);
      iconWrap.style.height = `${lerp(collapsedH, minFillPx, ec).toFixed(2)}px`;
      const rC = Math.round(lerp(255, 110, ec));
      const gC = Math.round(lerp(255, 107, ec));
      const bC = Math.round(lerp(255, 104, ec));
      iconWrap.style.color = `rgb(${rC}, ${gC}, ${bC})`;
    };
    updaters.add(tickUpdater);

    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const evOpts = ac ? { signal: ac.signal } : undefined;

    root.addEventListener('contextmenu', (ev) => {
      if (!active) return;
      ev.preventDefault();
      active = false;
      syncVisualState(true);
    }, evOpts);

    root.addEventListener('pointerdown', (ev) => {
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      ev.preventDefault();
      dragging = true; moved = false; startY = ev.clientY; startVocal = vocal; pid = ev.pointerId;
      pressS.set(0.92);
      try { root.setPointerCapture(ev.pointerId); } catch (_) {}
      wake();
    }, evOpts);

    root.addEventListener('pointermove', (ev) => {
      if (!dragging) return;
      const dy = startY - ev.clientY;
      if (!active) {
        if (dy > 14) {
          moved = true;
          active = true;
          syncVisualState(true);
        }
        return;
      }
      if (Math.abs(dy) > 5) moved = true;
      if (!moved) return;
      const range = Math.max(24, expandedH - minFillPx);
      const raw = startVocal + dy / range;
      const clamped = clamp(raw, 0, 1);
      if (raw > 1) stretchS.set(1 + clamp((raw - 1) * 0.12, 0, 0.05));
      else if (raw < 0) stretchS.set(1 - clamp((-raw) * 0.10, 0, 0.04));
      else stretchS.set(1);
      if (Math.abs(clamped - vocal) > 0.002) {
        vocal = clamped;
        fillS.snap(vocal);
        root.setAttribute('aria-valuenow', String(Math.round(vocal * 100)));
        if (bindingVocal) bindingVocal.value = vocal;
        if (opts.onVocalChange) opts.onVocalChange(vocal);
      }
      wake();
    }, evOpts);

    const release = (cancel = false) => {
      if (!dragging) return;
      dragging = false;
      if (pid >= 0) { try { root.releasePointerCapture(pid); } catch (_) {} pid = -1; }
      pressS.set(1);
      stretchS.set(1);
      if (!cancel && !moved) {
        active = !active;
        syncVisualState(true);
      } else {
        wake();
      }
    };
    root.addEventListener('pointerup', () => release(false), evOpts);
    root.addEventListener('pointercancel', () => release(true), evOpts);
    root.addEventListener('lostpointercapture', () => release(true), evOpts);

    const unsubA = bindingActive ? bindingActive.subscribe((v) => {
      const next = !!v;
      if (next !== active) { active = next; syncVisualState(false); }
    }) : null;
    const unsubV = bindingVocal ? bindingVocal.subscribe((v) => {
      const next = clamp(Number(v), 0, 1);
      if (Math.abs(next - vocal) > 0.002) {
        vocal = next;
        if (active) { fillS.set(vocal); wake(); }
      }
    }) : null;

    syncVisualState(false);
    const view = new View(root);
    view.setActive = (v) => { active = !!v; syncVisualState(false); return view; };
    view.getActive = () => active;
    view.setVocalLevel = (v) => { vocal = clamp(Number(v), 0, 1); if (active) fillS.set(vocal); wake(); return view; };
    view.getVocalLevel = () => vocal;
    view.destroy = () => {
      ac?.abort();
      unsubA?.(); unsubV?.();
      updaters.delete(tickUpdater);
      expS.destroy(); fillS.destroy(); pressS.destroy(); stretchS.destroy();
      unapplyGlass(root);
    };
    return view;
  }

  function GlassTranslateButton(opts = {}) {
    ensureInit();
    ensureFilterReady('lgLyricOrb');
    const size = opts.size || 46;
    const binding = isState(opts.binding) ? opts.binding : null;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'lg-translate-btn';
    btn.setAttribute('aria-label', opts.ariaLabel || 'Translate Lyrics');
    btn.style.width = `${size}px`;
    btn.style.height = `${size}px`;

    // Even integer iconSize guarantees exact pixel-identical centering between inactive SVG and active mask cutout!
    const iconSize = Math.round((size * 0.74) / 2) * 2; // 34px at 46px -> exact 6px margin on all 4 sides
    const fallbackSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="12" r="5"/></svg>`;
    const rawSvg = opts.iconSvg || (!opts.icon ? fallbackSvg : '');
    const maskUri = opts.iconMaskUri || (rawSvg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(rawSvg.replace(/currentColor/g, '#ffffff'))}` : '');

    // Active state knockout disc: pure white circle with glyph punched out transparent revealing the real background!
    const activeDisc = document.createElement('span');
    activeDisc.className = 'lg-translate-active-disc';
    if (maskUri) {
      const maskImg = `linear-gradient(#fff, #fff), url("${maskUri}")`;
      activeDisc.style.webkitMaskImage = maskImg;
      activeDisc.style.maskImage = maskImg;
      activeDisc.style.webkitMaskPosition = 'center, center';
      activeDisc.style.maskPosition = 'center, center';
      activeDisc.style.webkitMaskSize = `100% 100%, ${iconSize}px ${iconSize}px`;
      activeDisc.style.maskSize = `100% 100%, ${iconSize}px ${iconSize}px`;
      activeDisc.style.webkitMaskRepeat = 'no-repeat, no-repeat';
      activeDisc.style.maskRepeat = 'no-repeat, no-repeat';
      activeDisc.style.webkitMaskComposite = 'xor';
      activeDisc.style.maskComposite = 'exclude';
    }
    btn.appendChild(activeDisc);

    const iconEl = document.createElement('span');
    iconEl.className = 'lg-translate-icon';
    iconEl.innerHTML = opts.icon || rawSvg;
    const svgNode = iconEl.querySelector('svg');
    if (svgNode) { svgNode.style.width = `${iconSize}px`; svgNode.style.height = `${iconSize}px`; svgNode.style.display = 'block'; }
    btn.appendChild(iconEl);

    let active = binding ? !!binding.value : !!opts.active;
    applyGlass(btn, 'lgLyricOrb', { fixed: !!opts.fixed, initiallyHidden: active });

    // Stationary instant state switch: zero scale/bounce animation and zero icon shift
    function syncState(emit = false) {
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      setGlassActive(btn, !active);
      btn.style.backgroundColor = active ? 'transparent' : 'rgba(255, 255, 255, 0.12)';
      activeDisc.style.opacity = active ? '1' : '0';
      iconEl.style.opacity = active ? '0' : '1';
      if (emit) {
        if (binding) binding.value = active;
        if (opts.onChange) opts.onChange(active);
        if (opts.onToggle) opts.onToggle(active);
      }
    }

    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const evOpts = ac ? { signal: ac.signal } : undefined;
    btn.addEventListener('click', () => {
      active = !active;
      syncState(true);
    }, evOpts);

    const unsub = binding ? binding.subscribe((v) => {
      const next = !!v;
      if (next !== active) { active = next; syncState(false); }
    }) : null;

    syncState(false);
    const view = new View(btn);
    view.setActive = (v) => { active = !!v; syncState(false); return view; };
    view.getActive = () => active;
    view.destroy = () => {
      ac?.abort();
      unsub?.();
      unapplyGlass(btn);
    };
    return view;
  }

  /* =========================================================================
   *  12. iOS 26/27 Liquid Glass Volume / Karaoke Capsule Slider (GlassVolumeSlider)
   *  - Adjustable thickness, length, orientation (vertical/horizontal), label, icon, hideIcon
   *  - Authentic iOS 26/27 rubber-band overscroll stretch (anchor-flipped volume-preserving squash)
   *  - Touch-active plump swell + 4-stage reactive Apple speaker / rotating sun / karaoke icon
   * ========================================================================= */
  function buildVolumeIconSvg(level) {
    const w1 = level > 0.02 ? 'opacity="1"' : 'opacity="0"';
    const w2 = level >= 0.34 ? 'opacity="1"' : 'opacity="0.18"';
    const w3 = level >= 0.68 ? 'opacity="1"' : 'opacity="0.18"';
    const slash = level <= 0.02 ? '<path d="M16 9l5 6m0-6l-5 6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>' : '';
    return `<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M4.5 9.5H8L12.6 5.6C13.2 5.1 14 5.5 14 6.3V17.7C14 18.5 13.2 18.9 12.6 18.4L8 14.5H4.5C3.7 14.5 3 13.8 3 13V11C3 10.2 3.7 9.5 4.5 9.5Z" fill="currentColor"/>
      ${level > 0.02 ? `<path ${w1} d="M16.2 9.4C17.1 10.2 17.6 11.1 17.6 12C17.6 12.9 17.1 13.8 16.2 14.6" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>
      <path ${w2} d="M18.4 7.3C19.8 8.6 20.6 10.2 20.6 12C20.6 13.8 19.8 15.4 18.4 16.7" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>
      <path ${w3} d="M20.6 5.2C22.5 7 23.5 9.4 23.5 12C23.5 14.6 22.5 17 20.6 18.8" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>` : slash}
    </svg>`;
  }

  function buildBrightnessIconSvg(level) {
    const deg = (level * 60).toFixed(1);
    return `<svg viewBox="0 0 24 24" fill="none" style="transform:rotate(${deg}deg);transition:transform 0.12s ease-out">
      <circle cx="12" cy="12" r="4.2" fill="currentColor"/>
      <g stroke="currentColor" stroke-width="2" stroke-linecap="round">
        <line x1="12" y1="2.8" x2="12" y2="5.1"/><line x1="12" y1="18.9" x2="12" y2="21.2"/>
        <line x1="2.8" y1="12" x2="5.1" y2="12"/><line x1="18.9" y1="12" x2="21.2" y2="12"/>
        <line x1="5.5" y1="5.5" x2="7.1" y2="7.1"/><line x1="16.9" y1="16.9" x2="18.5" y2="18.5"/>
        <line x1="18.5" y1="5.5" x2="16.9" y2="7.1"/><line x1="7.1" y1="16.9" x2="5.5" y2="18.5"/>
      </g>
    </svg>`;
  }


  function GlassVolumeSlider(opts = {}) {
    ensureInit();
    const binding = isState(opts.binding) ? opts.binding : null;
    let orientation = opts.orientation === 'horizontal' ? 'horizontal' : 'vertical';
    let thickness = clamp(Number(opts.thickness ?? opts.width ?? 56), 22, 96);
    let slimThickness = clamp(Number(opts.slimThickness ?? 12), 8, 22);
    let length = clamp(Number(opts.length ?? opts.height ?? 160), 72, 320);
    let radius = opts.radius != null ? Number(opts.radius) : Math.round(thickness * 0.5);
    let showIcon = opts.hideIcon === true ? false : (opts.showIcon !== false);
    let iconMode = opts.icon ?? 'volume';
    let customIconSize = opts.iconSize ? Number(opts.iconSize) : 0;
    let value = clamp(binding ? Number(binding.value) : Number(opts.value ?? 0.64), 0, 1);
    let expanded = opts.expanded !== false; // true = full capsule, false = iOS slim collapsed bar
    let visible = opts.visible !== false;   // true = popped out, false = retracted/hidden HUD

    const host = document.createElement('div');
    host.className = `lg-vol-host ${orientation === 'horizontal' ? 'horizontal' : 'vertical'}`;
    const root = document.createElement('div');
    root.className = `lg-vol-slider ${orientation === 'horizontal' ? 'horizontal' : 'vertical'}`;
    root.setAttribute('role', 'slider');
    root.setAttribute('tabindex', '0');
    root.setAttribute('aria-label', opts.ariaLabel || 'Volume');
    root.setAttribute('aria-orientation', orientation);
    root.setAttribute('aria-valuemin', '0');
    root.setAttribute('aria-valuemax', '100');
    root.setAttribute('aria-valuenow', String(Math.round(value * 100)));

    const fill = document.createElement('div');
    fill.className = 'lg-vol-fill';

    const content = document.createElement('div');
    content.className = 'lg-vol-content';

    const iconWrap = document.createElement('div');
    iconWrap.className = 'lg-vol-icon';

    content.appendChild(iconWrap);
    root.append(fill, content);
    host.appendChild(root);

    const valS = new Spring(value, 460, 32);
    const plumpS = new Spring(1, 440, 26);
    const stretchS = new Spring(1, 360, 22);
    const expS = new Spring(expanded ? 1 : 0, 380, 26);  // iOS 26/27 slim <-> expanded capsule spring
    const visS = new Spring(visible ? 1 : 0, 340, 25);   // iOS 26/27 HUD pop-out <-> retract spring
    let stretchAnchor = 0; // +1 = stretched past 100%, -1 = stretched past 0%, 0 = neutral
    let dragging = false, startCoord = 0, startVal = value, lastBucket = -1, lastKey = '';
    let glassSyncTid = 0;

    function syncGlassFilter() {
      clearTimeout(glassSyncTid);
      glassSyncTid = setTimeout(() => {
        if (!expanded || !visible) {
          clearExactGlass(root);
          return;
        }
        const curThick = thickness;
        const r = opts.radius != null ? radius : Math.round(curThick * 0.5);
        applyExactGlass(root, 'volCap', {
          maxRadius: r,
          rimStyle: opts.rimStyle || 'vertical',
          blur: opts.blur ?? 14,
          sat: opts.sat ?? 1.9,
          specOp: opts.specOp ?? 1.15,
          refr: opts.refr ?? 1.85,
          fixed: opts.fixed !== false,
        });
      }, 240);
    }

    function applyStaticAttrs() {
      host.className = `lg-vol-host ${orientation === 'horizontal' ? 'horizontal' : 'vertical'}`;
      host.style.width = `${orientation === 'vertical' ? thickness : length}px`;
      host.style.height = `${orientation === 'vertical' ? length : thickness}px`;
      root.className = `lg-vol-slider ${orientation === 'horizontal' ? 'horizontal' : 'vertical'}${dragging ? ' dragging' : ''}${!expanded ? ' collapsed' : ''}`;
      root.setAttribute('aria-orientation', orientation);
      const icSz = customIconSize > 0 ? customIconSize : Math.round(clamp(thickness * 0.48, 16, 34));
      iconWrap.style.width = `${icSz}px`;
      iconWrap.style.height = `${icSz}px`;
      iconWrap.style.display = showIcon ? 'inline-flex' : 'none';
      syncGlassFilter();
    }

    function renderIconContent(v) {
      if (!showIcon) return;
      if (iconMode === 'volume') {
        const b = v <= 0.02 ? 0 : v < 0.34 ? 1 : v < 0.68 ? 2 : 3;
        if (b !== lastBucket) {
          lastBucket = b;
          iconWrap.innerHTML = buildVolumeIconSvg(v);
          iconWrap.classList.remove('pop');
          void iconWrap.offsetWidth;
          iconWrap.classList.add('pop');
        }
      } else if (iconMode === 'brightness') {
        iconWrap.innerHTML = buildBrightnessIconSvg(v);
      } else {
        if (lastBucket !== 100) { lastBucket = 100; iconWrap.innerHTML = renderIcon(String(iconMode)); }
      }
    }

    const tickUpdater = () => {
      const v = clamp(valS.v, 0, 1);
      const pl = clamp(plumpS.v, 0.94, 1.09);
      const st = clamp(stretchS.v, 0.92, 1.14);
      const ex = clamp(expS.v, 0, 1.06);
      const exC = clamp(ex, 0, 1);
      const vi = clamp(visS.v, 0, 1.06);
      const viC = clamp(vi, 0, 1);
      const k = `${v.toFixed(4)}|${pl.toFixed(4)}|${st.toFixed(4)}|${ex.toFixed(4)}|${vi.toFixed(4)}|${stretchAnchor}|${orientation}|${showIcon?1:0}|${thickness}|${length}`;
      if (k === lastKey) return;
      lastKey = k;

      const curThick = lerp(slimThickness, thickness, Math.max(0, ex));
      const curLen = lerp(length * 0.88, length, Math.max(0, exC));
      const w = orientation === 'vertical' ? curThick : curLen;
      const h = orientation === 'vertical' ? curLen : curThick;
      const r = opts.radius != null ? Math.min(radius, Math.min(w, h) * 0.5) : Math.min(w, h) * 0.5;
      root.style.width = `${w.toFixed(2)}px`;
      root.style.height = `${h.toFixed(2)}px`;
      root.style.borderRadius = `${r.toFixed(2)}px`;

      // iOS 26/27 HUD edge pop-in / retract slide + fade + scale
      const hudScale = lerp(0.76, 1.0, Math.max(0, vi));
      const hudSlide = lerp(-26, 0, Math.max(0, vi));
      root.style.opacity = clamp(viC * 1.15, 0, 1).toFixed(3);
      root.style.pointerEvents = viC > 0.15 ? 'auto' : 'none';

      const pct = (v * 100).toFixed(2);
      if (orientation === 'vertical') {
        fill.style.width = '100%';
        fill.style.height = `${pct}%`;
        const sx = pl * hudScale / Math.sqrt(st);
        const sy = pl * hudScale * st;
        root.style.transformOrigin = stretchAnchor > 0 ? 'left bottom' : stretchAnchor < 0 ? 'left top' : 'left center';
        root.style.transform = `translate3d(${hudSlide.toFixed(2)}px, 0, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;
      } else {
        fill.style.height = '100%';
        fill.style.width = `${pct}%`;
        const sx = pl * hudScale * st;
        const sy = pl * hudScale / Math.sqrt(st);
        root.style.transformOrigin = stretchAnchor > 0 ? 'left top' : stretchAnchor < 0 ? 'right top' : 'left top';
        root.style.transform = `translate3d(0, ${hudSlide.toFixed(2)}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;
      }

      // Icon stays anchored at bottom (vertical) / left (horizontal) and fades cleanly when collapsed to slim bar
      const iconOp = clamp((exC - 0.35) / 0.65, 0, 1);
      const iconSc = lerp(0.55, 1.0, iconOp);
      iconWrap.style.opacity = iconOp.toFixed(3);
      iconWrap.style.transform = `scale(${iconSc.toFixed(3)})`;
      iconWrap.style.color = v >= 0.22 ? 'var(--lg-vol-active-ink, #2c2520)' : '#ffffff';
      renderIconContent(v);
    };
    updaters.add(tickUpdater);

    function setValueInternal(next, emit = false) {
      value = clamp(Number(next), 0, 1);
      root.setAttribute('aria-valuenow', String(Math.round(value * 100)));
      valS.set(value);
      wake();
      if (emit) {
        if (binding) binding.value = value;
        if (opts.onChange) opts.onChange(value);
      }
    }

    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const evOpts = ac ? { signal: ac.signal } : undefined;

    root.addEventListener('pointerdown', (ev) => {
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      ev.preventDefault();
      // Tapping a collapsed slim iOS volume bar pops it open immediately!
      if (!expanded) {
        expanded = true;
        expS.set(1);
        applyStaticAttrs();
      }
      dragging = true;
      root.classList.add('dragging');
      startCoord = orientation === 'vertical' ? ev.clientY : ev.clientX;
      startVal = value;
      plumpS.set(1.045);
      stretchAnchor = 0;
      stretchS.set(1);
      try { root.setPointerCapture(ev.pointerId); } catch (_) {}
      if (opts.tapToSeek !== false) {
        const rect = root.getBoundingClientRect();
        if (orientation === 'vertical' && rect.height > 0) {
          const tapped = clamp(1 - (ev.clientY - rect.top) / rect.height, 0, 1);
          startVal = tapped;
          setValueInternal(tapped, true);
        } else if (orientation === 'horizontal' && rect.width > 0) {
          const tapped = clamp((ev.clientX - rect.left) / rect.width, 0, 1);
          startVal = tapped;
          setValueInternal(tapped, true);
        }
      }
      wake();
    }, evOpts);

    root.addEventListener('pointermove', (ev) => {
      if (!dragging) return;
      const rect = root.getBoundingClientRect();
      const span = Math.max(36, orientation === 'vertical' ? rect.height : rect.width);
      const delta = orientation === 'vertical' ? (startCoord - ev.clientY) : (ev.clientX - startCoord);
      const raw = startVal + delta / span;
      if (raw > 1) {
        const over = raw - 1;
        stretchAnchor = 1;
        stretchS.set(1 + Math.min(0.12, over * 0.24));
      } else if (raw < 0) {
        const over = -raw;
        stretchAnchor = -1;
        stretchS.set(1 + Math.min(0.12, over * 0.24));
      } else {
        stretchAnchor = 0;
        stretchS.set(1);
      }
      const clamped = clamp(raw, 0, 1);
      if (Math.abs(clamped - value) > 0.001) setValueInternal(clamped, true);
      else wake();
    }, evOpts);

    const endDrag = (ev) => {
      if (!dragging) return;
      dragging = false;
      root.classList.remove('dragging');
      plumpS.set(1);
      stretchS.set(1);
      stretchAnchor = 0;
      try { if (ev && root.hasPointerCapture?.(ev.pointerId)) root.releasePointerCapture(ev.pointerId); } catch (_) {}
      wake();
    };
    root.addEventListener('pointerup', endDrag, evOpts);
    root.addEventListener('pointercancel', endDrag, evOpts);

    root.addEventListener('keydown', (ev) => {
      const step = ev.shiftKey ? 0.1 : 0.05;
      if (ev.key === 'ArrowUp' || ev.key === 'ArrowRight') { ev.preventDefault(); setValueInternal(value + step, true); }
      else if (ev.key === 'ArrowDown' || ev.key === 'ArrowLeft') { ev.preventDefault(); setValueInternal(value - step, true); }
    }, evOpts);

    const unsub = binding ? binding.subscribe((v) => {
      const next = clamp(Number(v), 0, 1);
      if (Math.abs(next - value) > 0.001) setValueInternal(next, false);
    }) : null;

    applyStaticAttrs();
    renderIconContent(value);
    wake();

    const view = new View(host);
    view.sliderEl = root;
    view.setValue = (v) => { setValueInternal(v, false); return view; };
    view.getValue = () => value;
    view.setThickness = (px) => { thickness = clamp(Number(px), 22, 96); applyStaticAttrs(); lastKey = ''; wake(); return view; };
    view.setLength = (px) => { length = clamp(Number(px), 72, 320); applyStaticAttrs(); lastKey = ''; wake(); return view; };
    view.setOrientation = (dir) => { orientation = dir === 'horizontal' ? 'horizontal' : 'vertical'; applyStaticAttrs(); lastKey = ''; wake(); return view; };
    view.setShowIcon = (flag) => { showIcon = !!flag; lastBucket = -1; applyStaticAttrs(); lastKey = ''; wake(); return view; };
    view.setHideIcon = (flag) => view.setShowIcon(!flag);
    view.setIcon = (ic) => { iconMode = ic; lastBucket = -1; renderIconContent(value); lastKey = ''; wake(); return view; };
    view.setExpanded = (flag) => {
      expanded = !!flag;
      expS.set(expanded ? 1 : 0);
      applyStaticAttrs();
      lastKey = '';
      wake();
      return view;
    };
    view.getExpanded = () => expanded;
    view.toggleExpanded = () => view.setExpanded(!expanded);
    view.setVisible = (flag) => {
      visible = !!flag;
      visS.set(visible ? 1 : 0);
      syncGlassFilter();
      lastKey = '';
      wake();
      return view;
    };
    view.getVisible = () => visible;
    view.show = () => view.setVisible(true);
    view.hide = () => view.setVisible(false);
    view.destroy = () => {
      clearTimeout(glassSyncTid);
      ac?.abort();
      unsub?.();
      updaters.delete(tickUpdater);
      valS.destroy(); plumpS.destroy(); stretchS.destroy(); expS.destroy(); visS.destroy();
      clearExactGlass(root);
    };
    return view;
  }

  function setAnimating(flag) {
    if (typeof document === 'undefined') return;
    if (flag) document.documentElement.dataset.lgAnimating = 'true';
    else delete document.documentElement.dataset.lgAnimating;
  }

  function bindGlass(el, filterId = 'lgRow', opts = {}) {
    if (!el) return () => {};
    applyGlass(el, filterId, opts);
    setGlassActive(el, true);
    return () => { unapplyGlass(el); };
  }

  /* =========================================================================
   * Merged from SPlayer-Next (feat/lyrics-manager-dev):
   * - applyExactGlass / clearExactGlass (4px-bucketed LRU SVG filters + polar vertical rim)
   * - openContextMenuAt (viewport coordinate transient Liquid Glass menu + long-text marquee)
   * ========================================================================= */
  const MAX_EXACT_FILTERS = 32;
  const exactFilterKeys = new Set();

  function applyExactGlass(el, prefix = 'el', opts = {}) {
    if (!el) return;
    ensureInit();
    const rect = el.getBoundingClientRect();
    const rawW = el.offsetWidth || rect.width;
    const rawH = el.offsetHeight || rect.height;
    if (rawW < 8 || rawH < 8) return;

    const w = Math.max(8, Math.round(rawW / 4) * 4);
    const h = Math.max(8, Math.round(rawH / 4) * 4);
    const r = Math.min(
      Math.round(Math.min(w, h) * 0.5),
      opts.maxRadius ?? Math.round(Math.min(w, h) * 0.5)
    );
    const rimStyle = opts.rimStyle ?? 'default';
    const blurVal = opts.blur ?? 0;
    const tier = opts.tier ?? (blurVal > 0 ? 'fixed' : 'regular');
    const rimMode = rimStyle === 'vertical' ? 'vertical' : (opts.rimMode ?? 'adaptive');
    const rimAngle = opts.rimAngle ?? 60;
    const rimBrightness = opts.rimBrightness ?? 1.0;
    const specOp = opts.specOp ?? (rimStyle === 'vertical' ? 0.96 : 0.36);
    const refr = opts.refr ?? (rimStyle === 'vertical' ? 1.9 : 1.15);

    const suffix = (blurVal > 0 || tier !== 'regular' || rimMode !== 'adaptive' || rimAngle !== 60 || rimBrightness !== 1.0)
      ? `_b${blurVal}_t${tier}_rm${rimMode}_ra${rimAngle}_rb${Math.round(rimBrightness * 100)}_s${Math.round(specOp * 100)}`
      : '';
    const filterId = `lgExact_${prefix}_${w}x${h}_r${r}${suffix}`;

    if (!exactFilterKeys.has(filterId)) {
      if (exactFilterKeys.size >= MAX_EXACT_FILTERS) {
        const oldest = exactFilterKeys.values().next().value;
        if (oldest) {
          exactFilterKeys.delete(oldest);
          document.getElementById(oldest)?.remove();
          delete filters[oldest];
        }
      }
      registerFilter(filterId, {
        w, h, r,
        bezel: opts.bezel ?? Math.min(18, Math.max(8, Math.round(Math.min(w, h) * 0.3))),
        thick: opts.thick ?? 84,
        ior: opts.ior ?? 1.52,
        blur: blurVal,
        tier,
        sat: opts.sat ?? 3.4,
        specOp,
        refr,
        rimBoost: opts.rimBoost ?? 1.12,
        rimMode,
        rimAngle,
        rimBrightness,
      });
      exactFilterKeys.add(filterId);
    }
    if (el.dataset.lgExactFilter === filterId) return;
    el.dataset.lgExactFilter = filterId;
    applyGlass(el, filterId, { fixed: opts.fixed ?? false });
    setGlassActive(el, true);
  }

  function clearExactGlass(el) {
    if (!el) return;
    delete el.dataset.lgExactFilter;
    unapplyGlass(el);
    setGlassActive(el, false);
    el.style.backdropFilter = '';
    el.style.setProperty('-webkit-backdrop-filter', '');
  }

  const MAX_CTX_MENU_WIDTH = 268;
  let activeTransientCtxClose = null;

  function applyContextMenuMarquee(platterEl) {
    if (!platterEl) return;
    const targets = platterEl.querySelectorAll('.lg-ctx-menu-header .truncate, .lg-menu-item > span:last-of-type');
    targets.forEach((el) => {
      if (el.dataset.lgMarqueeApplied === '1') return;
      if (el.querySelector('svg, img, .lg-ctx-marquee-track')) return;
      const overflow = Math.ceil(el.scrollWidth - el.clientWidth);
      if (overflow <= 2) return;
      const rawText = el.textContent ?? '';
      if (!rawText.trim()) return;
      el.dataset.lgMarqueeApplied = '1';
      el.classList.remove('truncate');
      el.classList.add('lg-ctx-marquee-host');
      const track = document.createElement('span');
      track.className = 'lg-ctx-marquee-track';
      track.textContent = rawText;
      const travel = overflow + 14;
      const durationSec = Math.max(4, Number((travel / 24).toFixed(2)));
      el.style.setProperty('--lg-marquee-dx', `-${travel}px`);
      el.style.setProperty('--lg-marquee-dur', `${durationSec}s`);
      el.replaceChildren(track);
    });
  }

  function openContextMenuAt(x, y, opts = {}) {
    ensureInit();
    activeTransientCtxClose?.();
    activeTransientCtxClose = null;

    const anchorHost = document.createElement('div');
    anchorHost.className = 'lg-ctx-anchor-host';
    anchorHost.style.cssText = `position:fixed;left:${Math.round(x)}px;top:${Math.round(y)}px;width:2px;height:2px;z-index:10050;pointer-events:none;`;
    document.body.appendChild(anchorHost);

    const maxW = opts.maxWidth ?? MAX_CTX_MENU_WIDTH;
    const menuWidth = Math.min(maxW, opts.width ?? 224);
    const items = Array.isArray(opts.items) ? opts.items : [];
    const defaultAlign = x + menuWidth + 12 <= window.innerWidth ? 'left' : 'right';
    const maxEstH = Math.max(120, Math.min(640, window.innerHeight - 36));
    const estHeight = Math.min(maxEstH, items.length * 46 + (opts.headerHtml ? 64 : 16));
    const defaultPreferUp = y >= estHeight + 16;

    const before = new Set(Array.from(document.body.querySelectorAll('.lg-menu-portal')));
    const flatItems = items.flatMap((it) => [it, ...(it.children || [])]);
    const view = GlassMenu({
      label: ' ',
      align: opts.align ?? defaultAlign,
      preferUp: opts.preferUp ?? defaultPreferUp,
      width: menuWidth,
      items,
      onSelect: (_idx, item) => {
        const target = flatItems.find((it) => it.value === item.value) || item;
        if (target && !target.disabled && opts.onSelect) opts.onSelect(target);
      },
      onSubSelect: (_idx, item) => {
        const subChildren = items.flatMap((it) => it.children || []);
        const target = subChildren.find((it) => it.value === item.value) || item;
        if (target && !target.disabled && opts.onSelect) opts.onSelect(target);
      },
    });
    mount(anchorHost, view);
    const after = Array.from(document.body.querySelectorAll('.lg-menu-portal'));
    const platterEl = after.find((el) => !before.has(el)) || after[after.length - 1] || null;

    const triggerEl = view.el.querySelector('.lg-yzrt-mini');
    if (triggerEl) {
      unapplyGlass(triggerEl);
      triggerEl.replaceChildren();
      triggerEl.style.cssText = 'width:2px;height:2px;padding:0;opacity:0;visibility:hidden;pointer-events:none;border:0;background:transparent;box-shadow:none;';
    }
    if (platterEl) {
      platterEl.classList.add('lg-ctx-portal');
      platterEl.style.setProperty('--lg-ctx-max-w', `${maxW}px`);
      const ghostEl = platterEl.querySelector('.lg-bulb-ghost');
      if (ghostEl) { ghostEl.replaceChildren(); ghostEl.style.display = 'none'; }
      const innerEl = platterEl.querySelector('.lg-menu-inner');
      if (innerEl && opts.headerHtml && opts.headerHtml.trim()) {
        const headerWrap = document.createElement('div');
        headerWrap.className = 'lg-ctx-menu-header';
        headerWrap.innerHTML = opts.headerHtml;
        innerEl.prepend(headerWrap);
      }
    }

    let cleaned = false;
    let disposeTimer = 0;
    let observer = null;
    let rafOpen = 0;

    const cleanupNow = () => {
      if (cleaned) return;
      cleaned = true;
      if (rafOpen) cancelAnimationFrame(rafOpen);
      clearTimeout(disposeTimer);
      observer?.disconnect();
      observer = null;
      window.removeEventListener('keydown', onKeyDown, true);
      try { view.setOpen(false); } catch (_) {}
      view.destroy?.();
      view.el.remove();
      platterEl?.remove();
      anchorHost.remove();
      if (activeTransientCtxClose === close) activeTransientCtxClose = null;
    };
    const scheduleDispose = () => {
      clearTimeout(disposeTimer);
      disposeTimer = setTimeout(cleanupNow, 440);
    };
    const close = () => {
      if (cleaned) return;
      try { view.setOpen(false); } catch (_) { cleanupNow(); return; }
      scheduleDispose();
    };
    const onKeyDown = (e) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', onKeyDown, true);
    activeTransientCtxClose = close;

    if (platterEl && typeof MutationObserver !== 'undefined') {
      let sawOpen = false;
      observer = new MutationObserver(() => {
        const open = platterEl.classList.contains('open');
        if (open) { sawOpen = true; clearTimeout(disposeTimer); }
        else if (sawOpen) scheduleDispose();
      });
      observer.observe(platterEl, { attributes: true, attributeFilter: ['class'] });
    }

    rafOpen = requestAnimationFrame(() => {
      rafOpen = 0;
      if (cleaned) return;
      view.setOpen(true);
      requestAnimationFrame(() => { if (!cleaned) applyContextMenuMarquee(platterEl); });
    });
    return cleanupNow;
  }

  const api = {
    version: '3.2.0',
    supportsSvgBackdrop,
    ACCENT_PRESETS,
    init, loadWasm, setTheme, setTint, setAccentColor,
    getAccentColor: () => globalAccent,
    onTintChange: (fn) => { tintListeners.add(fn); return () => tintListeners.delete(fn); },
    onAccentChange: (fn) => { accentListeners.add(fn); return () => accentListeners.delete(fn); },
    registerFilter, applyGlass, unapplyGlass, setGlassActive, applyExactGlass, clearExactGlass, openContextMenuAt, setAnimating, bindGlass,
    Spring, wake, studioSmin, buildMetaballPath,
    State: createState, View,
    VStack, HStack, ZStack, GlassCard, Text, Spacer, Divider,
    GlassSlider, GlassToggle, GlassButton, GlassSearchField, GlassMenu, GlassPicker,
    GlassTabBar, GlassPadTabBar, GlassAlert, showAlert,
    GlassKaraokeButton, GlassTranslateButton, GlassVolumeSlider, GlassCapsuleSlider: GlassVolumeSlider,
    mount,
  };
  return api;
});
