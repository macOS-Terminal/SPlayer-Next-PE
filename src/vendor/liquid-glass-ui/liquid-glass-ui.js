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

  // Glasmio iOS 27 QuartzCore NativeGlassRefraction + NativeGlassEdges optical transfer:
  // - Displacement: nativeGlassDisplacement(sd, 1/h, amount) = amount * (1 - sqrt(u * (2 - u)))
  // - Specular rim: nativeHighlightStrip + nativeHighlightAngular + nativeHighlightBias(0.5) + nativeGaussianTail ring
  function nativeGaussianTail(val) {
    const x = clamp(val, -2.0, 2.0);
    const q = x * x;
    return (((0.00295448 * q - 0.03445430) * q + 0.168213) * q - 0.560546) * x + 0.5;
  }
  function nativeHighlightBias(cov, bias) {
    return cov / Math.max(1.0 + bias * (1.0 - cov), 0.000001);
  }
  function buildMaps(w, h, r, bezel, thick, ior, surfName, specOp, specAngle = Math.PI / 3, polarVertical = false, chromatic = false) {
    const cacheKey = `gm27e|${w}|${h}|${r}|${bezel}|${thick}|${ior}|${specOp}|${specAngle.toFixed(3)}|${polarVertical ? 'V' : 'A'}|${chromatic ? 'C' : 'N'}`;
    const cached = mapCache.get(cacheKey);
    if (cached) return cached;
    const maxDim = 256;
    const baseScale = (w > 120 || h > 120) ? 0.5 : 1;
    const scale = Math.min(baseScale, maxDim / Math.max(1, w, h));
    const mw = Math.max(24, Math.min(maxDim, Math.round(w * scale)));
    const mh = Math.max(20, Math.min(maxDim, Math.round(h * scale)));
    const mr = r * scale, mBezel = Math.max(1.0, bezel * scale);
    const maxD = chromatic ? Math.max(14.0, bezel * 1.4) : Math.max(6.0, bezel * 0.92 * (ior / 1.52));

    const dispCv = document.createElement('canvas'); dispCv.width = mw; dispCv.height = mh;
    const dCtx = dispCv.getContext('2d'), dImg = dCtx.createImageData(mw, mh), d = dImg.data;
    const specCv = document.createElement('canvas'); specCv.width = mw; specCv.height = mh;
    const sCtx = specCv.getContext('2d'), sImg = sCtx.createImageData(mw, mh), s = sImg.data;

    const r2 = mr * mr, rp1_2 = (mr + 1) ** 2, rmb_2 = Math.max(0, mr - mBezel) ** 2;
    const specH = Math.max(1.8, 2.2 * scale);
    const wMid = mw - mr * 2, hMid = mh - mr * 2;
    const svx = Math.cos(specAngle), svy = Math.sin(specAngle);
    const angThresh = Math.cos(1.3089969389957472);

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
        const nx = dist > 0 ? x / dist : 0, ny = dist > 0 ? y / dist : 0;

        // Continuous full-surface convex-dome optical refraction + Glasmio meniscus rim
        const rx = (x1 + 0.5 - mw * 0.5) / Math.max(1, mw * 0.5);
        const ry = (y1 + 0.5 - mh * 0.5) / Math.max(1, mh * 0.5);
        const rLen = Math.hypot(rx, ry);
        const rClamped = Math.min(1.0, rLen);
        const domeMag = 0.14 * rClamped * (1.0 - 0.25 * rClamped);
        const domeX = rLen > 1e-4 ? (rx / rLen) * domeMag : 0;
        const domeY = rLen > 1e-4 ? (ry / rLen) * domeMag : 0;
        let rimX = 0, rimY = 0, rimMag = 0;
        if (dist2 >= rmb_2) {
          const u = clamp(dSide / mBezel, 0, 1);
          rimMag = 1.0 - Math.sqrt(Math.max(0, u * (2.0 - u)));
          rimX = nx * rimMag;
          rimY = ny * rimMag;
        }
        const domeBlend = 1.0 - Math.min(1.0, rimMag * 0.85);
        const vecX = clamp(rimX + domeX * domeBlend, -1.0, 1.0);
        const vecY = clamp(rimY + domeY * domeBlend, -1.0, 1.0);
        d[idx] = clamp(Math.round(128 - vecX * 127 * op), 0, 255);
        d[idx + 1] = clamp(Math.round(128 - vecY * 127 * op), 0, 255);

        if (polarVertical) {
          const absSin = Math.abs(ny);
          const rimW = Math.max(2.4, specH * 1.15);
          if (dSide <= mBezel * 0.44 && absSin > 0.56) {
            const vert = Math.pow((absSin - 0.56) / 0.44, 2.4);
            const rimCore = dSide <= rimW ? Math.pow(Math.max(0, 1 - (dSide / rimW) * 0.52), 1.15) : 0;
            const innerSheen = 0.22 * Math.pow(Math.max(0, 1 - dSide / (mBezel * 0.46)), 1.6);
            const a = clamp(Math.round(255 * Math.min(1, (rimCore + innerSheen) * Math.min(1.38, specOp)) * vert * op), 0, 255);
            s[idx] = 255; s[idx + 1] = 255; s[idx + 2] = 255; s[idx + 3] = a;
          }
        } else if (dSide <= specH * 2.2) {
          const uStrip = clamp(dSide / specH, 0, 1);
          const stripProf = uStrip < 1.0 ? (1.0 - 0.75 * uStrip) : 0.0;
          const align = nx * svx - ny * svy;
          const keyA = clamp((align - angThresh) / Math.max(1.0 - angThresh, 0.001), 0, 1);
          const fillA = clamp((-align - angThresh) / Math.max(1.0 - angThresh, 0.001), 0, 1);
          const keyFill = nativeHighlightBias(stripProf * (0.34 + 0.66 * keyA), 0.5)
                        + nativeHighlightBias(stripProf * (0.24 + 0.56 * fillA), 0.5);
          const ga = (-dSide / (5.0 * scale)) * 0.70710678;
          const gb = ((-dSide + 4.0 * scale) / (5.0 * scale)) * 0.70710678;
          const ring = clamp(nativeGaussianTail(ga) - nativeGaussianTail(gb), 0, 1) * 0.14;
          const coeff = clamp(keyFill + ring, 0, 1.25);
          if (chromatic && dSide <= specH * 1.4) {
            const cx = ((x1 / mw) * 2 - 1) * ((y1 / mh) * 2 - 1);
            s[idx] = clamp(Math.round(255 * coeff * (1 + cx * 0.22)), 0, 255);
            s[idx + 1] = clamp(Math.round(255 * coeff), 0, 255);
            s[idx + 2] = clamp(Math.round(255 * coeff * (1 - cx * 0.22)), 0, 255);
          } else {
            const col = clamp(Math.round(255 * coeff), 0, 255);
            s[idx] = col; s[idx + 1] = col; s[idx + 2] = col;
          }
          s[idx + 3] = clamp(Math.round(255 * coeff * op * specOp * 1.15), 0, 255);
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
      tier = 'regular', chromatic = false
    } = cfg;
    filterCfgs[id] = cfg;
    const angleRad = specAngle !== undefined ? specAngle : (rimAngle !== undefined ? (rimAngle * Math.PI) / 180 : Math.PI / 3);
    const isPolarVert = rimMode === 'vertical';
    const effRimMode = isPolarVert ? 'fixed' : rimMode;
    const effSpecOp = clamp(specOp * rimBrightness, 0, 1.6);
    const maps = buildMaps(w, h, r, bezel, thick, ior, surf, effSpecOp, angleRad, isPolarVert, chromatic);
    const ns = 'http://www.w3.org/2000/svg';
    let f = document.getElementById(id);
    if (f) f.remove();
    f = document.createElementNS(ns, 'filter');
    f.setAttribute('id', id);
    f.setAttribute('filterUnits', 'objectBoundingBox');
    f.setAttribute('x', '0%'); f.setAttribute('y', '0%');
    f.setAttribute('width', '100%'); f.setAttribute('height', '100%');
    f.setAttribute('color-interpolation-filters', 'sRGB');

    const initBlur = tier === 'regular' ? currentRegBlur : (tier === 'dock' ? currentDockBlur : blur);
    const useBlurNode = tier !== 'fixed' || blur > 0.05;
    const srcIn = useBlurNode ? 'b' : 'SourceGraphic';
    const blurNode = useBlurNode ? `<feGaussianBlur in="SourceGraphic" stdDeviation="${initBlur.toFixed(2)}" edgeMode="duplicate" result="b"/>` : '';
    let rimChain;
    const baseRimSlope = effRimMode === 'fixed' ? clamp(rimBrightness, 0, 2.5) : 1.0;
    if (effRimMode === 'fixed') {
      rimChain = `<feImage href="${maps.specUrl}" preserveAspectRatio="none" result="sp"/>
      <feComponentTransfer in="sp" result="rim_fixed"><feFuncA type="linear" slope="${baseRimSlope.toFixed(3)}"/></feComponentTransfer>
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
      <feImage href="${maps.specUrl}" preserveAspectRatio="none" result="sp"/>
      <feComponentTransfer in="sp" result="sp_a"><feFuncA type="linear" slope="1.000"/></feComponentTransfer>
      <feComposite in="bright" in2="sp_a" operator="in" result="rim_live"/>
      <feBlend in="rim_live" in2="disp" mode="normal"/>`;
    }
    f.innerHTML = `
      ${blurNode}
      <feImage href="${maps.dispUrl}" preserveAspectRatio="none" result="dm"/>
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
    filters[id] = {
      maxD: maps.maxD,
      baseScale: maps.maxD * refr,
      baseRimSlope,
      tier,
      dispEl: f.querySelector('feDisplacementMap'),
      blurEl: f.querySelector('feGaussianBlur'),
      rimFuncA: f.querySelector('feFuncA'),
      lastBlend: 1,
    };
    return filters[id];
  }

  function setFilterBlend(id, blend) {
    const rec = filters[id];
    if (!rec) return;
    const b = clamp(blend, 0, 1);
    if (b > 0.001 && b < 0.999 && Math.abs((rec.lastBlend ?? 1) - b) < 0.025) return;
    if ((rec.lastBlend ?? 1) === b) return;
    rec.lastBlend = b;
    if (rec.dispEls) {
      for (let i = 0; i < rec.dispEls.length; i++) {
        rec.dispEls[i].el.setAttribute('scale', (rec.dispEls[i].base * b).toFixed(2));
      }
    } else if (rec.dispEl) {
      rec.dispEl.setAttribute('scale', (rec.baseScale * b).toFixed(2));
    }
    if (rec.rimFuncA) rec.rimFuncA.setAttribute('slope', (rec.baseRimSlope * b).toFixed(3));
  }

  function syncLensFilterBox(id, w, h, scaleVal) {
    const rec = filters[id];
    if (!rec) return;
    // Quantize SVG filter box to 4px & displacement scale to 0.5px to prevent per-frame GPU texture re-uploads
    const rw = Math.max(16, Math.round(w * 0.25) * 4);
    const rh = Math.max(16, Math.round(h * 0.25) * 4);
    const rs = scaleVal <= 0.05 ? 0 : Math.round(scaleVal * 2) * 0.5;
    if (rec.filterEl && (rec.lastW !== rw || rec.lastH !== rh)) {
      rec.lastW = rw; rec.lastH = rh;
      const ws = String(rw), hs = String(rh);
      rec.filterEl.setAttribute('width', ws);
      rec.filterEl.setAttribute('height', hs);
      if (rec.feImgEl) {
        rec.feImgEl.setAttribute('width', ws);
        rec.feImgEl.setAttribute('height', hs);
      }
    }
    if (rec.dispEl && rec.lastScale !== rs) {
      rec.lastScale = rs;
      rec.dispEl.setAttribute('scale', rs.toFixed(1));
    }
  }

  class Spring {
    constructor(v, stiffness = 420, damping = 28, mass = 1) {
      this.v = v; this.t = v; this.vel = 0; this.k = stiffness; this.c = damping; this.m = mass;
      this.dirty = true;
      allSprings.add(this);
    }
    destroy() { allSprings.delete(this); }
    set(target) { if (this.t !== target) { this.t = target; this.dirty = true; } }
    snap(val) { this.v = val; this.t = val; this.vel = 0; this.dirty = true; }
    step(dt) {
      if (!this.dirty && Math.abs(this.t - this.v) < 0.0008 && Math.abs(this.vel) < 0.002) return false;
      const sub = Math.max(1, Math.ceil(dt * 240)), h = dt / sub, invM = 1 / (this.m || 1);
      for (let i = 0; i < sub; i++) {
        this.vel += ((this.t - this.v) * this.k - this.vel * this.c) * invM * h;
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
    for (const u of updaters) { if (u(dt) === true) moving = true; }
    fpsN++;
    if (ts - fpsT >= 350) { fps = Math.round(fpsN * 1000 / (ts - fpsT)); fpsN = 0; fpsT = ts; }
    if (fpsCb) fpsCb(moving, fps);
    if (moving) rafId = requestAnimationFrame(loop);
    else rafId = 0;
  }

  // Fast 48-sample Liquid Morph Metaball Contour (precomputed trig table)
  const MB_SAMPLES = 64;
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
  // Exact Glasmio NavigationNativeUnion.kt + BottomNavigationContact.kt:
  // Pure CASDF normal-alignment weighted union (radius = k * clamp(0.5 - 0.5 * dot(nA, nB), 0, 1))
  // Parallel top/bottom edges stay razor flat; facing curved ends pull a crisp concave hourglass meniscus!
  function buildDockFusionPath(pillLeft, pillW, orbCx, orbR, k, pillR = 26) {
    const cy = 38, r = pillR, pillHw = pillW * 0.5, pillCx = pillLeft + pillHw;
    const leftArcX = pillLeft + r;
    const rightArcX = pillLeft + pillW - r;
    const capA = { cx: pillCx, cy, hw: pillHw, hh: r, rx: r, ry: r };
    const capB = { cx: orbCx, cy, hw: orbR, hh: orbR, rx: orbR, ry: orbR };
    const gapMidX = (pillLeft + pillW + (orbCx - orbR)) * 0.5;
    const dBridge = k > 0.05 ? casdfUnion(gapMidX, cy, capA, capB, k) : 1;
    // Separated state: 2 exact analytical subpaths (left stadium pill + right circle)
    if (dBridge >= -0.05) {
      const p1 = `M ${leftArcX.toFixed(2)} ${(cy - r).toFixed(2)} L ${rightArcX.toFixed(2)} ${(cy - r).toFixed(2)} A ${r} ${r} 0 0 1 ${rightArcX.toFixed(2)} ${(cy + r).toFixed(2)} L ${leftArcX.toFixed(2)} ${(cy + r).toFixed(2)} A ${r} ${r} 0 0 1 ${leftArcX.toFixed(2)} ${(cy - r).toFixed(2)} Z`;
      const p2 = `M ${orbCx.toFixed(2)} ${(cy - orbR).toFixed(2)} A ${orbR} ${orbR} 0 1 1 ${orbCx.toFixed(2)} ${(cy + orbR).toFixed(2)} A ${orbR} ${orbR} 0 1 1 ${orbCx.toFixed(2)} ${(cy - orbR).toFixed(2)} Z`;
      return `${p1} ${p2}`;
    }
    // Connected state: analytical outer semicircles + 32-sample Glasmio CASDF normal-weighted waist
    const neckX0 = rightArcX;
    const neckX1 = orbCx;
    const steps = 32;
    let topNeck = '', botNeck = '';
    const maxH = Math.max(r, orbR) + 1.0;
    for (let i = 0; i <= steps; i++) {
      const x = neckX0 + (neckX1 - neckX0) * (i / steps);
      let lo = 0, hi = maxH;
      for (let it = 0; it < 8; it++) {
        const mid = (lo + hi) * 0.5;
        if (casdfUnion(x, cy - mid, capA, capB, k) < 0) lo = mid; else hi = mid;
      }
      const halfH = (lo + hi) * 0.5;
      const xs = x.toFixed(2), yt = (cy - halfH).toFixed(2), yb = (cy + halfH).toFixed(2);
      topNeck += ` L ${xs} ${yt}`;
      botNeck = ` L ${xs} ${yb}` + botNeck;
    }
    return `M ${leftArcX.toFixed(2)} ${(cy - r).toFixed(2)}${topNeck} A ${orbR} ${orbR} 0 0 1 ${neckX1.toFixed(2)} ${(cy + orbR).toFixed(2)}${botNeck} L ${leftArcX.toFixed(2)} ${(cy + r).toFixed(2)} A ${r} ${r} 0 0 1 ${leftArcX.toFixed(2)} ${(cy - r).toFixed(2)} Z`;
  }
  function buildMetaballPath(a, b, k) {
    const ox = a.cx * 0.35 + b.cx * 0.65;
    const oy = a.cy * 0.35 + b.cy * 0.65;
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

  // Zero-GC 48-sample Liquid Glass Menu Contour (two-lobe metaball liquid bridge + teardrop + superellipse -> exact 34px rounded rect)
  // Evaluates exact smooth-min SDF so settled state matches border-radius:34px within <0.1px (ZERO snap!)
  function buildExactRoundedRectPath(cx, cy, hw, hh, rx, ry = rx) {
    const crx = clamp(rx, 0, hw);
    const cry = clamp(ry, 0, hh);
    const l = cx - hw, t = cy - hh, rt = cx + hw, b = cy + hh;
    return `M ${(l + crx).toFixed(2)} ${t.toFixed(2)} H ${(rt - crx).toFixed(2)} A ${crx.toFixed(2)} ${cry.toFixed(2)} 0 0 1 ${rt.toFixed(2)} ${(t + cry).toFixed(2)} V ${(b - cry).toFixed(2)} A ${crx.toFixed(2)} ${cry.toFixed(2)} 0 0 1 ${(rt - crx).toFixed(2)} ${b.toFixed(2)} H ${(l + crx).toFixed(2)} A ${crx.toFixed(2)} ${cry.toFixed(2)} 0 0 1 ${l.toFixed(2)} ${(b - cry).toFixed(2)} V ${(t + cry).toFixed(2)} A ${crx.toFixed(2)} ${cry.toFixed(2)} 0 0 1 ${(l + crx).toFixed(2)} ${t.toFixed(2)} Z`;
  }

  // Exact Glasmio LiquidMenuContour.kt: elliptical RoundedMenuField SDF + unit gradient
  function sdRoundedBoxGrad(px, py, cx, cy, hw, hh, rx, ry = rx) {
    const crx = clamp(rx, 0.001, Math.max(0.001, hw));
    const cry = clamp(ry, 0.001, Math.max(0.001, hh));
    const lx = px - cx, ly = py - cy;
    const bx = Math.max(0, hw - crx), by = Math.max(0, hh - cry);
    const qx = Math.abs(lx) - bx, qy = Math.abs(ly) - by;
    const sx = lx >= 0 ? 1 : -1, sy = ly >= 0 ? 1 : -1;
    if (qx > 0 && qy > 0) {
      const minR = Math.min(crx, cry);
      const ax = minR / crx, ay = minR / cry;
      const ex = qx * ax, ey = qy * ay;
      const len = Math.hypot(ex, ey);
      if (len > 1e-5) {
        const gx = (ex * ax) / len, gy = (ey * ay) / len;
        const gLen = Math.hypot(gx, gy) || 1;
        return [len - minR, (gx / gLen) * sx, (gy / gLen) * sy];
      }
      return [-minR, sx * 0.7071, sy * 0.7071];
    }
    const dx = qx - crx, dy = qy - cry;
    if (dx >= dy) return [dx, sx, 0];
    return [dy, 0, sy];
  }

  // Exact Glasmio LiquidMenuMorphSurface.kt L604-617: isOutgoingBuried
  function isOutgoingBuried(outgoing, incoming, rx, ry, smoothing) {
    if (!outgoing || !incoming || outgoing.hw <= 0 || outgoing.hh <= 0 || incoming.hw <= 0 || incoming.hh <= 0) return false;
    const [centerDist] = sdRoundedBoxGrad(outgoing.cx, outgoing.cy, incoming.cx, incoming.cy, incoming.hw, incoming.hh, rx, ry);
    const halfDiag = Math.hypot(outgoing.hw, outgoing.hh);
    const minR = Math.min(clamp(rx, 0.001, incoming.hw), clamp(ry, 0.001, incoming.hh));
    const cornerAspect = Math.max(clamp(rx, 0.001, incoming.hw), clamp(ry, 0.001, incoming.hh)) / Math.max(0.001, minR);
    const safetyMargin = halfDiag * cornerAspect + Math.max(smoothing * 4, 4);
    return centerDist <= -safetyMargin;
  }

  // Exact Glasmio LiquidMenuContour.kt L54-68: CASDF normal-alignment weighted union
  function casdfUnion(px, py, a, b, blendRadius) {
    const aRx = a.rx ?? a.r, aRy = a.ry ?? a.r;
    const [da, nAx, nAy] = sdRoundedBoxGrad(px, py, a.cx, a.cy, a.hw, a.hh, aRx, aRy);
    if (!b) return da;
    const bRx = b.rx ?? b.r, bRy = b.ry ?? b.r;
    const [db, nBx, nBy] = sdRoundedBoxGrad(px, py, b.cx, b.cy, b.hw, b.hh, bRx, bRy);
    if (blendRadius <= 1e-4 || Math.abs(da - db) >= blendRadius) return Math.min(da, db);
    const alignment = nAx * nBx + nAy * nBy;
    const radius = blendRadius * clamp(0.5 - 0.5 * alignment, 0, 1);
    if (radius <= 1e-5 || Math.abs(da - db) >= radius) return Math.min(da, db);
    const w = clamp(0.5 + 0.5 * (da - db) / radius, 0, 1);
    return da + (db - da) * w - radius * w * (1 - w);
  }

  // Exact Glasmio LiquidMenuContour.kt L352-537: LiquidMenuGaussianField
  // Separable 2D Gaussian convolution of the analytic CASDF union field — dissolves small detached
  // nubs/stems cleanly and produces the exact liquid teardrop silhouette seen in Glasmio menu.gif.
  class LiquidMenuGaussianField {
    constructor() {
      this.originX = 0; this.originY = 0; this.step = 2; this.width = 0; this.height = 0;
      this.active = false;
      this.weights = new Float32Array(17);
      this.raw = new Float32Array(0);
      this.horiz = new Float32Array(0);
      this.dist = new Float32Array(0);
    }
    update(main, effSrc, smoothing, extL, extT, extR, extB) {
      const sigma = Math.max(0, smoothing);
      if (sigma < 0.8) { this.active = false; return false; }
      const step = Math.max(4, sigma * 0.25);
      const localSigma = sigma / step;
      const maxR = Math.min(16, Math.ceil(localSigma * 4));
      const inv2s2 = 1 / (2 * localSigma * localSigma);
      let sum = 0;
      for (let i = 0; i <= maxR; i++) {
        const v = Math.exp(-i * i * inv2s2);
        this.weights[i] = v;
        sum += i === 0 ? v : v * 2;
      }
      for (let i = 0; i <= maxR; i++) this.weights[i] /= sum;
      let radius = maxR;
      while (radius > 0 && this.weights[radius] < 0.002) radius--;
      if (radius === 0) { this.active = false; return false; }
      sum = this.weights[0];
      for (let i = 1; i <= radius; i++) sum += this.weights[i] * 2;
      for (let i = 0; i <= radius; i++) this.weights[i] /= sum;

      this.step = step;
      this.originX = extL - step;
      this.originY = extT - step;
      const w = Math.max(2, Math.ceil((extR - extL) / step) + 1) + 2;
      const h = Math.max(2, Math.ceil((extB - extT) / step) + 1) + 2;
      this.width = w; this.height = h;
      const pw = w + radius * 2;
      const ph = h + radius * 2;
      const rawSz = pw * ph;
      const hSz = w * ph;
      const oSz = w * h;
      if (this.raw.length < rawSz) this.raw = new Float32Array(Math.max(rawSz, 4096));
      if (this.horiz.length < hSz) this.horiz = new Float32Array(Math.max(hSz, 4096));
      if (this.dist.length < oSz) this.dist = new Float32Array(Math.max(oSz, 4096));

      const raw = this.raw, horiz = this.horiz, dist = this.dist, wts = this.weights;
      const ox0 = this.originX - radius * step;
      const oy0 = this.originY - radius * step;
      for (let r = 0; r < ph; r++) {
        const py = oy0 + r * step;
        const rowOff = r * pw;
        for (let c = 0; c < pw; c++) {
          raw[rowOff + c] = casdfUnion(ox0 + c * step, py, main, effSrc, smoothing);
        }
      }
      const w0 = wts[0];
      for (let r = 0; r < ph; r++) {
        const rawRow = r * pw + radius;
        const hRow = r * w;
        for (let c = 0; c < w; c++) {
          const ctr = rawRow + c;
          let acc = raw[ctr] * w0;
          for (let k = 1; k <= radius; k++) {
            acc += (raw[ctr - k] + raw[ctr + k]) * wts[k];
          }
          horiz[hRow + c] = acc;
        }
      }
      for (let r = 0; r < h; r++) {
        const hCenterRow = (r + radius) * w;
        const dRow = r * w;
        for (let c = 0; c < w; c++) {
          const ctr = hCenterRow + c;
          let acc = horiz[ctr] * w0;
          for (let k = 1; k <= radius; k++) {
            acc += (horiz[ctr - k * w] + horiz[ctr + k * w]) * wts[k];
          }
          dist[dRow + c] = acc;
        }
      }
      this.active = true;
      return true;
    }
    distance(x, y) {
      const fx = clamp((x - this.originX) / this.step, 0, this.width - 1);
      const fy = clamp((y - this.originY) / this.step, 0, this.height - 1);
      const col = Math.min(this.width - 2, fx | 0);
      const row = Math.min(this.height - 2, fy | 0);
      const tx = fx - col, ty = fy - row;
      const idx = row * this.width + col;
      const a = this.dist[idx], b = this.dist[idx + 1];
      const c = this.dist[idx + this.width], d = this.dist[idx + this.width + 1];
      return (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
    }
  }
  const sharedMenuGaussian = new LiquidMenuGaussianField();

  // Exact Glasmio LiquidMenuContour.kt L136-316: 96-ray secant/bisection root solver +
  // geometric zero-field tangent cubic Bezier (zero skewed Catmull-Rom corners!)
  const mbTanX = new Float32Array(MB_SAMPLES);
  const mbTanY = new Float32Array(MB_SAMPLES);
  function buildLiquidMenuContourPath(main, src, smoothing) {
    const hasSrc = Boolean(src && src.hw > 0.5 && src.hh > 0.5);
    const effSrc = (hasSrc && !isOutgoingBuried(src, main, main.rx, main.ry, smoothing)) ? src : null;
    if (!effSrc && smoothing <= 0.001) {
      return buildExactRoundedRectPath(main.cx, main.cy, main.hw, main.hh, main.rx, main.ry);
    }
    if (effSrc && smoothing <= 0.001 && isOutgoingBuried(main, effSrc, effSrc.rx, effSrc.ry, smoothing)) {
      return buildExactRoundedRectPath(effSrc.cx, effSrc.cy, effSrc.hw, effSrc.hh, effSrc.rx, effSrc.ry);
    }
    const baseL = effSrc ? Math.min(main.cx - main.hw, effSrc.cx - effSrc.hw) : (main.cx - main.hw);
    const baseR = effSrc ? Math.max(main.cx + main.hw, effSrc.cx + effSrc.hw) : (main.cx + main.hw);
    const baseT = effSrc ? Math.min(main.cy - main.hh, effSrc.cy - effSrc.hh) : (main.cy - main.hh);
    const baseB = effSrc ? Math.max(main.cy + main.hh, effSrc.cy + effSrc.hh) : (main.cy + main.hh);
    const padExt = effSrc ? (smoothing * 0.28 + 2) : 2;
    const extL = baseL - padExt, extR = baseR + padExt, extT = baseT - padExt, extB = baseB + padExt;

    const useGaussian = smoothing > 0.001 && sharedMenuGaussian.update(main, effSrc, smoothing, extL, extT, extR, extB);
    const evalSdf = useGaussian
      ? (px, py) => sharedMenuGaussian.distance(px, py)
      : (px, py) => casdfUnion(px, py, main, effSrc, smoothing);

    let ox = main.cx, oy = main.cy;
    if (effSrc) {
      const srcArea = effSrc.hw * effSrc.hh * 4;
      const dstArea = main.hw * main.hh * 4;
      const weight = srcArea / Math.max(1, srcArea + dstArea);
      ox = main.cx * (1 - weight) + effSrc.cx * weight;
      oy = main.cy * (1 - weight) + effSrc.cy * weight;
    }
    let centerDist = evalSdf(ox, oy);
    if (centerDist >= -0.05) {
      const dm = evalSdf(main.cx, main.cy);
      const ds = effSrc ? evalSdf(effSrc.cx, effSrc.cy) : 1e9;
      if (dm <= ds && dm < centerDist) { ox = main.cx; oy = main.cy; centerDist = dm; }
      else if (effSrc && ds < centerDist) { ox = effSrc.cx; oy = effSrc.cy; centerDist = ds; }
    }
    const ROOT_TOL = 1 / 32;
    const TAN_PROBE = ROOT_TOL * 4;

    for (let i = 0; i < MB_SAMPLES; i++) {
      const dx = MB_COS[i], dy = MB_SIN[i];
      const hLim = dx > 1e-6 ? (extR - ox) / dx : (dx < -1e-6 ? (extL - ox) / dx : 1e9);
      const vLim = dy > 1e-6 ? (extB - oy) / dy : (dy < -1e-6 ? (extT - oy) / dy : 1e9);
      let lo = 0, hi = Math.max(ROOT_TOL, Math.min(hLim, vLim));
      let below = centerDist;
      let above = evalSdf(ox + dx * hi, oy + dy * hi);
      for (let k = 0; k < 4 && above < 0; k++) {
        hi *= 1.5;
        above = evalSdf(ox + dx * hi, oy + dy * hi);
      }
      for (let it = 0; it < 16; it++) {
        if (hi - lo <= ROOT_TOL * 2) break;
        const sec = (lo * above - hi * below) / (above - below);
        const r = (it % 3 === 2 || !Number.isFinite(sec) || sec <= lo || sec >= hi) ? (lo + hi) * 0.5 : sec;
        const v = evalSdf(ox + dx * r, oy + dy * r);
        if (v <= 0) { lo = r; below = v; } else { hi = r; above = v; }
      }
      const rad = (lo + hi) * 0.5;
      mbPtsX[i] = ox + dx * rad;
      mbPtsY[i] = oy + dy * rad;
    }

    for (let i = 0; i < MB_SAMPLES; i++) {
      const px = mbPtsX[i], py = mbPtsY[i];
      const nx = evalSdf(px + TAN_PROBE, py) - evalSdf(px - TAN_PROBE, py);
      const ny = evalSdf(px, py + TAN_PROBE) - evalSdf(px, py - TAN_PROBE);
      const len = Math.hypot(nx, ny);
      if (len > 1e-6) {
        mbTanX[i] = -ny / len;
        mbTanY[i] = nx / len;
      } else {
        const prev = (i + MB_SAMPLES - 1) % MB_SAMPLES;
        const next = (i + 1) % MB_SAMPLES;
        const dx = mbPtsX[next] - mbPtsX[prev], dy = mbPtsY[next] - mbPtsY[prev];
        const span = Math.max(1e-6, Math.hypot(dx, dy));
        mbTanX[i] = dx / span;
        mbTanY[i] = dy / span;
      }
    }

    let dStr = `M ${mbPtsX[0].toFixed(2)} ${mbPtsY[0].toFixed(2)}`;
    for (let i = 0; i < MB_SAMPLES; i++) {
      const j = (i + 1) % MB_SAMPLES;
      const dx = mbPtsX[j] - mbPtsX[i], dy = mbPtsY[j] - mbPtsY[i];
      const chord = Math.hypot(dx, dy);
      const dot = clamp(mbTanX[i] * mbTanX[j] + mbTanY[i] * mbTanY[j], -1, 1);
      const handle = (2 * chord) / (3 * (1 + Math.sqrt((1 + dot) * 0.5)));
      const c1x = mbPtsX[i] + mbTanX[i] * handle;
      const c1y = mbPtsY[i] + mbTanY[i] * handle;
      const c2x = mbPtsX[j] - mbTanX[j] * handle;
      const c2y = mbPtsY[j] - mbTanY[j] * handle;
      dStr += ` C ${c1x.toFixed(2)} ${c1y.toFixed(2)}, ${c2x.toFixed(2)} ${c2y.toFixed(2)}, ${mbPtsX[j].toFixed(2)} ${mbPtsY[j].toFixed(2)}`;
    }
    return dStr + ' Z';
  }

  // Exact 1:1 Glasmio LiquidMenuMorphMotion.kt (AnimationKit V2, GeometrySpeed = 0.7)
  function makeMenuSpringSpec(dampingRatio, response) {
    const omega = (2.0 * Math.PI) / response;
    const alpha = dampingRatio * omega;
    const frequency = dampingRatio >= 0.9999 ? 0 : omega * Math.sqrt(1 - dampingRatio * dampingRatio);
    return { dampingRatio, response, omega, alpha, frequency };
  }
  const GM_SPEED = 0.7;
  const GM_CORRECTION_DELAY = 0.078;                 // LiquidMenuMorphMotion.kt L560
  const GM_SMOOTHING_RELEASE_DELAY = 0.3 * GM_SPEED; // 0.210s (L561)
  const GM_EJECT_OPT_DELAY = 0.095;                  // 0.095s (L562)
  const GM_ABSORB_EJECTEE_UNKICK_DELAY = 0.072;      // 0.072s (L563)
  const GM_ABSORB_SRC_UNKICK_DELAY = 0.122;          // 0.122s (L564)
  const GM_ABSORB_OPT_DELAY = GM_ABSORB_EJECTEE_UNKICK_DELAY;
  const GM_ABSORB_SMOOTH_DELAY = GM_ABSORB_EJECTEE_UNKICK_DELAY;
  const GM_COLLAPSE_SP = makeMenuSpringSpec(1.0, 0.3 * GM_SPEED);
  const GM_EJECT_SP = makeMenuSpringSpec(0.75, 0.5 * GM_SPEED);
  const GM_CORRECTION_SP = GM_EJECT_SP;
  const GM_KICK_SP = makeMenuSpringSpec(1.0, 0.2 * GM_SPEED);
  const GM_BLUR_IN_SP = makeMenuSpringSpec(1.0, 0.3 * GM_SPEED);
  const GM_BLUR_OUT_SP = makeMenuSpringSpec(0.8, 0.45 * GM_SPEED);
  const GM_EJECT_LENS_OFF_SP = makeMenuSpringSpec(1.0, 0.6 * GM_SPEED);
  const GM_ABSORB_LENS_OFF_SP = makeMenuSpringSpec(1.0, 0.4 * GM_SPEED);
  const GM_ABSORB_SP = makeMenuSpringSpec(0.8, 0.7 * GM_SPEED);
  const GM_SMOOTHING_SP = makeMenuSpringSpec(1.0, 0.1 * GM_SPEED);
  const GM_SMOOTH_RELEASE_SP = makeMenuSpringSpec(1.0, 0.6 * GM_SPEED);

  class GlasmioSpring {
    constructor(valTol = 0.2, velTol = 3.0) {
      this.value = 0; this.velocity = 0; this.destination = 0;
      this.spec = GM_EJECT_SP; this.valTol = valTol; this.velTol = velTol;
    }
    get isSettled() { return Math.abs(this.value - this.destination) < this.valTol && Math.abs(this.velocity) < this.velTol; }
    reset(v) { this.value = v; this.destination = v; this.velocity = 0; }
    target(v, spec) { this.destination = v; this.spec = spec; }
    finish() { this.value = this.destination; this.velocity = 0; }
    advance(dt, snap = false) {
      if (this.value === this.destination && this.velocity === 0) return;
      const { omega, alpha, frequency, dampingRatio } = this.spec;
      const disp = this.value - this.destination;
      const decay = Math.exp(-alpha * dt);
      if (dampingRatio >= 0.9999) {
        const coeff = this.velocity + omega * disp;
        const nextDisp = decay * (disp + coeff * dt);
        this.velocity = decay * (this.velocity - omega * coeff * dt);
        this.value = this.destination + nextDisp;
      } else {
        const c = Math.cos(frequency * dt), s = Math.sin(frequency * dt);
        const coeff = (this.velocity + alpha * disp) / frequency;
        const nextDisp = decay * (disp * c + coeff * s);
        this.velocity = decay * (-alpha * (disp * c + coeff * s) + frequency * (-disp * s + coeff * c));
        this.value = this.destination + nextDisp;
      }
      if (snap && this.isSettled) this.finish();
    }
  }

  class GlasmioMenuMotion {
    constructor() {
      this.initialized = false; this.isExpandedSettled = false;
      this.expanded = false; this.elapsed = 0; this.settled = true;
      this.corrApplied = false; this.smoothingReleased = false; this.lensReleased = false;
      this.closeKickReleased = false; this.srcKickReleased = false;
      this.src = { l: 0, t: 0, w: 40, h: 40 };
      this.dst = { l: 0, t: 0, w: 238, h: 310 };
      this.dstR = 34; this.portalZoomRefH = 310; this.openingDirection = 1;
      // All 24 exact channels from LiquidMenuMorphMotion.kt L90-118
      this.x = new GlasmioSpring(); this.y = new GlasmioSpring();
      this.w = new GlasmioSpring(); this.h = new GlasmioSpring();
      this.radiusX = new GlasmioSpring(); this.radiusY = new GlasmioSpring();
      this.sourceX = new GlasmioSpring(); this.sourceY = new GlasmioSpring();
      this.sourceW = new GlasmioSpring(); this.sourceH = new GlasmioSpring();
      this.sourceScale = new GlasmioSpring(0.0005, 0.01);
      this.sourceHandoff = new GlasmioSpring(0.001, 0.01);
      this.menuFit = new GlasmioSpring(0.0005, 0.01);
      this.sourceFit = new GlasmioSpring(0.0005, 0.01);
      this.incomingScale = new GlasmioSpring(0.0005, 0.01);
      this.kick = new GlasmioSpring(); this.sourceKick = new GlasmioSpring();
      this.content = new GlasmioSpring(0.001, 0.01);
      this.srcContent = new GlasmioSpring(0.001, 0.01);
      this.lens = new GlasmioSpring(0.001, 0.01);
      this.portalBlur = new GlasmioSpring(0.001, 0.01);
      this.lensHeight = new GlasmioSpring(0.05, 1.0);
      this.displacement = new GlasmioSpring(0.05, 1.0);
      this.smoothing = new GlasmioSpring(0.05, 1.0);
      this.channels = [
        this.x, this.y, this.w, this.h, this.radiusX, this.radiusY, this.menuFit, this.sourceFit,
        this.sourceX, this.sourceY, this.sourceW, this.sourceH, this.sourceScale, this.sourceHandoff, this.incomingScale,
        this.kick, this.sourceKick, this.content, this.srcContent, this.lens, this.lensHeight, this.displacement, this.portalBlur, this.smoothing,
      ];
      this.frame = null;
    }
    get contentFit() { return this.menuFit.value; }
    get sourceContentScale() { return this.sourceScale.value * this.sourceFit.value; }
    get renderedSourceBlend() {
      if (!this.frame) return 0;
      return clamp((1 - this.frame.contentProgress / 0.12) * clamp(this.sourceHandoff.value / 0.98, 0, 1), 0, 1);
    }
    boundedCenter(val, start, end, inset) {
      const mn = start + inset, mx = end - inset;
      return mn <= mx ? clamp(val, mn, mx) : start + (end - start) * 0.5;
    }
    alignedCenter(cx, cy, side) {
      const aligned = (v) => (v < 0 ? Math.ceil(v - 0.5) : Math.floor(v + 0.5));
      return { x: aligned(cx - side * 0.5) + side * 0.5, y: aligned(cy - side * 0.5) + side * 0.5 };
    }
    initialIncomingDiameter() {
      return Math.max(1, this.dst.w * 0.5 * this.src.h / Math.max(this.dst.w, this.dst.h));
    }
    initialIncomingCenter() {
      const scx = this.src.l + this.src.w * 0.5, scy = this.src.t + this.src.h * 0.5;
      return this.alignedCenter(scx, scy, this.dst.w);
    }
    collapsedPivot() {
      const scx = this.src.l + this.src.w * 0.5, scy = this.src.t + this.src.h * 0.5;
      const dcx = this.dst.l + this.dst.w * 0.5, dcy = this.dst.t + this.dst.h * 0.5;
      const cx = scx * 0.75 + dcx * 0.25, cy = scy * 0.75 + dcy * 0.25;
      const side = Math.min(this.src.w, this.src.h);
      const inset = side / 8;
      let px = this.boundedCenter(cx, this.dst.l, this.dst.l + this.dst.w, inset);
      let py = this.boundedCenter(cy, this.dst.t, this.dst.t + this.dst.h, inset);
      const al = this.alignedCenter(px, py, side);
      px = al.x; py = al.y;
      const radius = Math.min(Math.max(this.dstR, inset), Math.min(this.dst.w, this.dst.h) * 0.5);
      const nx = this.boundedCenter(px, this.dst.l, this.dst.l + this.dst.w, radius);
      const ny = this.boundedCenter(py, this.dst.t, this.dst.t + this.dst.h, radius);
      const dx = px - nx, dy = py - ny;
      const dist = Math.hypot(dx, dy);
      const clearance = Math.max(0, radius - inset);
      if (dist > clearance && dist > 1e-5) {
        return { x: nx + dx * (clearance / dist), y: ny + dy * (clearance / dist) };
      }
      return { x: px, y: py };
    }
    init(src, dst, dstR, opensAbove = null) {
      this.src = src; this.dst = dst;
      this.dstR = Math.min(dstR, Math.min(dst.w, dst.h) * 0.5);
      this.portalZoomRefH = dst.h;
      const scx = src.l + src.w * 0.5, scy = src.t + src.h * 0.5;
      const dcy = dst.t + dst.h * 0.5;
      this.openingDirection = opensAbove !== null ? (opensAbove ? -1 : 1) : (Math.sign(dcy - scy) || 1);
      const diam = this.initialIncomingDiameter();
      const ic = this.initialIncomingCenter();
      this.x.reset(ic.x); this.y.reset(ic.y);
      this.w.reset(dst.w); this.h.reset(dst.w);
      this.radiusX.reset(dst.w * 0.5); this.radiusY.reset(dst.w * 0.5);
      this.incomingScale.reset(diam / Math.max(1, dst.w));
      this.sourceX.reset(scx); this.sourceY.reset(scy);
      this.sourceW.reset(src.w); this.sourceH.reset(src.h);
      this.sourceScale.reset(1.0);
      this.sourceHandoff.reset(0.0);
      this.menuFit.reset(1.0);
      this.sourceFit.reset(1.0);
      this.kick.reset(0); this.sourceKick.reset(0);
      this.content.reset(0); this.srcContent.reset(1);
      this.lens.reset(0);
      this.lensHeight.reset(20);
      this.displacement.reset(0);
      this.portalBlur.reset(0);
      this.smoothing.reset(0);
      this.expanded = false; this.elapsed = 0; this.settled = true; this.isExpandedSettled = false;
      this.corrApplied = false; this.smoothingReleased = false; this.lensReleased = false;
      this.closeKickReleased = false; this.srcKickReleased = false;
      this.initialized = true;
      this.frame = this.computeFrame();
    }
    kickAmt(pts) {
      const hf = clamp((this.dst.h - 60) / 140, 0.5, 1.0);
      return -pts * hf * this.openingDirection;
    }
    retarget(exp) {
      if (!this.initialized) return;
      // LiquidMenuMorphMotion.kt L258-266: re-seed hidden source when collapsing from settled expanded state
      if (!exp && this.isExpandedSettled) {
        const pivot = this.collapsedPivot();
        this.sourceX.reset(pivot.x);
        this.sourceY.reset(pivot.y);
        const side = Math.min(this.src.w, this.src.h);
        this.sourceW.reset(side);
        this.sourceH.reset(side);
        this.sourceFit.reset(side / Math.max(1, this.src.w));
      }
      this.expanded = exp; this.isExpandedSettled = false; this.settled = false;
      this.portalZoomRefH = this.dst.h;
      this.elapsed = 0;
      this.corrApplied = false; this.smoothingReleased = false; this.lensReleased = false;
      this.closeKickReleased = false; this.srcKickReleased = exp;
      this.portalBlur.target(1, GM_BLUR_IN_SP);
      const main = exp ? GM_EJECT_SP : GM_ABSORB_SP;
      this.lens.target(1, main);
      const arriving = exp ? this.dst : this.src;
      const depth = 0.3 * Math.min(Math.min(arriving.w, arriving.h), 250);
      this.lensHeight.target(depth, main);
      this.displacement.target(depth, main);
      this.sourceFit.target(1, main);
      if (exp) {
        const pivot = this.collapsedPivot();
        const srcMin = Math.min(this.src.w, this.src.h);
        this.sourceX.target(pivot.x, GM_EJECT_SP);
        this.sourceY.target(pivot.y, GM_EJECT_SP);
        this.sourceW.target(srcMin, GM_COLLAPSE_SP);
        this.sourceH.target(srcMin, GM_COLLAPSE_SP);
        this.sourceScale.target(0.25, GM_EJECT_SP);
        this.x.target(this.dst.l + this.dst.w * 0.5, GM_EJECT_SP);
        this.y.target(this.dst.t + this.dst.h * 0.5, GM_EJECT_SP);
        this.w.target(this.dst.w, GM_EJECT_SP);
        this.h.target(this.dst.h, GM_EJECT_SP);
        this.radiusX.target(this.dst.w, GM_EJECT_SP);
        this.radiusY.target(this.dst.w, GM_EJECT_SP);
        this.kick.target(this.kickAmt(-80), GM_KICK_SP);
        this.menuFit.target(1, GM_EJECT_SP);
        this.sourceHandoff.target(0, GM_EJECT_SP);
        this.incomingScale.target(1.0, GM_EJECT_SP);
        this.sourceKick.target(0, GM_EJECT_SP);
        this.srcContent.target(0, GM_EJECT_SP);
        this.content.target(1, GM_EJECT_SP);
        this.smoothing.target(20, GM_SMOOTHING_SP);
      } else {
        const menuAspect = this.dst.w / Math.max(1, this.dst.h);
        const sourceAspect = this.src.w / Math.max(1, this.src.h);
        this.menuFit.target(Math.max(1, menuAspect / Math.max(0.01, sourceAspect)), GM_ABSORB_SP);
        this.sourceHandoff.target(1, GM_ABSORB_SP);
        const ic = this.initialIncomingCenter();
        const diam = this.initialIncomingDiameter();
        const scx = this.src.l + this.src.w * 0.5, scy = this.src.t + this.src.h * 0.5;
        this.x.target(ic.x, GM_ABSORB_SP);
        this.y.target(ic.y, GM_ABSORB_SP);
        this.w.target(this.dst.w, GM_ABSORB_SP);
        this.h.target(this.dst.w, GM_ABSORB_SP);
        this.incomingScale.target(diam / Math.max(1, this.dst.w), GM_ABSORB_SP);
        this.radiusX.target(this.dst.w * 0.5, GM_ABSORB_SP);
        this.radiusY.target(this.dst.w * 0.5, GM_ABSORB_SP);
        this.sourceX.target(scx, GM_ABSORB_SP);
        this.sourceY.target(scy, GM_ABSORB_SP);
        this.sourceW.target(this.src.w, GM_ABSORB_SP);
        this.sourceH.target(this.src.h, GM_ABSORB_SP);
        this.sourceScale.target(1.0, GM_ABSORB_SP);
        this.kick.target(this.kickAmt(-80), GM_KICK_SP);
        this.sourceKick.target(this.kickAmt(40), GM_ABSORB_SP);
        this.content.target(0, GM_ABSORB_SP);
        this.srcContent.target(1, GM_ABSORB_SP);
        this.smoothing.target(20, GM_SMOOTHING_SP);
      }
      this.frame = this.computeFrame();
    }
    opticalReleaseDelay() { return this.expanded ? GM_EJECT_OPT_DELAY : GM_ABSORB_OPT_DELAY; }
    applyActions() {
      if (!this.lensReleased && this.elapsed + 1e-6 >= this.opticalReleaseDelay()) {
        this.lensReleased = true;
        this.portalBlur.target(0, GM_BLUR_OUT_SP);
        const rel = this.expanded ? GM_EJECT_LENS_OFF_SP : GM_ABSORB_LENS_OFF_SP;
        this.lens.target(0, rel);
        this.lensHeight.target(0, rel);
        this.displacement.target(0, rel);
      }
      if (!this.expanded) {
        if (!this.closeKickReleased && this.elapsed + 1e-6 >= GM_ABSORB_EJECTEE_UNKICK_DELAY) {
          this.closeKickReleased = true;
          this.kick.target(0, GM_ABSORB_SP);
        }
        if (!this.srcKickReleased && this.elapsed + 1e-6 >= GM_ABSORB_SRC_UNKICK_DELAY) {
          this.srcKickReleased = true;
          this.sourceKick.target(0, GM_ABSORB_SP);
        }
        if (!this.smoothingReleased && this.elapsed + 1e-6 >= GM_ABSORB_SMOOTH_DELAY) {
          this.smoothingReleased = true;
          this.smoothing.target(0, GM_SMOOTH_RELEASE_SP);
        }
        return;
      }
      if (!this.corrApplied && this.elapsed + 1e-6 >= GM_CORRECTION_DELAY) {
        this.corrApplied = true;
        this.radiusX.target(this.dstR, GM_CORRECTION_SP);
        this.radiusY.target(this.dstR, GM_CORRECTION_SP);
        this.kick.target(0, GM_EJECT_SP);
      }
      if (!this.smoothingReleased && this.elapsed + 1e-6 >= GM_SMOOTHING_RELEASE_DELAY) {
        this.smoothingReleased = true;
        this.smoothing.target(0, GM_SMOOTH_RELEASE_SP);
      }
    }
    visuallyCollapsed(f) {
      if (!this.x.isSettled || !this.sourceScale.isSettled || !this.sourceW.isSettled || !this.sourceH.isSettled) return false;
      if (!this.sourceX.isSettled || !this.sourceY.isSettled || !this.sourceKick.isSettled) return false;
      const sl = f.sourceLobe;
      if (!sl) return false;
      const eps = 0.25;
      const t = this.src;
      if (Math.abs((sl.cx - sl.hw) - t.l) > eps || Math.abs((sl.cy - sl.hh) - t.t) > eps ||
          Math.abs((sl.cx + sl.hw) - (t.l + t.w)) > eps || Math.abs((sl.cy + sl.hh) - (t.t + t.h)) > eps) return false;
      return f.l >= t.l - eps && f.t >= t.t - eps &&
        (f.l + f.w) <= (t.l + t.w) + eps && (f.t + f.h) <= (t.t + t.h) + eps &&
        f.contentProgress < 0.02 && f.sourceOpacity > 0.98 &&
        Math.abs(this.kick.value) < eps && Math.abs(this.sourceKick.value) < eps &&
        f.smoothing < eps && f.lensProgress < 0.02;
    }
    advance(dt) {
      if (!this.initialized || this.settled) return false;
      let rem = clamp(dt, 0, 0.04);
      while (rem > 0) {
        this.applyActions();
        const nextAct = Math.min(
          (this.expanded && !this.corrApplied) ? GM_CORRECTION_DELAY : Infinity,
          !this.lensReleased ? this.opticalReleaseDelay() : Infinity,
          !this.smoothingReleased ? (this.expanded ? GM_SMOOTHING_RELEASE_DELAY : GM_ABSORB_SMOOTH_DELAY) : Infinity,
          (!this.expanded && !this.closeKickReleased) ? GM_ABSORB_EJECTEE_UNKICK_DELAY : Infinity,
          (!this.expanded && !this.srcKickReleased) ? GM_ABSORB_SRC_UNKICK_DELAY : Infinity
        );
        const step = Math.min(rem, Math.max(0, nextAct - this.elapsed));
        if (step <= 0) { this.applyActions(); continue; }
        for (let i = 0; i < this.channels.length; i++) this.channels[i].advance(step, false);
        this.elapsed += step; rem -= step;
      }
      this.applyActions();
      const nextFrame = this.computeFrame();
      const doneTimeline = this.smoothingReleased && (this.expanded || this.srcKickReleased);
      const isDone = doneTimeline && (this.channels.every((c) => c.isSettled) || (!this.expanded && this.visuallyCollapsed(nextFrame)));
      if (isDone) {
        this.elapsed = Math.max(this.elapsed, GM_SMOOTHING_RELEASE_DELAY);
        this.applyActions();
        for (let i = 0; i < this.channels.length; i++) this.channels[i].finish();
        this.frame = this.computeFrame();
        this.isExpandedSettled = this.expanded;
        this.settled = true;
        return false;
      }
      this.frame = nextFrame;
      return true;
    }
    portalZoomScale() {
      const hf = clamp((this.portalZoomRefH - 215) / 305, 0, 1);
      return 1.65 + (1.2 - 1.65) * hf;
    }
    computeFrame() {
      const scIn = Math.max(0.001, this.incomingScale.value);
      const bw = Math.max(1, this.w.value * scIn);
      const bh = Math.max(1, this.h.value * scIn);
      const bx = this.x.value;
      const by = this.y.value + this.kick.value * scIn;
      const scSrc = Math.max(0.01, this.sourceScale.value);
      const sw = Math.max(1, this.sourceW.value * scSrc);
      const sh = Math.max(1, this.sourceH.value * scSrc);
      const sx = this.sourceX.value;
      const sy = this.sourceY.value + this.sourceKick.value * scSrc;
      const sr = Math.min(sw, sh) * 0.5;
      const rx = clamp(this.radiusX.value * scIn, 0, bw * 0.5);
      const ry = clamp(this.radiusY.value * scIn, 0, bh * 0.5);
      const cProg = clamp(this.content.value, 0, 1);
      const sProg = clamp(this.srcContent.value, 0, 1);
      const pZoom = 1 + (this.portalZoomScale() - 1) * this.portalBlur.value;
      return {
        l: bx - bw * 0.5, t: by - bh * 0.5, w: bw, h: bh,
        rx, ry, r: Math.min(rx, ry),
        contentProgress: cProg,
        lensProgress: clamp(this.lens.value, 0, 1),
        sourceLobe: { cx: sx, cy: sy, hw: sw * 0.5, hh: sh * 0.5, w: sw, h: sh, rx: sr, ry: sr, r: sr },
        smoothing: Math.max(0, this.smoothing.value),
        sourceOpacity: sProg,
        sourceBlur: 4 * (1 - sProg),
        sourceZoom: pZoom,
        contentBlur: 4 * (1 - cProg),
        contentZoom: pZoom,
        portalBlur: 4 * Math.max(0, this.portalBlur.value),
        lensHeight: Math.max(0, this.lensHeight.value),
        lensAmount: -Math.max(this.displacement.value, 0.001),
      };
    }
  }

  // Glasmio LiquidMenuPortalShader 64x64 4-level static SVG <feDisplacementMap> bank
  let textLensReady = false;
  const TEXT_LENS_SCALES = [8, 18, 30, 44];
  function ensureTextLensFilters() {
    if (textLensReady || !defsEl || typeof document === 'undefined') return;
    textLensReady = true;
    const sz = 64;
    const cv = document.createElement('canvas');
    cv.width = sz; cv.height = sz;
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    const img = ctx.createImageData(sz, sz);
    const data = img.data;
    for (let y = 0; y < sz; y++) {
      const v = ((y + 0.5) / sz) * 2 - 1;
      for (let x = 0; x < sz; x++) {
        const u = ((x + 0.5) / sz) * 2 - 1;
        const r = Math.max(Math.abs(u), Math.abs(v), Math.hypot(u, v) * 0.92);
        let dx = 0, dy = 0;
        if (r > 0.50) {
          const t = clamp((1.0 - r) / 0.50, 0, 1);
          const m = Math.pow(1.0 - Math.sqrt(Math.max(0, 1.0 - (1.0 - t) * (1.0 - t))), 0.82);
          const len = Math.max(0.0001, Math.hypot(u, v));
          dx = -(u / len) * m;
          dy = -(v / len) * m;
        }
        const idx = (y * sz + x) * 4;
        data[idx] = clamp(Math.round(128 + dx * 127), 0, 255);
        data[idx + 1] = clamp(Math.round(128 + dy * 127), 0, 255);
        data[idx + 2] = 128;
        data[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    const dataUrl = cv.toDataURL('image/png');
    const ns = 'http://www.w3.org/2000/svg';
    const frag = document.createDocumentFragment();
    for (let i = 0; i < TEXT_LENS_SCALES.length; i++) {
      const f = document.createElementNS(ns, 'filter');
      f.setAttribute('id', `lgTextLens_${i + 1}`);
      f.setAttribute('x', '-10%'); f.setAttribute('y', '-10%');
      f.setAttribute('width', '120%'); f.setAttribute('height', '120%');
      f.setAttribute('color-interpolation-filters', 'sRGB');
      const feImg = document.createElementNS(ns, 'feImage');
      feImg.setAttribute('href', dataUrl);
      feImg.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', dataUrl);
      feImg.setAttribute('preserveAspectRatio', 'none');
      feImg.setAttribute('result', 'lmap');
      const feDisp = document.createElementNS(ns, 'feDisplacementMap');
      feDisp.setAttribute('in', 'SourceGraphic');
      feDisp.setAttribute('in2', 'lmap');
      feDisp.setAttribute('scale', String(TEXT_LENS_SCALES[i]));
      feDisp.setAttribute('xChannelSelector', 'R');
      feDisp.setAttribute('yChannelSelector', 'G');
      f.append(feImg, feDisp);
      frag.appendChild(f);
    }
    // Exact Glasmio NativeControlLens.kt optical filter suite (shared by iPhone GlassTabBar & iPad GlassPadTabBar):
    // A) #lgDockAccentRefract / #lgPadAccentRefract: pure 1-node 2-stage -normal caustic wall reflection (ZERO muddy halo!)
    // B) #lgDockLensBg / #lgPadLensBg: pure 1-node zero-blur backdrop dome refraction (bends dock border & page behind pill!)
    const cw = 96, ch = 56;
    const ccv = document.createElement('canvas');
    ccv.width = cw; ccv.height = ch;
    const cctx = ccv.getContext('2d');
    const bgcv = document.createElement('canvas');
    bgcv.width = 64; bgcv.height = 40;
    const bgctx = bgcv.getContext('2d');
    if (cctx && bgctx) {
      const halfW = cw * 0.5, halfH = ch * 0.5, rad = halfH;
      const straightHalf = Math.max(0, halfW - rad);
      const capSdfNormal = (px, py, sh, r) => {
        const qx = Math.max(0, Math.abs(px) - sh);
        const qy = Math.abs(py);
        const dist = Math.hypot(qx, qy);
        const sd = dist - r;
        if (dist > 0.001) return [sd, (px >= 0 ? 1 : -1) * (qx / dist), (py >= 0 ? 1 : -1) * (qy / dist)];
        return [sd, 0, py >= 0 ? 1 : -1];
      };
      const dispMap = (sd, nx, ny, bezel) => {
        const depth = Math.max(0, -sd);
        const u = clamp(depth / bezel, 0, 1);
        const m = 1.0 - Math.sqrt(clamp(u * (2.0 - u), 0, 1));
        return [nx * m, ny * m];
      };

      // A) Exact Glasmio NativeControlLens 2-stage -normal caustic fold (visually verified vs f_007!):
      //    Strictly ZERO inside depth >= 0.16*ch (center 68% is 100% razor-sharp & undistorted!),
      //    while the outer 16% rim ring produces the vivid curved blue caustic wall reflection!
      const cimg = cctx.createImageData(cw, ch);
      const cd = cimg.data;
      const bezel1 = 0.16 * ch, amt1 = -0.20 * ch;
      const bezel2 = 0.16 * ch, amt2 = -0.24 * ch;
      const maxDispPx = 0.28 * ch;
      for (let y = 0; y < ch; y++) {
        const py = y + 0.5 - halfH;
        for (let x = 0; x < cw; x++) {
          const px = x + 0.5 - halfW;
          const [sd0, nx0, ny0] = capSdfNormal(px, py, straightHalf, rad);
          let dxNorm = 0, dyNorm = 0;
          if (sd0 <= 0.5 && -sd0 < bezel1) {
            const [m1x, m1y] = dispMap(sd0, nx0, ny0, bezel1);
            const q1x = px + m1x * amt1, q1y = py + m1y * amt1;
            const [sd1, nx1, ny1] = capSdfNormal(q1x, q1y, straightHalf, rad);
            const [m2x, m2y] = dispMap(sd1, nx1, ny1, bezel2);
            const q2x = q1x + m2x * amt2, q2y = q1y + m2y * amt2;
            dxNorm = clamp((q2x - px) / maxDispPx, -1, 1);
            dyNorm = clamp((q2y - py) / maxDispPx, -1, 1);
          }
          const idx = (y * cw + x) * 4;
          cd[idx] = clamp(Math.round(128 + dxNorm * 127), 0, 255);
          cd[idx + 1] = clamp(Math.round(128 + dyNorm * 127), 0, 255);
          cd[idx + 2] = 128;
          cd[idx + 3] = 255;
        }
      }
      cctx.putImageData(cimg, 0, 0);
      const capUrl = ccv.toDataURL('image/png');

      // B) Exact 1:1 Glasmio NativeControlLens.kt two-stage optical composition:
      //    Stage 2 (lensInner): q = p + n(p) * (-amtInner * m(d(p) / bezelInner))
      //    Stage 1 (nativeControlBelow): r = q + n(q) * (+amtBelow * m(d(q) / bezelBelow))
      //    Produces silky-smooth C1 continuous transition (zero cliff/断层!) on Dock & smooth curved U-wrap on Switch!
      const buildGlasmioLensMap = (w, h, refH, bezelInnerFrac, amtInnerFrac, bezelBelowDp, amtBelowDp) => {
        bgcv.width = w; bgcv.height = h;
        const hw = w * 0.5, hh = h * 0.5, radB = hh, shB = Math.max(0, hw - radB);
        const pxPerDp = h / refH;
        const bezelInner = bezelInnerFrac * h;
        const amtInner = amtInnerFrac * h;
        const bezelBelow = bezelBelowDp * pxPerDp;
        const amtBelow = amtBelowDp * pxPerDp;
        const dxArr = new Float32Array(w * h);
        const dyArr = new Float32Array(w * h);
        let maxAbs = 0.001;
        for (let y = 0; y < h; y++) {
          const py = y + 0.5 - hh;
          for (let x = 0; x < w; x++) {
            const px = x + 0.5 - hw;
            const [sd0, nx0, ny0] = capSdfNormal(px, py, shB, radB);
            if (sd0 <= 0.5) {
              const [m1x, m1y] = dispMap(sd0, nx0, ny0, bezelInner);
              const qx = px - m1x * amtInner;
              const qy = py - m1y * amtInner;
              const [sd1, nx1, ny1] = capSdfNormal(qx, qy, shB, radB);
              const [m2x, m2y] = dispMap(sd1, nx1, ny1, bezelBelow);
              const rx = qx + m2x * amtBelow;
              const ry = qy + m2y * amtBelow;
              const dx = rx - px, dy = ry - py;
              const pIdx = y * w + x;
              dxArr[pIdx] = dx;
              dyArr[pIdx] = dy;
              const adx = Math.abs(dx), ady = Math.abs(dy);
              if (adx > maxAbs) maxAbs = adx;
              if (ady > maxAbs) maxAbs = ady;
            }
          }
        }
        const img = bgctx.createImageData(w, h);
        const d = img.data;
        for (let i = 0; i < w * h; i++) {
          const idx = i * 4;
          d[idx] = clamp(Math.round(128 + (dxArr[i] / maxAbs) * 127), 0, 255);
          d[idx + 1] = clamp(Math.round(128 + (dyArr[i] / maxAbs) * 127), 0, 255);
          d[idx + 2] = 128;
          d[idx + 3] = 255;
        }
        bgctx.putImageData(img, 0, 0);
        // SVG feDisplacementMap offset = scale * (channel/255 - 0.5) => exact scale = 2 * maxAbsDp
        return { url: bgcv.toDataURL('image/png'), scale: (2 * maxAbs) / pxPerDp };
      };
      // NativeControlLens.kt L240-241 & L823-891 verbatim:
      // TabBarIndicator: lensInner=(0.10H, -0.15H), below=(36dp, +9dp)
      // SwitchThumb:     lensInner=(0.18H, -0.30H), below=(36dp, +9dp)
      const dockLensMap = buildGlasmioLensMap(192, 118, 59, 0.10, 0.15, 36, 9);
      const padLensMap = buildGlasmioLensMap(172, 104, 52, 0.10, 0.15, 36, 9);
      const swLensMap = buildGlasmioLensMap(192, 128, 38.3, 0.18, 0.30, 36, 9);

      // C) Exact FlClash prism_ui (shaders/liquid_glass.frag L438-455) optical profiles:
      //    1) Raised backdrop lens (LiquidGlassStyle.lens: refraction=-4.3, bevel=5.5, dispersion=0)
      //    2) Foreground LensContent (LiquidGlassStyle.lensContent: refraction=+8.0, bevel=11.2, dispersion=1.5)
      const smoothstep = (e0, e1, x) => {
        const t = clamp((x - e0) / Math.max(1e-6, e1 - e0), 0, 1);
        return t * t * (3 - 2 * t);
      };
      const buildPrismLensMap = (w, h, refH, refractionDp, bevelDp) => {
        bgcv.width = w; bgcv.height = h;
        const hw = w * 0.5, hh = h * 0.5, radB = hh, shB = Math.max(0, hw - radB);
        const pxPerDp = h / refH;
        const halfMinorDp = refH * 0.5;
        const dxArr = new Float32Array(w * h);
        const dyArr = new Float32Array(w * h);
        let maxAbs = 0.001;
        for (let y = 0; y < h; y++) {
          const py = y + 0.5 - hh;
          for (let x = 0; x < w; x++) {
            const px = x + 0.5 - hw;
            const [sdPx, nx, ny] = capSdfNormal(px, py, shB, radB);
            if (sdPx <= 0.5) {
              const insetDp = Math.max(0, -sdPx) / pxPerDp;
              let dxDp = 0, dyDp = 0;
              if (refractionDp < 0) {
                // liquid_glass.frag L445-446: outward raised lens rim draw-out
                const amp = (-refractionDp) * smoothstep(0, bevelDp, insetDp) * (1.0 - smoothstep(bevelDp, halfMinorDp, insetDp));
                dxDp = nx * amp;
                dyDp = ny * amp;
              } else {
                // liquid_glass.frag L450-452: circular bevel inward pull
                const rise = clamp(1.0 - insetDp / bevelDp, 0, 1);
                const depth = Math.min(refractionDp, halfMinorDp) * (1.0 - Math.sqrt(Math.max(0, 1.0 - rise * rise)));
                dxDp = -nx * depth;
                dyDp = -ny * depth;
              }
              const pIdx = y * w + x;
              dxArr[pIdx] = dxDp;
              dyArr[pIdx] = dyDp;
              const adx = Math.abs(dxDp), ady = Math.abs(dyDp);
              if (adx > maxAbs) maxAbs = adx;
              if (ady > maxAbs) maxAbs = ady;
            }
          }
        }
        const img = bgctx.createImageData(w, h);
        const d = img.data;
        for (let i = 0; i < w * h; i++) {
          const idx = i * 4;
          d[idx] = clamp(Math.round(128 + (dxArr[i] / maxAbs) * 127), 0, 255);
          d[idx + 1] = clamp(Math.round(128 + (dyArr[i] / maxAbs) * 127), 0, 255);
          d[idx + 2] = 128;
          d[idx + 3] = 255;
        }
        bgctx.putImageData(img, 0, 0);
        return { url: bgcv.toDataURL('image/png'), scale: 2 * maxAbs };
      };
      const flSegBgMap = buildPrismLensMap(180, 114, 56.57, -4.3, 5.5);
      const flSegContentMap = buildPrismLensMap(180, 114, 56.57, 8.0, 11.2);

      const appendDispFilter = (id, url, fw, fh, dispScale, useObjBox = true, chromatic = false) => {
        const f = document.createElementNS(ns, 'filter');
        f.setAttribute('id', id);
        if (useObjBox) {
          f.setAttribute('x', '0%'); f.setAttribute('y', '0%');
          f.setAttribute('width', '100%'); f.setAttribute('height', '100%');
        } else {
          f.setAttribute('filterUnits', 'userSpaceOnUse');
          f.setAttribute('x', '0'); f.setAttribute('y', '0');
          f.setAttribute('width', String(fw)); f.setAttribute('height', String(fh));
        }
        f.setAttribute('color-interpolation-filters', 'sRGB');
        const feImg = document.createElementNS(ns, 'feImage');
        if (!useObjBox) {
          feImg.setAttribute('x', '0'); feImg.setAttribute('y', '0');
          feImg.setAttribute('width', String(fw)); feImg.setAttribute('height', String(fh));
        }
        feImg.setAttribute('href', url);
        feImg.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', url);
        feImg.setAttribute('preserveAspectRatio', 'none');
        feImg.setAttribute('result', 'dmap');
        f.appendChild(feImg);
        if (chromatic) {
          const mkDisp = (sc, res) => {
            const d = document.createElementNS(ns, 'feDisplacementMap');
            d.setAttribute('in', 'SourceGraphic'); d.setAttribute('in2', 'dmap');
            d.setAttribute('scale', String(sc));
            d.setAttribute('xChannelSelector', 'R'); d.setAttribute('yChannelSelector', 'G');
            d.setAttribute('result', res);
            return d;
          };
          const mkMat = (inp, vals, res) => {
            const m = document.createElementNS(ns, 'feColorMatrix');
            m.setAttribute('in', inp); m.setAttribute('type', 'matrix');
            m.setAttribute('values', vals); m.setAttribute('result', res);
            return m;
          };
          const sR = dispScale * 1.07, sG = dispScale, sB = dispScale * 0.93;
          const dR = mkDisp(sR, 'dR'), dG = mkDisp(sG, 'dG'), dB = mkDisp(sB, 'dB');
          const mR = mkMat('dR', '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0', 'cR');
          const mG = mkMat('dG', '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0', 'cG');
          const mB = mkMat('dB', '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0', 'cB');
          const b1 = document.createElementNS(ns, 'feBlend');
          b1.setAttribute('in', 'cR'); b1.setAttribute('in2', 'cG'); b1.setAttribute('mode', 'screen'); b1.setAttribute('result', 'cRG');
          const b2 = document.createElementNS(ns, 'feBlend');
          b2.setAttribute('in', 'cRG'); b2.setAttribute('in2', 'cB'); b2.setAttribute('mode', 'screen');
          f.append(dR, mR, dG, mG, dB, mB, b1, b2);
          frag.appendChild(f);
          filters[id] = {
            maxD: dispScale, baseScale: dispScale, tier: 'lens', filterEl: f, feImgEl: feImg,
            dispEls: [{ el: dR, base: sR }, { el: dG, base: sG }, { el: dB, base: sB }],
            lastBlend: 1, lastW: fw, lastH: fh, lastScale: dispScale,
          };
        } else {
          const feDisp = document.createElementNS(ns, 'feDisplacementMap');
          feDisp.setAttribute('in', 'SourceGraphic');
          feDisp.setAttribute('in2', 'dmap');
          feDisp.setAttribute('scale', String(dispScale));
          feDisp.setAttribute('xChannelSelector', 'R');
          feDisp.setAttribute('yChannelSelector', 'G');
          f.appendChild(feDisp);
          frag.appendChild(f);
          filters[id] = { maxD: dispScale, baseScale: dispScale, tier: 'lens', filterEl: f, feImgEl: feImg, dispEl: feDisp, lastBlend: 1, lastW: fw, lastH: fh, lastScale: dispScale };
        }
      };
      // userSpaceOnUse on foreground caustic filters prevents Chromium's objectBoundingBox child-width stretch bug!
      appendDispFilter('lgDockAccentRefract', capUrl, 96, 59, 34, false, false);
      appendDispFilter('lgPadAccentRefract', capUrl, 86, 52, 28, false, false);
      appendDispFilter('lgDockLensBg', dockLensMap.url, 96, 59, Number(dockLensMap.scale.toFixed(2)), true, true);
      appendDispFilter('lgPadLensBg', padLensMap.url, 86, 52, Number(padLensMap.scale.toFixed(2)), true, true);
      appendDispFilter('lgSwitchLensBg', swLensMap.url, 58, 38.3, Number(swLensMap.scale.toFixed(2)), true, false);
      // FlClash prism_ui SegmentedControl thumb: dispersion = 0 on backdrop (segmented_control.dart L664),
      // subtle chromatic dispersion on foreground LensContent (liquid_glass.dart L309)
      appendDispFilter('lgFlSegLensBg', flSegBgMap.url, 120, 56.57, Number(flSegBgMap.scale.toFixed(2)), true, false);
      appendDispFilter('lgFlSegContentRefract', flSegContentMap.url, 120, 56.57, Number(flSegContentMap.scale.toFixed(2)), false, true);
    }
    defsEl.appendChild(frag);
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
        <stop offset="0%" stop-color="rgba(255,255,255,0.74)"/>
        <stop offset="50%" stop-color="rgba(255,255,255,0.22)"/>
        <stop offset="100%" stop-color="rgba(255,255,255,0.58)"/>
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
      </linearGradient>
      <linearGradient id="lgPearSpecTop" x1="0%" y1="0%" x2="90%" y2="100%">
        <stop offset="0%" stop-color="rgba(255,255,255,0.98)"/>
        <stop offset="32%" stop-color="rgba(255,255,255,0.42)"/>
        <stop offset="68%" stop-color="rgba(255,255,255,0.12)"/>
        <stop offset="100%" stop-color="rgba(255,255,255,0.74)"/>
      </linearGradient>
      <linearGradient id="lgPearDarkBot" x1="15%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="rgba(0,0,0,0.0)"/>
        <stop offset="55%" stop-color="rgba(0,0,0,0.14)"/>
        <stop offset="100%" stop-color="rgba(0,0,0,0.44)"/>
      </linearGradient>`;
    svg.appendChild(defsEl);
    document.body.prepend(svg);

    // Calibrated optical filters with iOS 27 3-tier visibility curves:
    // - tier:'fixed'   (Slider, Switch, Magnifier): constant crystal-clear optics
    // - tier:'regular' (Menus, Search, Buttons, iOS 27 bar): full iOS 27 Clear -> Frosted visibility curve
    // - tier:'dock'    (Floating Dock & MiniPlayer): subtle ~1/4 amplitude visibility response
    // Lazy built-in filter definitions: materialized on first applyGlass() use so startup has ZERO Canvas/PNG stall!
    Object.assign(builtinFilterCfgs, {
      lgSlider: { w: 60, h: 36, r: 18, bezel: 10, thick: 68, ior: 1.50, blur: 0, sat: 4.2, specOp: 0.46, refr: 1.0, chromatic: true, tier: 'fixed' },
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
      lgDock: { w: 303, h: 52, r: 26, bezel: 22, thick: 124, ior: 1.56, blur: 0, sat: 4.6, specOp: 0.42, refr: 1.48, rimBoost: 1.20, tier: 'dock' },
      lgDockMerged: { w: 362, h: 52, r: 26, bezel: 22, thick: 126, ior: 1.56, blur: 0, sat: 4.6, specOp: 0.42, refr: 1.48, rimBoost: 1.20, tier: 'dock' },
      lgDockOrb: { w: 52, h: 52, r: 26, bezel: 20, thick: 122, ior: 1.56, blur: 0, sat: 4.6, specOp: 0.42, refr: 1.46, rimBoost: 1.20, tier: 'dock' },
      lgDockSearch: { w: 302, h: 52, r: 26, bezel: 22, thick: 124, ior: 1.56, blur: 0, sat: 4.6, specOp: 0.42, refr: 1.46, rimBoost: 1.20, tier: 'dock' },
      lgDockLens: { w: 82, h: 46, r: 23, bezel: 10, thick: 84, ior: 1.54, blur: 0, sat: 4.4, specOp: 0.50, refr: 1.05, rimBoost: 1.22, chromatic: true, tier: 'fixed' },
      lgMiniFull: { w: 362, h: 50, r: 25, bezel: 22, thick: 124, ior: 1.56, blur: 0, sat: 4.6, specOp: 0.42, refr: 1.46, rimBoost: 1.20, tier: 'dock' },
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

  // Exact Glasmio GlassDiffusion.kt implementation (0.0 = Clear, 0.5 = Default, 1.0 = Tinted):
  // - lowerDiffusionFactor(d) = clamp(2 * d, 0, 1)
  // - upperDiffusionFactor(d) = clamp((d - 0.5) * 2, 0, 1)
  // - regularGlassDiffusionFaceFill(isDark, d):
  //     Dark:  d <= 0.5 -> alpha 0 (crystal clear dark glass); d > 0.5 -> rgb(32,32,32) alpha 0..0.50
  //     Light: d < 0.5  -> white alpha 0..0.20;               d >= 0.5 -> white alpha 0.20..0.50
  // - clearGlassDiffusionBlurRadius + clearGlassDiffusionFillRadius:
  //     d < 0.5 -> blur ramps 0 -> 4.0px; d >= 0.5 -> ramps 4.0px -> 12.0px
  function glassDiffusionLabel(v) {
    const d = clamp(v, 0, 1);
    if (Math.abs(d - 0.5) < 0.025) return 'Default';
    if (d <= 0.15) return 'Clear';
    if (d >= 0.85) return 'Tinted';
    return `${Math.round(d * 100)}%`;
  }
  function snapGlassDiffusionDetent(v) {
    const d = clamp(v, 0, 1);
    return Math.abs(d - 0.5) < 0.02 ? 0.5 : d;
  }

  function setTint(v, opts = {}) {
    ensureInit();
    globalTint = clamp(v, 0, 1);
    const d = globalTint;
    const isLight = globalTheme === 'light' || (typeof document !== 'undefined' && document.body.classList.contains('light'));
    const lower = clamp(2 * d, 0, 1);
    const upper = clamp((d - 0.5) * 2, 0, 1);

    // Glasmio GlassDiffusion.kt blur schedule:
    // Clear (0) -> 0px blur; Default (0.5) -> 4.0px (dock 1.25px); Tinted (1.0) -> 12.0px (dock 3.75px)
    const regBlurRaw = d < 0.5 ? 4.0 * lower : 4.0 + 8.0 * upper;
    const regBlur = Math.round(regBlurRaw * 4) / 4;
    const dockBlur = Math.round((d < 0.5 ? 1.25 * lower : 1.25 + 2.5 * upper) * 4) / 4;
    currentRegBlur = regBlur;
    currentDockBlur = dockBlur;

    // Glasmio GlassDiffusion.kt regularGlassDiffusionFillWeights + FaceFill:
    // In Dark mode, darken = 0.9 * regularMinMaxScale(d) >= 0.675 even at d=0 (Clear!),
    // giving a smoked dark-glass filter at 0% Clear (image_38c3e7.jpg) and ramping to rich Tinted frost at 100%!
    const faceRgb = isLight ? '255, 255, 255' : (d <= 0.5 ? '16, 16, 20' : '26, 26, 30');
    const alpha = isLight
      ? (d < 0.5 ? 0.06 + 0.18 * lower : 0.24 + 0.30 * upper)
      : (d <= 0.5 ? 0.34 + 0.10 * lower : 0.44 + 0.24 * upper);
    const menuAlpha = isLight
      ? (d < 0.5 ? 0.08 + 0.18 * lower : 0.26 + 0.30 * upper)
      : (d <= 0.5 ? 0.38 + 0.10 * lower : 0.48 + 0.24 * upper);
    const subAlpha = clamp(menuAlpha + 0.04, 0, 0.76);
    const btnAlpha = isLight
      ? clamp(alpha * 0.85, 0.04, 0.52)
      : (d <= 0.5 ? 0.30 + 0.10 * lower : 0.40 + 0.22 * upper);
    const dockAlpha = isLight
      ? (d < 0.5 ? 0.08 + 0.16 * lower : 0.24 + 0.26 * upper)
      : (d <= 0.5 ? 0.36 + 0.10 * lower : 0.46 + 0.20 * upper);

    // Glasmio regularGlassDiffusionRollOff: highlight & rim visibility soften cleanly from Clear -> Tinted
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty('--lg-glass-rgb', faceRgb);
    rootStyle.setProperty('--lg-glass-tint-alpha', alpha.toFixed(3));
    rootStyle.setProperty('--lg-menu-tint-alpha', menuAlpha.toFixed(3));
    rootStyle.setProperty('--lg-sub-tint-alpha', subAlpha.toFixed(3));
    rootStyle.setProperty('--lg-btn-tint-alpha', btnAlpha.toFixed(3));
    rootStyle.setProperty('--lg-dock-tint-alpha', dockAlpha.toFixed(3));
    rootStyle.setProperty('--lg-glass-rim', isLight
      ? `rgba(255, 255, 255, ${lerp(0.84, 0.60, d).toFixed(2)})`
      : `rgba(255, 255, 255, ${lerp(0.28, 0.16, d).toFixed(2)})`);
    rootStyle.setProperty('--lg-dock-rim', isLight
      ? `rgba(255, 255, 255, ${lerp(0.82, 0.66, d).toFixed(2)})`
      : `rgba(255, 255, 255, ${lerp(0.26, 0.18, d).toFixed(2)})`);

    const blurKey = `${regBlur}|${dockBlur}`;
    if (blurKey !== lastQuantBlur) {
      lastQuantBlur = blurKey;
      Object.values(filters).forEach((f) => {
        if (!f.blurEl) return;
        if (f.tier === 'regular') f.blurEl.setAttribute('stdDeviation', regBlur.toFixed(2));
        else if (f.tier === 'dock') f.blurEl.setAttribute('stdDeviation', dockBlur.toFixed(2));
      });
    }
    if (!opts || !opts.silent) tintListeners.forEach((fn) => fn(globalTint, upper > 0 ? 0.5 + 0.5 * upper : 0.5 * lower));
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

    // Exact Glasmio GlassControls.kt GlasmioSwitch geometry:
    // Track = 63 x 28 px; Resting thumb = 37 x 24 px (2px inset, 22px travel)
    // Pressed/Dragged thumb = 58 x 38.33 px (1.568x width, 1.597x height -> overflows track!)
    const travel = 22;
    const restW = 37, restH = 24;
    const liftedW = 58, liftedH = 38.33;
    const initOn = binding ? !!binding.value : (opts.isOn ?? true);
    const st = { on: initOn, down: false, force: false, holdLg: false, sx: 0, sr: initOn ? 1 : 0, moved: false, pid: -1 };
    let holdTid = 0, lastKey = '', lastGlass = false;
    // Exact Glasmio DampedDragAnimation.kt springs for SwitchThumb:
    // value: zeta=0.75, k=438.65 -> c=31.4; lift: zeta=0.625, k=541.54 -> c=29.1 (crisp Q-bounce!);
    // unlift: zeta=0.70, k=157.91 -> c=17.6 (plush elastic settle!)
    const sx = new Spring(initOn ? 1 : 0, 439, 31.4);
    const liftS = new Spring(0, 542, 29.1);

    function syncTargets() {
      const act = st.down || st.force || st.holdLg;
      liftS.k = act ? 542 : 158;
      liftS.c = act ? 29.1 : 17.6;
      liftS.set(act ? 1 : 0);
      wake();
    }
    const unsubBind = binding ? binding.subscribe((v) => { st.on = !!v; sx.set(st.on ? 1 : 0); wake(); }) : null;
    const onAccent = () => { lastKey = ''; wake(); };
    accentListeners.add(onAccent);

    const tickUpdater = () => {
      const r = clamp(sx.v, 0, 1);
      const lift = clamp(liftS.v, 0, 1.12);
      const pressFrac = clamp(lift, 0, 1);
      const isLight = globalTheme === 'light' || document.body.classList.contains('light');
      const isLifted = pressFrac > 0.015;
      // Exact Glasmio GlassControls.kt L209-211 velocity squash & stretch:
      const vel = clamp(sx.vel / 12, -0.35, 0.35);
      const velSx = 1 / (1 - clamp(vel * 0.75, -0.20, 0.20));
      const velSy = 1 - clamp(vel * 0.25, -0.20, 0.20);
      const curW = lerp(restW, liftedW, lift) * velSx;
      const curH = lerp(restH, liftedH, lift) * velSy;
      const cx = 2 + restW * 0.5 + r * travel;
      const cy = 14;
      const k = `${cx.toFixed(2)}|${curW.toFixed(2)}|${curH.toFixed(2)}|${pressFrac.toFixed(3)}|${switchAccentHex}|${isLight ? 1 : 0}`;
      if (k === lastKey) return; lastKey = k;

      const offRgb = isLight ? [197, 197, 199] : [89, 89, 94];
      const onRgb = switchAccentRgb;
      track.style.backgroundColor = `rgb(${Math.round(lerp(offRgb[0], onRgb[0], r))},${Math.round(lerp(offRgb[1], onRgb[1], r))},${Math.round(lerp(offRgb[2], onRgb[2], r))})`;

      const left = cx - curW * 0.5;
      const top = cy - curH * 0.5;
      thumb.style.width = `${curW.toFixed(2)}px`;
      thumb.style.height = `${curH.toFixed(2)}px`;
      thumb.style.borderRadius = `${(Math.min(curW, curH) * 0.5).toFixed(2)}px`;
      thumb.style.transform = `translate3d(${left.toFixed(2)}px, ${top.toFixed(2)}px, 0)`;
      thumb.style.setProperty('--sw-lift', pressFrac.toFixed(3));
      // Solid white at rest -> crystal clear refractive glass when pressed/dragged!
      const whiteAlpha = lerp(1.0, isLight ? 0.06 : 0.02, Math.pow(pressFrac, 0.72));
      thumb.style.backgroundColor = `rgba(255, 255, 255, ${whiteAlpha.toFixed(3)})`;
      thumb.classList.toggle('is-lifted', isLifted);

      if (isLifted) {
        ensureTextLensFilters();
        setFilterBlend('lgSwitchLensBg', pressFrac);
        if (!lastGlass) {
          lastGlass = true;
          if (supportsSvgBackdrop) {
            thumb.style.backdropFilter = 'url(#lgSwitchLensBg) saturate(1.25) brightness(1.06)';
            thumb.style.webkitBackdropFilter = 'url(#lgSwitchLensBg) saturate(1.25) brightness(1.06)';
          }
        }
      } else if (lastGlass) {
        lastGlass = false;
        setFilterBlend('lgSwitchLensBg', 0);
        thumb.style.backdropFilter = '';
        thumb.style.webkitBackdropFilter = '';
      }
    };
    updaters.add(tickUpdater);

    const rel = (e, cancel = false) => {
      if (!st.down) return;
      if (st.pid >= 0) { try { track.releasePointerCapture(st.pid); } catch (_) {} st.pid = -1; }
      const prev = st.on, dx = e ? Math.abs(e.clientX - st.sx) : 0;
      if (!cancel) {
        if (!st.moved && dx < 5) st.on = !st.on;
        else if (st.moved) st.on = sx.t >= 0.5;
      }
      sx.set(st.on ? 1 : 0); st.down = false; clearTimeout(holdTid);
      if (st.on !== prev) {
        st.holdLg = true;
        holdTid = setTimeout(() => { st.holdLg = false; syncTargets(); }, 180);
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
      st.sx = e.clientX; st.sr = sx.v; st.moved = false;
      try { track.setPointerCapture(e.pointerId); } catch (_) {}
      syncTargets();
    }, evOpts);
    track.addEventListener('pointermove', (e) => {
      if (!st.down) return;
      if (e.pointerType === 'mouse' && e.buttons === 0) { rel(null, true); return; }
      const cssScale = Math.max(0.5, (track.getBoundingClientRect().width || 63) / 63);
      if (Math.abs(e.clientX - st.sx) >= 5) st.moved = true;
      sx.set(clamp(st.sr + (e.clientX - st.sx) / (travel * cssScale), 0, 1)); wake();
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
      sx.destroy(); liftS.destroy();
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
    rimSvg.setAttribute('class', 'lg-menu-glass-rim');
    const rimSpec = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    rimSpec.setAttribute('fill', 'none');
    rimSpec.setAttribute('stroke', 'rgba(255, 255, 255, 0.16)');
    rimSpec.setAttribute('stroke-width', '1');
    rimSvg.append(rimSpec);
    const sourceHasGlass = !isDrop;
    const subCard = document.createElement('div'); subCard.className = 'lg-sub-card';
    if (sourceHasGlass) {
      mainCard.append(ghost, inner, rimSvg);
      platter.append(mainCard, subCard);
    } else {
      mainCard.append(inner, rimSvg);
      platter.append(mainCard, ghost, subCard);
    }
    document.body.appendChild(platter);

    let items = opts.items || [];
    let selectedValue = opts.selectedValue ?? null;
    let menuRows = [], rowCenters = [], rowEdgeDist = [], lastRowBlurQ = [], rowsDirty = false;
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
      menuRows = Array.from(inner.children);
      rowCenters = [];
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

    // Synchronized WWDC25-2 Co-Inflation Springs (mass = 1.0):
    // - 0-33ms:  compact bean/orb anticipation
    // - +33ms:   progY (H) launches k=94 c=12.2 (+7.4% overshoot @440ms)
    // - +68ms:   progX (W) launches k=96 c=12.8 (only 35ms behind H! +6.2% overshoot @480ms -> co-inflated!)
    // - liftS:   continuous center-of-mass momentum (+22px away from anchor -> soft settle, ZERO edge dead-lock!)
    // - shapeS:  independent superellipse/taper spring (n=2.0 orb -> convex pear -> obovate -> 26px rect)
    // - Close:   360-385ms (k=145/155, c=20.6/21.2), rounds back into orb before landing on '+' button!
    // Glasmio AnimationKit V2 Menu Motion (iOS 27.2.1 24B156: speed=0.7, eject 0.75/0.5, absorb 0.8/0.7, kick -80/+40)
    const menuMotion = new GlasmioMenuMotion();
    const subProg = new Spring(0, 280, 24.0, 0.9);
    const matBlendS = new Spring(0, 150, 24.5);
    const elScale = new Spring(1, 460, 26), elX = new Spring(0, 460, 26), elY = new Spring(0, 460, 26);
    const elSx = new Spring(1, 440, 22), elSy = new Spring(1, 440, 22);

    let isOpen = false, subOpen = false, pillTid = 0, slideGesture = null, hoveredEl = null, pendingAction = null;
    let cachedTargetAlpha = 0.21, cachedIsLight = false, lastInnerFilter = '', curMfId = '', yieldedSiblings = [];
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
      mainCard.style.transformOrigin = 'center center';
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
      isOpen = next;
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
        platter.style.height = `${fullH}px`;
        mainCard.style.width = `${fullW}px`;
        mainCard.style.height = `${fullH}px`;
        rimSvg.style.opacity = '0';
        cachedIsLight = globalTheme === 'light' || document.body.classList.contains('light');
        const rawAlpha = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--lg-menu-tint-alpha'));
        cachedTargetAlpha = Number.isFinite(rawAlpha) ? rawAlpha : (cachedIsLight ? 0.24 : 0.21);
        ensureTextLensFilters();
        lastInnerFilter = '';
        inner.querySelectorAll('.hovered, .pressed').forEach((el) => el.classList.remove('hovered', 'pressed'));
        platter.classList.remove('ready');
        syncPortalPosition();

        const mfId = `lgMenu_${fullW}x${fullH}`;
        curMfId = mfId;
        if (!filters[mfId]) {
          registerFilter(mfId, { w: fullW, h: fullH, r: 34, bezel: 30, thick: 136, ior: 1.54, blur: 0, sat: 4.4, specOp: 0.46, refr: 1.42, rimBoost: 1.20, tier: 'regular' });
        }
        matBlendS.snap(0);
        setFilterBlend(mfId, 0);
        applyGlass(mainCard, mfId, { fixed: true, initiallyHidden: false });
        setGlassActive(mainCard, true);
        mainCard.style.background = `rgba(var(--lg-glass-rgb), ${cachedTargetAlpha.toFixed(3)})`;
        mainCard.style.borderColor = `rgba(255, 255, 255, ${cachedIsLight ? '0.28' : '0.14'})`;
        mainCard.style.boxShadow = cachedIsLight
          ? '0 14px 34px rgba(0, 0, 0, 0.14), inset 1px 1.5px 1.5px rgba(255, 255, 255, 0.68), inset -1px -1.5px 1.5px rgba(255, 255, 255, 0.22)'
          : '0 14px 34px rgba(0, 0, 0, 0.34), inset 1px 1.5px 1.5px rgba(255, 255, 255, 0.24), inset -1px -1.5px 1.5px rgba(255, 255, 255, 0.08)';
        platter.style.visibility = 'visible';
        trigger.style.pointerEvents = 'none';

        clearTimeout(pillTid);
        yieldedSiblings.forEach((el) => el.classList.remove('lg-toolbar-yield'));
        yieldedSiblings = [];
        if (anchor.parentElement && !isDrop) {
          Array.from(anchor.parentElement.children).forEach((sib) => {
            if (sib !== anchor && sib.nodeType === 1) {
              sib.classList.add('lg-toolbar-yield');
              yieldedSiblings.push(sib);
            }
          });
        }
        if (!menuMotion.initialized || menuMotion.settled) {
          menuMotion.init(
            { l: anchorRelX, t: anchorRelY, w: anchorW, h: anchorH },
            { l: 0, t: 0, w: fullW, h: fullH },
            34,
            openUp
          );
        }
        menuMotion.retarget(true);
      } else {
        setSubOpen(false);
        yieldedSiblings.forEach((el) => el.classList.remove('lg-toolbar-yield'));
        yieldedSiblings = [];
        elScale.set(1); elX.set(0); elY.set(0); elSx.set(1); elSy.set(1);
        trigger.style.pointerEvents = 'auto';
        lastInnerFilter = '';
        inner.querySelectorAll('.hovered, .pressed').forEach((el) => el.classList.remove('hovered', 'pressed'));
        platter.classList.remove('ready');
        clearTimeout(pillTid);
        matBlendS.set(0);
        menuMotion.retarget(false);
      }
      lastKey = '';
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

    const tickUpdater = (dt = 0.016) => {
      const stillMoving = menuMotion.initialized && !menuMotion.settled ? menuMotion.advance(dt) : false;
      const f = menuMotion.frame;
      const sp = clamp(subProg.v, 0, 1.04), spc = clamp(sp, 0, 1);
      if (!f) return false;

      const key = `${isOpen ? 1 : 0}|${subOpen ? 1 : 0}|${menuMotion.settled ? 1 : 0}|${matBlendS.v.toFixed(3)}|${f.l.toFixed(1)}|${f.t.toFixed(1)}|${f.w.toFixed(1)}|${f.h.toFixed(1)}|${f.r.toFixed(1)}|${f.smoothing.toFixed(1)}|${f.sourceLobe.cx.toFixed(1)}|${f.sourceLobe.cy.toFixed(1)}|${f.contentProgress.toFixed(3)}|${f.lensProgress.toFixed(3)}|${spc.toFixed(3)}|${elX.v.toFixed(1)}|${elY.v.toFixed(1)}|${elScale.v.toFixed(3)}`;
      if (key === lastKey) return stillMoving;
      lastKey = key;

      if (!isOpen && menuMotion.settled) {
        if (pendingAction) { const act = pendingAction; pendingAction = null; act(); }
        trigger.style.opacity = '1';
        trigger.style.pointerEvents = 'auto';
        trigger.style.transform = 'none';
        platter.style.visibility = 'hidden';
        platter.classList.remove('ready');
        mainCard.style.opacity = '0';
        mainCard.style.clipPath = 'none';
        mainCard.style.left = '0px';
        mainCard.style.top = '0px';
        mainCard.style.width = `${fullW}px`;
        mainCard.style.height = `${fullH}px`;
        rimSvg.style.opacity = '0';
        ghost.style.visibility = 'hidden';
        inner.style.transform = 'none';
        inner.style.opacity = '1';
        if (lastInnerFilter !== 'none') { inner.style.filter = 'none'; lastInnerFilter = 'none'; }
        subCard.style.visibility = 'hidden';
        subCard.style.pointerEvents = 'none';
        setGlassActive(mainCard, false);
        mainCard.style.backdropFilter = 'none';
        mainCard.style.webkitBackdropFilter = 'none';
        setGlassActive(subCard, false);
        return false;
      }

      platter.style.visibility = 'visible';

      if (isOpen && f.contentProgress > 0.90 && !platter.classList.contains('ready')) {
        platter.classList.add('ready');
      } else if (!isOpen && platter.classList.contains('ready')) {
        platter.classList.remove('ready');
      }

      // Exact Glasmio LiquidMenuMorphSurface.kt L226-253 renderedSourceBlend handoff:
      // Smoothly transfers ownership to the live trigger button at the end of close with zero pop or capsule linger!
      const blend = menuMotion.renderedSourceBlend;
      const surfaceAlpha = 1 - blend;
      trigger.style.opacity = blend.toFixed(3);
      if (blend > 0.005 && f.sourceLobe) {
        // LiquidMenuMorphSurface.kt L211-215: rendered source rides sourceLobe bounds 1:1 (zero double-image or jump!)
        const sl = f.sourceLobe;
        const tdx = sl.cx - (anchorRelX + anchorW * 0.5);
        const tdy = sl.cy - (anchorRelY + anchorH * 0.5);
        const tsx = clamp(sl.w / Math.max(1, anchorW), 0.25, 1.5);
        const tsy = clamp(sl.h / Math.max(1, anchorH), 0.25, 1.5);
        trigger.style.transformOrigin = 'center center';
        trigger.style.transform = `translate3d(${tdx.toFixed(2)}px, ${tdy.toFixed(2)}px, 0) scale(${tsx.toFixed(4)}, ${tsy.toFixed(4)})`;
      } else {
        trigger.style.transform = 'none';
      }

      const isMorphing = !menuMotion.isExpandedSettled;
      const cardSx = elScale.v * elSx.v;
      const cardSy = elScale.v * elSy.v;
      // Tight-bbox live-bevel rendering:
      // #mfId uses filterUnits="objectBoundingBox", so sizing mainCard directly to the live morph bbox
      // lets real bevel refraction, specular edge highlight, border & shadow stay ACTIVE throughout
      // the entire animation (ZERO end-of-animation material snap!).
      let boxL = 0, boxT = 0;

      mainCard.style.transform = `translate3d(${elX.v.toFixed(2)}px, ${elY.v.toFixed(2)}px, 0) scale(${cardSx.toFixed(4)}, ${cardSy.toFixed(4)})`;

      const settledBorderAlpha = cachedIsLight ? 0.28 : 0.14;
      const applySettledShadow = (a) => {
        mainCard.style.boxShadow = cachedIsLight
          ? `0 14px 34px rgba(0, 0, 0, ${(0.14 * a).toFixed(3)}), inset 1px 1.5px 1.5px rgba(255, 255, 255, ${(0.68 * a).toFixed(3)}), inset -1px -1.5px 1.5px rgba(255, 255, 255, ${(0.22 * a).toFixed(3)})`
          : `0 14px 34px rgba(0, 0, 0, ${(0.34 * a).toFixed(3)}), inset 1px 1.5px 1.5px rgba(255, 255, 255, ${(0.24 * a).toFixed(3)}), inset -1px -1.5px 1.5px rgba(255, 255, 255, ${(0.08 * a).toFixed(3)})`;
      };

      if (isMorphing) {
        const sl = sourceHasGlass ? f.sourceLobe : null;
        const mainLobeRaw = {
          cx: f.l + f.w * 0.5, cy: f.t + f.h * 0.5,
          hw: Math.max(1, f.w * 0.5), hh: Math.max(1, f.h * 0.5),
          rx: clamp(f.rx, 1, Math.max(1, f.w * 0.5)),
          ry: clamp(f.ry, 1, Math.max(1, f.h * 0.5)),
        };
        const effSmooth = sourceHasGlass ? f.smoothing : 0;
        const hasVisibleSrc = Boolean(sl && sl.hw > 1 && sl.hh > 1 && !isOutgoingBuried(sl, mainLobeRaw, mainLobeRaw.rx, mainLobeRaw.ry, effSmooth));
        const needsContour = hasVisibleSrc || effSmooth >= 0.8;

        if (!needsContour) {
          // Single-lobe fast path (100% of Dropdown + settling phase of Popup):
          // Native border-radius + live #mfId bevel refraction + smooth inset rim & shadow on EVERY frame!
          boxL = f.l; boxT = f.t;
          const bw = Math.max(2, f.w), bh = Math.max(2, f.h);
          mainCard.style.left = `${boxL.toFixed(2)}px`;
          mainCard.style.top = `${boxT.toFixed(2)}px`;
          mainCard.style.width = `${bw.toFixed(2)}px`;
          mainCard.style.height = `${bh.toFixed(2)}px`;
          mainCard.style.clipPath = 'none';
          mainCard.style.borderRadius = `${mainLobeRaw.rx.toFixed(2)}px / ${mainLobeRaw.ry.toFixed(2)}px`;
          setGlassActive(mainCard, true);
          const liveBevel = sourceHasGlass ? 1.0 : clamp(f.contentProgress * 1.15, 0, 1);
          setFilterBlend(curMfId, liveBevel);
          if (sourceHasGlass) {
            matBlendS.set(isOpen ? 1 : 0);
            const sb = clamp(matBlendS.v, 0, 1);
            mainCard.style.borderColor = `rgba(255, 255, 255, ${(settledBorderAlpha * sb).toFixed(3)})`;
            applySettledShadow(sb);
            rimSvg.style.opacity = (1 - sb).toFixed(3);
          } else {
            matBlendS.snap(1);
            mainCard.style.borderColor = `rgba(255, 255, 255, ${(settledBorderAlpha * liveBevel).toFixed(3)})`;
            applySettledShadow(liveBevel);
            rimSvg.style.opacity = '0';
          }
        } else {
          // Two-lobe Gaussian liquid fusion path (Popup '+' opening/closing bridge):
          // Zero outer pad so #mfId (objectBoundingBox) bevel refraction & specular rim stay locked
          // directly to the live outer edge with ZERO shift when transitioning to single-lobe!
          matBlendS.snap(0);
          const minL = hasVisibleSrc ? Math.min(f.l, sl.cx - sl.hw) : f.l;
          const minT = hasVisibleSrc ? Math.min(f.t, sl.cy - sl.hh) : f.t;
          const maxR = hasVisibleSrc ? Math.max(f.l + f.w, sl.cx + sl.hw) : (f.l + f.w);
          const maxB = hasVisibleSrc ? Math.max(f.t + f.h, sl.cy + sl.hh) : (f.t + f.h);
          boxL = minL; boxT = minT;
          const bw = Math.max(4, maxR - minL);
          const bh = Math.max(4, maxB - minT);
          mainCard.style.left = `${boxL.toFixed(2)}px`;
          mainCard.style.top = `${boxT.toFixed(2)}px`;
          mainCard.style.width = `${bw.toFixed(2)}px`;
          mainCard.style.height = `${bh.toFixed(2)}px`;

          const mainLobe = {
            cx: mainLobeRaw.cx - boxL, cy: mainLobeRaw.cy - boxT,
            hw: mainLobeRaw.hw, hh: mainLobeRaw.hh,
            rx: mainLobeRaw.rx, ry: mainLobeRaw.ry,
          };
          const srcLobe = hasVisibleSrc ? {
            cx: sl.cx - boxL, cy: sl.cy - boxT,
            hw: sl.hw, hh: sl.hh, rx: sl.rx, ry: sl.ry,
          } : null;
          const dPath = buildLiquidMenuContourPath(mainLobe, srcLobe, effSmooth);
          mainCard.style.clipPath = `path('${dPath}')`;
          rimSvg.setAttribute('viewBox', `0 0 ${bw.toFixed(1)} ${bh.toFixed(1)}`);
          rimSvg.style.overflow = 'visible';
          rimSpec.setAttribute('d', dPath);

          setGlassActive(mainCard, true);
          setFilterBlend(curMfId, 1.0);
          mainCard.style.borderRadius = '0px';
          mainCard.style.borderColor = 'transparent';
          mainCard.style.boxShadow = 'none';
          rimSpec.setAttribute('stroke', cachedIsLight ? 'rgba(255, 255, 255, 0.28)' : 'rgba(255, 255, 255, 0.15)');
          rimSvg.style.opacity = '1';
        }
      } else {
        boxL = 0; boxT = 0;
        mainCard.style.left = '0px';
        mainCard.style.top = '0px';
        mainCard.style.width = `${fullW}px`;
        mainCard.style.height = `${fullH}px`;
        setGlassActive(mainCard, true);
        setFilterBlend(curMfId, 1.0);
        mainCard.style.clipPath = 'none';
        mainCard.style.borderRadius = '34px';
        if (sourceHasGlass) {
          matBlendS.set(1);
          const sb = clamp(matBlendS.v, 0, 1);
          mainCard.style.borderColor = `rgba(255, 255, 255, ${(settledBorderAlpha * sb).toFixed(3)})`;
          applySettledShadow(sb);
          rimSvg.style.opacity = (1 - sb).toFixed(3);
        } else {
          mainCard.style.borderColor = `rgba(255, 255, 255, ${settledBorderAlpha.toFixed(3)})`;
          applySettledShadow(1.0);
          rimSvg.style.opacity = '0';
        }
      }

      // Glasmio LiquidMenuMorphSurface.kt L178-208: source foreground follows sourceLobe center, sourceContentScale, sourceZoom, sourceBlur
      const gOp = f.sourceOpacity * surfaceAlpha;
      ghost.style.visibility = gOp < 0.01 ? 'hidden' : 'visible';
      if (gOp >= 0.01 && f.sourceLobe) {
        const sl = f.sourceLobe;
        const gOffX = (sourceHasGlass && isMorphing) ? -boxL : 0;
        const gOffY = (sourceHasGlass && isMorphing) ? -boxT : 0;
        const gdx = (sl.cx + gOffX) - (anchorRelX + anchorW * 0.5);
        const gdy = (sl.cy + gOffY) - (anchorRelY + anchorH * 0.5);
        const gSc = clamp(menuMotion.sourceContentScale * f.sourceZoom, 0.2, 1.8);
        ghost.style.opacity = gOp.toFixed(3);
        ghost.style.transform = `translate3d(${gdx.toFixed(2)}px, ${gdy.toFixed(2)}px, 0) scale(${gSc.toFixed(4)})`;
        ghost.style.filter = f.sourceBlur > 0.15 ? `blur(${Math.min(4.0, f.sourceBlur).toFixed(2)}px)` : 'none';
      }

      // LiquidMenuMorphSurface.kt L458-466: plain source fades material with contentProgress; glass source stays opaque until renderedSourceBlend
      const matAlpha = sourceHasGlass ? 1.0 : f.contentProgress;
      const baseCardOp = spc > 0.008 ? lerp(1.0, 0.84, spc) : matAlpha;
      mainCard.style.opacity = (baseCardOp * surfaceAlpha).toFixed(3);

      // LiquidMenuMorphSurface.kt L579-596: UNIFORM scale (fit * contentZoom), top-left origin, exact contentProgress & contentBlur
      if (isMorphing) {
        const fit = (f.w / Math.max(1, fullW)) * menuMotion.contentFit;
        const sc = clamp(fit * f.contentZoom, 0.05, 1.8);
        const tx = (f.l - boxL) + f.w * 0.5 * (1 - f.contentZoom);
        const ty = (f.t - boxT) + f.h * 0.5 * (1 - f.contentZoom);
        inner.style.transformOrigin = '0 0';
        inner.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${sc.toFixed(4)}, ${sc.toFixed(4)})`;
        inner.style.opacity = f.contentProgress.toFixed(3);

        const rawBlur = f.contentBlur + f.portalBlur * 0.35;
        const blurQ = rawBlur > 0.15 ? Math.min(4.0, Math.round(rawBlur * 4) / 4) : 0;
        const lensLvl = f.lensProgress > 0.07 ? Math.round(clamp(f.lensProgress, 0, 1) * 4) : 0;
        const nextFilter = ((blurQ > 0 ? `blur(${blurQ.toFixed(2)}px) ` : '') + (lensLvl > 0 ? `url(#lgTextLens_${lensLvl})` : '')).trim() || 'none';
        if (nextFilter !== lastInnerFilter) {
          lastInnerFilter = nextFilter;
          inner.style.filter = nextFilter;
        }
      } else {
        inner.style.transform = 'none';
        inner.style.opacity = '1';
        if (lastInnerFilter !== 'none') {
          inner.style.filter = 'none';
          lastInnerFilter = 'none';
        }
      }

      // 2. 1:1 液态融球 Submenu (sibling of mainCard inside un-composited portal -> REAL Liquid Glass!)
      if (subOpen || spc > 0.008) {
        setGlassActive(subCard, true);
        if (activeSubRowEl) activeSubRowEl.style.opacity = spc > 0.08 ? '0' : '1';

        const tSubW = easeOut(clamp(spc * 1.45, 0, 1));
        const curSubW = lerp(fullW, fullW + subExtraW, tSubW);
        const curSubH = lerp(subRowH, subFullH, sp);
        subCard.style.visibility = 'visible';
        subCard.style.pointerEvents = subOpen ? 'auto' : 'none';
        subCard.style.width = `${curSubW.toFixed(1)}px`;
        subCard.style.height = `${Math.max(subRowH, curSubH).toFixed(1)}px`;
        subCard.style.opacity = clamp(spc * 3.5, 0, 1).toFixed(3);
        subCard.style.transform = `translate3d(${elX.v.toFixed(2)}px, ${elY.v.toFixed(2)}px, 0) scale(${(elScale.v * elSx.v).toFixed(4)}, ${(elScale.v * elSy.v).toFixed(4)})`;

        const subList = subCard.querySelector('.lg-sub-list');
        if (subList) {
          subList.style.transform = spc < 0.99 ? `translate3d(0, ${lerp(-8, 0, spc).toFixed(1)}px, 0) scale(${lerp(0.94, 1, spc).toFixed(4)})` : 'none';
          subList.style.opacity = clamp((spc - 0.08) / 0.75, 0, 1).toFixed(3);
        }
        const headChev = subCard.querySelector('.lg-sub-head .lg-menu-chev');
        if (headChev) headChev.style.transform = `rotate(${(spc * 90).toFixed(1)}deg)`;
      } else {
        if (activeSubRowEl) activeSubRowEl.style.opacity = '1';
        subCard.style.visibility = 'hidden';
        subCard.style.pointerEvents = 'none';
        setGlassActive(subCard, false);
      }
      return stillMoving || matBlendS.dirty;
    };
    updaters.add(tickUpdater);
    const onTintChange = () => {
      cachedIsLight = globalTheme === 'light' || document.body.classList.contains('light');
      const rawA = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--lg-menu-tint-alpha'));
      cachedTargetAlpha = Number.isFinite(rawA) ? rawA : (cachedIsLight ? 0.24 : 0.21);
      if (isOpen) { lastKey = ''; wake(); }
    };
    tintListeners.add(onTintChange);

    trigger.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.stopPropagation(); e.preventDefault();
      if (!isOpen) {
        setOpen(true);
        slideGesture = { startX: e.clientX, startY: e.clientY, downTime: performance.now(), moved: false, fromTrigger: true };
      } else {
        setOpen(false);
      }
    });
    mainCard.addEventListener('pointerdown', (e) => {
      if (!isOpen) return;
      e.stopPropagation(); e.preventDefault();
      if (subOpen) { setSubOpen(false); return; }
      slideGesture = { startX: e.clientX, startY: e.clientY, downTime: performance.now(), moved: true, fromMenu: true };
      elScale.set(1.028); updateHoverAt(e.clientX, e.clientY, true); wake();
    });
    subCard.addEventListener('pointerdown', (e) => {
      if (!isOpen || !subOpen) return;
      e.stopPropagation(); e.preventDefault();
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
      // Glasmio MenuPanelMotion.kt: subtle internal jelly flex + soft tanh shoulder outside bounds
      const softScale = (sc) => { const edge = clamp(sc, 0.9, 1.1), sh = 0.2 / 3; return edge + sh * Math.tanh((sc - edge) * 0.55 / sh); };
      const dtx = e.clientX - slideGesture.startX, dty = e.clientY - slideGesture.startY;
      const inX = dtx - overX, inY = dty - overY;
      const dxFlex = (Math.abs(overX) + Math.abs(inX) / Math.max(1, r.width) * 40) / 6000;
      const dyFlex = (Math.abs(overY) + Math.abs(inY) / Math.max(1, r.height) * 40) / 6000;
      if (overX !== 0 || overY !== 0) {
        const pullX = Math.tanh(overX / 110) * 14, pullY = Math.tanh(overY / 110) * 14;
        elX.set(pullX); elY.set(pullY);
        elSx.set(softScale(1 + Math.abs(pullX) * 0.008 - Math.abs(pullY) * 0.004));
        elSy.set(softScale(1 + Math.abs(pullY) * 0.008 - Math.abs(pullX) * 0.004));
      } else if (slideGesture.fromMenu && (Math.abs(dtx) > 2 || Math.abs(dty) > 2)) {
        elX.set(r.width * dxFlex * Math.sign(dtx));
        elY.set(r.height * dyFlex * Math.sign(dty));
        elSx.set(softScale(1 + dxFlex - dyFlex));
        elSy.set(softScale(1 + dyFlex - dxFlex));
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
      const dispatchAction = (fn) => {
        if (opts.immediateSelect) queueMicrotask(fn);
        else pendingAction = fn;
      };
      if (hoveredEl && allowPick) {
        if (hoveredEl.dataset.subIdx !== undefined) {
          const pItem = items[Number(hoveredEl.dataset.subIdx)];
          setSubOpen(true, pItem, hoveredEl);
        } else if (hoveredEl.classList.contains('lg-sub-head')) {
          setSubOpen(false);
        } else if (hoveredEl.dataset.subChildIdx !== undefined) {
          const ci = Number(hoveredEl.dataset.subChildIdx);
          const child = activeSubChildren[ci];
          dispatchAction(() => {
            if (isDrop) {
              selectedValue = child.value ?? child.label;
              const lbl = trigger.querySelector('.lg-drop-label');
              if (lbl) lbl.textContent = child.label;
              ghost.innerHTML = trigger.innerHTML;
              renderContent();
            }
            if (opts.onSubSelect) opts.onSubSelect(ci, child);
            else if (opts.onSelect) opts.onSelect(-1, child);
          });
          setOpen(false);
        } else if (hoveredEl.dataset.quickIdx !== undefined) {
          const qi = Number(hoveredEl.dataset.quickIdx);
          dispatchAction(() => opts.onQuick && opts.onQuick(qi, opts.quickActions[qi]));
          setOpen(false);
        } else if (hoveredEl.dataset.itemIdx !== undefined) {
          const mi = Number(hoveredEl.dataset.itemIdx);
          const item = items[mi];
          dispatchAction(() => {
            if (isDrop) {
              selectedValue = item.value ?? item.label;
              const lbl = trigger.querySelector('.lg-drop-label');
              if (lbl) lbl.textContent = item.label;
              ghost.innerHTML = trigger.innerHTML;
              renderContent();
            }
            if (opts.onSelect) opts.onSelect(mi, item);
          });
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
      tintListeners.delete(onTintChange);
      yieldedSiblings.forEach((el) => el.classList.remove('lg-toolbar-yield')); yieldedSiblings = [];
      subProg.destroy();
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
      {
        label: '仪表盘',
        icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="2"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="2"/></svg>',
        activeIcon: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="2.5" y="2.5" width="8.5" height="8.5" rx="2.4"/><rect x="13" y="2.5" width="8.5" height="8.5" rx="2.4"/><rect x="2.5" y="13" width="8.5" height="8.5" rx="2.4"/><rect x="13" y="13" width="8.5" height="8.5" rx="2.4"/></svg>',
      },
      {
        label: '探索',
        icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 3v18M3 12h18"/></svg>',
        activeIcon: '<svg viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd" clip-rule="evenodd"><path d="M12 2.2a9.8 9.8 0 1 0 0 19.6 9.8 9.8 0 0 0 0-19.6Zm3.6 6.2-2.2 5.4-5.4 2.2 2.2-5.4 5.4-2.2Zm-3.6 2.5a1.1 1.1 0 1 0 0 2.2 1.1 1.1 0 0 0 0-2.2Z"/></svg>',
      },
      {
        label: '配置',
        icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="3" width="16" height="18" rx="3"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>',
        activeIcon: '<svg viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd" clip-rule="evenodd"><path d="M7 2.5h10a3.5 3.5 0 0 1 3.5 3.5v12a3.5 3.5 0 0 1-3.5 3.5H7A3.5 3.5 0 0 1 3.5 18V6A3.5 3.5 0 0 1 7 2.5Zm1 5.2a.9.9 0 0 0 0 1.8h8a.9.9 0 0 0 0-1.8H8Zm0 3.6a.9.9 0 0 0 0 1.8h8a.9.9 0 0 0 0-1.8H8Zm0 3.6a.9.9 0 0 0 0 1.8h5a.9.9 0 0 0 0-1.8H8Z"/></svg>',
      },
      {
        label: '工具',
        icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1L7 17M17 7l2.1-2.1"/></svg>',
        activeIcon: '<svg viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd" clip-rule="evenodd"><path d="M12 1.8a1.2 1.2 0 0 1 1.2 1.2v1.6a7.5 7.5 0 0 1 2.2.9l1.1-1.1a1.2 1.2 0 1 1 1.7 1.7l-1.1 1.1c.4.7.7 1.4.9 2.2h1.6a1.2 1.2 0 1 1 0 2.4h-1.6a7.5 7.5 0 0 1-.9 2.2l1.1 1.1a1.2 1.2 0 1 1-1.7 1.7l-1.1-1.1a7.5 7.5 0 0 1-2.2.9v1.6a1.2 1.2 0 1 1-2.4 0v-1.6a7.5 7.5 0 0 1-2.2-.9l-1.1 1.1a1.2 1.2 0 1 1-1.7-1.7l1.1-1.1a7.5 7.5 0 0 1-.9-2.2H3a1.2 1.2 0 1 1 0-2.4h1.6c.2-.8.5-1.5.9-2.2L4.4 6.1a1.2 1.2 0 1 1 1.7-1.7l1.1 1.1c.7-.4 1.4-.7 2.2-.9V3A1.2 1.2 0 0 1 12 1.8Zm0 7.2a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z"/></svg>',
      },
    ];
    // Exact Glasmio GlassBottomBar.kt slot geometry:
    // Resting pill width = 29.5% of inner bar width (~100.6px in 341px), step = (1 - pillFrac) / (N - 1)
    // First & last resting pills sit 100% concentric with outer dock semicircles!
    const pillFrac = tabs.length === 4 ? 0.275 : Math.min(1, (1 / tabs.length) * 1.12);
    const stepFrac = tabs.length > 1 ? (1 - pillFrac) / (tabs.length - 1) : 0;
    const renderTabItems = () => tabs.map((t, i) => {
      const leftPct = (i * stepFrac * 100).toFixed(4);
      const widthPct = (pillFrac * 100).toFixed(4);
      return `<div class="lg-dock-tab${i === 0 ? ' is-selected' : ''}${t.activeIcon ? ' has-filled' : ''}" data-tab="${i}" style="left:${leftPct}%;width:${widthPct}%"><span class="lg-tab-ic"><span class="lg-tab-ic-outline">${t.icon}</span>${t.activeIcon ? `<span class="lg-tab-ic-filled">${t.activeIcon}</span>` : ''}</span><span>${t.label}</span></div>`;
    }).join('');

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
      <svg class="lg-dock-fusion-svg" viewBox="0 0 362 76" preserveAspectRatio="none">
        <path class="lg-dock-fusion-path" fill="none" stroke="url(#lgMorphRimGrad)" stroke-width="1.25"/>
      </svg>
      <div class="lg-dock-left">
        <div class="lg-dock-grid">
          <div class="lg-dock-tabs-base">
            ${renderTabItems()}
          </div>
          <div class="lg-dock-lens">
            <div class="lg-dock-lens-refract">
              <div class="lg-dock-lens-grid">
                ${renderTabItems()}
              </div>
            </div>
          </div>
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
    applyGlass(fusionShell, 'lgDockMerged', { fixed: true, initiallyHidden: true });
    const grid = bar.querySelector('.lg-dock-grid');
    const baseGrid = bar.querySelector('.lg-dock-tabs-base');
    const lens = bar.querySelector('.lg-dock-lens');
    const lensRefract = bar.querySelector('.lg-dock-lens-refract');
    const lensGrid = bar.querySelector('.lg-dock-lens-grid');
    const collapsed = bar.querySelector('.lg-dock-collapsed');
    const baseTabEls = [...baseGrid.querySelectorAll('.lg-dock-tab')];
    const lensTabEls = [...lensGrid.querySelectorAll('.lg-dock-tab')];
    const syncSelectedClasses = (hideBaseSelected = true) => {
      for (let i = 0; i < baseTabEls.length; i++) {
        const on = i === sel;
        baseTabEls[i].classList.toggle('is-selected', on);
        lensTabEls[i].classList.toggle('is-selected', on);
        baseTabEls[i].style.opacity = (hideBaseSelected && on) ? '0' : '';
      }
    };
    const searchInput = rightShell.querySelector('input');
    const clearBtn = rightShell.querySelector('.lg-dock-clear');
    const micBtn = rightShell.querySelector('.lg-dock-mic');

    applyGlass(leftShell, 'lgDock', { fixed: true, initiallyHidden: false });
    applyGlass(rightShell, 'lgDockOrb', { fixed: true, initiallyHidden: false });

    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const evOpts = ac ? { signal: ac.signal } : undefined;
    let isMinimized = false, isPlaying = false, lastScrollY = typeof window !== 'undefined' ? window.scrollY : 0;
    if (miniEl) {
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
    let down = false, lastX = 0, prevSign = 0, tapTimer = 0, orbOpenTimer = 0, impactFired = true;
    let lastKey = '', lastLg = null, lastFusing = false, lastFusionKey = '', lastHoleKey = '', lockedInnerW = 297, lockedInnerH = 46;

    const getMetrics = (w = lockedInnerW) => {
      const pw0 = w * pillFrac;
      const step = tabs.length > 1 ? (w - pw0) / (tabs.length - 1) : 0;
      return { pw0, step };
    };

    function syncCollapsed() { const svg = (baseTabEls[sel]?.querySelector('.lg-tab-ic-filled svg') || baseTabEls[sel]?.querySelector('svg')); collapsed.innerHTML = svg ? svg.outerHTML : ''; }
    syncSelectedClasses(true);
    syncCollapsed();

    // Asymmetric 3-state springs matched 1:1 to navigation-drag.gif:
    // - Press inflate: ~70ms snappy lift
    // - Release deflate: ~280ms smooth return to concentric flat inset pill
    // - Search orb press: ~65ms inflate + leftward shift + figure-8 bridge, ~200ms elastic snap-apart
    const initM = getMetrics(lockedInnerW);
    const dxS = new Spring(sel * initM.step, 340, 23), liftS = new Spring(0, 580, 26);
    const jxS = new Spring(1, 300, 15), jyS = new Spring(1, 300, 15);
    const shiftS = new Spring(0, 260, 20), orbPressS = new Spring(0, 640, 28);
    let smoothSpeed = 0;

    const dockTick = () => {
      const lift = clamp(liftS.v, 0, 1.15);
      const pressFrac = clamp(lift, 0, 1.0);
      const speedX = Math.abs(dxS.vel);
      smoothSpeed += (speedX - smoothSpeed) * 0.28;
      // Velocity-driven squash & stretch (matched to f_035 held vs f_007 mid-drag vs f_015 fast swipe):
      // - Held / slow (velNorm -> 0): 1.24x rest pill width, 1.36x innerH (= 1.22x outer bar height, ~7px overflow top & bottom!)
      // - Fast swipe (velNorm -> 1): widens to 1.40x rest pill width, slightly flatter 1.18x innerH
      const velNorm = clamp((smoothSpeed - 35) / 600, 0, 1);
      if (!impactFired && Math.abs(dxS.t - dxS.v) < 12 && speedX > 240) {
        impactFired = true;
        const imp = clamp((speedX - 200) / 560, 0.35, 1.3);
        jxS.vel -= 2.8 * imp; jyS.vel += 3.2 * imp;
      }
      const idleSx = 1.0, idleSy = 1.0;
      // Matched 1:1 to image_38a980.png (rest) & image_38b025.png (lifted H = 1.13x outer bar, ~3.5px top/bottom overflow)
      const liftedSx = lerp(1.16, 1.32, velNorm);
      const liftedSy = lerp(1.28, 1.16, velNorm);
      const baseSx = lerp(idleSx, liftedSx, pressFrac);
      const baseSy = lerp(idleSy, liftedSy, pressFrac);
      const sx = clamp(baseSx * jxS.v, 0.90, 1.40);
      const sy = clamp(baseSy * jyS.v, 0.90, 1.36);
      const lgActive = down || lift > 0.035 || speedX > 14 || Math.abs(jxS.v - 1) > 0.015 || Math.abs(jyS.v - 1) > 0.015;
      const inSearch = bar.classList.contains('search-mode');
      const barShift = (inSearch || isMinimized) ? 0 : clamp(shiftS.v, -4.0, 4.0);

      const orbPress = clamp(orbPressS.v, 0, 1.15);
      const k = `${dxS.v.toFixed(1)}|${sx.toFixed(3)}|${sy.toFixed(3)}|${pressFrac.toFixed(3)}|${barShift.toFixed(2)}|${orbPress.toFixed(3)}|${lgActive ? 1 : 0}|${inSearch ? 1 : 0}|${isMinimized ? 1 : 0}`;
      if (k === lastKey) return; lastKey = k;

      if (!inSearch && !isMinimized && grid.clientWidth >= 200) {
        const widthChanged = Math.abs(grid.clientWidth - lockedInnerW) > 0.5;
        lockedInnerW = grid.clientWidth;
        lockedInnerH = grid.clientHeight || 46;
        if (widthChanged && !down) {
          dxS.set(sel * getMetrics(lockedInnerW).step);
        }
      }
      const innerW = lockedInnerW;
      const innerH = lockedInnerH;
      const { pw0 } = getMetrics(innerW);
      if (lensGrid.style.width !== `${innerW}px`) {
        lensGrid.style.width = `${innerW}px`;
        lensGrid.style.height = `${innerH}px`;
      }

      // Exact pixel-sized stadium capsule (pl, pt, pw, ph, pr) -> 100% identical to baseGrid evenodd holePath!
      const pcx = dxS.v + pw0 * 0.5;
      const pcy = innerH * 0.5;
      const pw = pw0 * sx;
      const ph = innerH * sy;
      const pl = pcx - pw * 0.5;
      const pt = pcy - ph * 0.5;
      const pr = Math.min(pw, ph) * 0.5;

      lens.style.width = `${pw.toFixed(2)}px`;
      lens.style.height = `${ph.toFixed(2)}px`;
      lens.style.borderRadius = `${pr.toFixed(2)}px`;
      lens.style.transform = `translate3d(${pl.toFixed(2)}px, ${pt.toFixed(2)}px, 0)`;
      lens.style.setProperty('--lens-lift', pressFrac.toFixed(3));

      // Smooth Z-elevation shadow proportional to lift (zero shadow at idle, soft floating depth when lifted)
      const isLightNow = globalTheme === 'light' || document.body.classList.contains('light');
      if (pressFrac > 0.01) {
        lens.style.boxShadow = isLightNow
          ? `0 ${(6 * pressFrac).toFixed(1)}px ${(16 * pressFrac).toFixed(1)}px rgba(0, 0, 0, ${(0.12 * pressFrac).toFixed(3)}), 0 ${(1.5 * pressFrac).toFixed(1)}px ${(4 * pressFrac).toFixed(1)}px rgba(0, 0, 0, ${(0.06 * pressFrac).toFixed(3)})`
          : `0 ${(8 * pressFrac).toFixed(1)}px ${(22 * pressFrac).toFixed(1)}px rgba(0, 0, 0, ${(0.28 * pressFrac).toFixed(3)})`;
      } else {
        lens.style.boxShadow = 'none';
      }

      // Pixel-locked accent portal inside the bubble (Glasmio GlassBottomBar.kt L753: 1.16x loupe centered on lens)
      const loupe = lerp(1.0, 1.16, pressFrac);
      const offX = pw * 0.5 - pcx * loupe;
      const offY = ph * 0.5 - pcy * loupe;
      lensGrid.style.transform = `translate3d(${offX.toFixed(2)}px, ${offY.toFixed(2)}px, 0) scale(${loupe.toFixed(4)})`;

      if (lgActive) {
        const qpl = Math.round(pl), qpt = Math.round(pt), qpw = Math.round(pw), qph = Math.round(ph), qpr = Math.round(pr);
        const hKey = `${qpl}|${qpt}|${qpw}|${qph}`;
        if (hKey !== lastHoleKey) {
          lastHoleKey = hKey;
          const holePath = `M -40 -40 H ${innerW + 40} V ${innerH + 40} H -40 Z M ${qpl + qpr} ${qpt} H ${qpl + qpw - qpr} A ${qpr} ${qpr} 0 0 1 ${qpl + qpw} ${qpt + qpr} V ${qpt + qph - qpr} A ${qpr} ${qpr} 0 0 1 ${qpl + qpw - qpr} ${qpt + qph} H ${qpl + qpr} A ${qpr} ${qpr} 0 0 1 ${qpl} ${qpt + qph - qpr} V ${qpt + qpr} A ${qpr} ${qpr} 0 0 1 ${qpl + qpr} ${qpt} Z`;
          baseGrid.style.clipPath = `path(evenodd, '${holePath}')`;
        }
        // Sync userSpaceOnUse caustic filter box 1:1 to live lens [0..pw, 0..ph] (zero child-width stretch!)
        syncLensFilterBox('lgDockAccentRefract', pw, ph, 0.56 * ph * pressFrac);
        setFilterBlend('lgDockLensBg', pressFrac);
      }

      // Exact 1:1 Glasmio navigation-drag.gif CASDF sticking (gap = 7px, k = 8.0):
      // - Rest (f_000/f_019/f_062): bar 0..347, orb cx=384 R=30 (gap=7px), dBridge = +1.50 -> 100% separate!
      // - Dock press/drag (f_007/f_015/f_035): bar subtly inflates (~1.032x, +4.5px each side) + drag momentum -> delicate liquid kiss!
      // - Search orb press (f_070/f_078): orbR 30->38.6 (1.287x) AND orbCx shifts left 384->378 (-6px) -> deep crisp figure-8 neck!
      const useUnified = !inSearch && !isMinimized;
      if (useUnified) {
        // Exact Glasmio GlassBottomBar.kt navigationPlatterPressScale:
        // Whole dock platter + ALL icons & labels lift/scale smoothly together (1.0 -> 1.036x)!
        const barScale = 1 + 0.036 * pressFrac;
        const barPuff = 303 * (barScale - 1) * 0.5;
        const barR = 26 * barScale;
        const barLeft = barShift - barPuff;
        const barW = 303 * barScale;
        const orbR = 26 + orbPress * 7.5;
        const orbScale = orbR / 26;
        const orbShiftX = -5.2 * orbPress;
        const orbCx = 336 + orbShiftX;
        const fusionK = 7.6;
        leftShell.style.transform = barScale > 1.0005
          ? `translate3d(${barShift.toFixed(2)}px, 0, 0) scale(${barScale.toFixed(4)})`
          : (Math.abs(barShift) > 0.05 ? `translate3d(${barShift.toFixed(2)}px, 0, 0)` : '');
        rightShell.style.transform = orbPress > 0.005
          ? `translate3d(${orbShiftX.toFixed(2)}px, 0, 0) scale(${orbScale.toFixed(4)})`
          : '';
        // Fast gap check: only activate SVG clip-path fusion layer when the pill & search orb actually kiss!
        // When separated (98% of the time), native border-radius hardware clips run at full 60/120fps with zero mask pass.
        const gap = (orbCx - orbR) - (barLeft + barW);
        const isFusingNow = gap < fusionK * 0.55;
        if (isFusingNow) {
          const fKey = `${(barLeft * 2) | 0}|${(barW * 2) | 0}|${(orbCx * 2) | 0}|${(orbR * 2) | 0}|${(barR * 2) | 0}`;
          if (fKey !== lastFusionKey) {
            lastFusionKey = fKey;
            const dPath = buildDockFusionPath(barLeft, barW, orbCx, orbR, fusionK, barR);
            fusionShell.style.clipPath = `path('${dPath}')`;
            fusionPath.setAttribute('d', dPath);
          }
          if (!lastFusing) {
            lastFusing = true;
            bar.classList.add('is-fusing');
            fusionShell.style.visibility = 'visible';
            fusionShell.style.opacity = '1';
            fusionSvg.style.opacity = '1';
            setGlassActive(fusionShell, true);
            setGlassActive(leftShell, false);
            setGlassActive(rightShell, false);
          }
        } else if (lastFusing) {
          lastFusing = false;
          lastFusionKey = '';
          bar.classList.remove('is-fusing');
          fusionShell.style.visibility = 'hidden';
          fusionSvg.style.opacity = '0';
          setGlassActive(fusionShell, false);
          setGlassActive(leftShell, true);
          setGlassActive(rightShell, true);
        }
      } else {
        leftShell.style.transform = '';
        rightShell.style.transform = '';
        if (lastFusing) {
          lastFusing = false;
          lastFusionKey = '';
          bar.classList.remove('is-fusing');
          fusionShell.style.visibility = 'hidden';
          fusionSvg.style.opacity = '0';
          setGlassActive(fusionShell, false);
        }
        setGlassActive(leftShell, true);
        setGlassActive(rightShell, true);
      }

      if (lgActive !== lastLg) {
        lastLg = lgActive;
        lens.classList.toggle('is-lifted', lgActive);
        if (lgActive) {
          ensureTextLensFilters();
          syncLensFilterBox('lgDockAccentRefract', pw, ph, 0.56 * ph * pressFrac);
          setFilterBlend('lgDockLensBg', pressFrac);
          lensRefract.style.filter = 'url(#lgDockAccentRefract)';
          if (supportsSvgBackdrop) {
            lens.style.backdropFilter = 'url(#lgDockLensBg) saturate(1.22) brightness(1.08)';
            lens.style.webkitBackdropFilter = 'url(#lgDockLensBg) saturate(1.22) brightness(1.08)';
          }
          syncSelectedClasses(false);
        } else {
          lensRefract.style.filter = 'none';
          lens.style.backdropFilter = '';
          lens.style.webkitBackdropFilter = '';
          baseGrid.style.clipPath = 'none';
          syncLensFilterBox('lgDockAccentRefract', pw0, innerH, 0);
          setFilterBlend('lgDockLensBg', 0);
          syncSelectedClasses(true);
        }
      }
    };
    updaters.add(dockTick);

    function commitTab(nextIdx) {
      const target = clamp(nextIdx, 0, tabs.length - 1);
      if (target !== sel) {
        sel = target;
        syncSelectedClasses(!lastLg);
        syncCollapsed();
        if (binding) binding.value = sel;
        if (opts.onSelect) opts.onSelect(sel, tabs[sel]);
      }
    }
    function updateFromX(clientX, isDrag) {
      const r = grid.getBoundingClientRect(), innerW = r.width || lockedInnerW;
      const { pw0, step } = getMetrics(innerW);
      const localX = clientX - r.left;
      const idx = step > 0.5 ? clamp(Math.round((localX - pw0 * 0.5) / step), 0, tabs.length - 1) : 0;
      if (idx !== hoverIdx) {
        const jump = idx - hoverIdx;
        hoverIdx = idx;
        impactFired = false;
        if (Math.abs(jump) >= 1) shiftS.vel += jump * 54;
      }
      if (isDrag) {
        const rawX = localX - pw0 * 0.5;
        const maxX = Math.max(0, innerW - pw0);
        let clampedX = rawX;
        if (rawX < 0) clampedX = Math.max(-14, rawX * 0.28);
        else if (rawX > maxX) clampedX = maxX + Math.min(14, (rawX - maxX) * 0.28);
        dxS.set(clampedX);
      } else {
        dxS.set(hoverIdx * step);
      }
    }

    function syncSearchTail() {
      const hasVal = searchInput.value.length > 0;
      clearBtn.classList.toggle('visible', hasVal);
      micBtn.classList.toggle('hidden', hasVal);
    }
    function setSearchMode(open) {
      clearTimeout(orbOpenTimer);
      bar.classList.toggle('search-mode', open);
      shiftS.set(0); orbPressS.set(0);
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
      down = true;
      liftS.k = 580; liftS.c = 26;
      liftS.set(1);
      lastX = e.clientX; pressStartX = e.clientX; pressStartY = e.clientY; prevSign = 0;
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
      const absDx = Math.abs(dx);
      if (absDx > 2) shiftS.set(clamp(dx * 0.24, -4.0, 4.0));
      const sign = dx > 2.5 ? 1 : (dx < -2.5 ? -1 : 0);
      if (sign !== 0 && prevSign !== 0 && sign !== prevSign && absDx > 3.5) {
        jxS.vel -= 2.4; jyS.vel += 2.8;
      }
      if (sign !== 0) prevSign = sign;
      const fastDrag = Math.pow(clamp((absDx - 7) / 26, 0, 1), 1.2) * 0.20;
      jxS.set(1 + fastDrag); jyS.set(1 - fastDrag * 0.62);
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
      const innerW = Math.max(120, br.width - 6);
      const { pw0, step } = getMetrics(innerW);
      const tabCenterX = br.left + 3 + tabIdx * step + pw0 * 0.5;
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
      hoverIdx = sel;
      dxS.set(sel * getMetrics(lockedInnerW).step);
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
      dxS.set(sel * getMetrics(lockedInnerW).step); shiftS.set(0);
      tapTimer = setTimeout(() => {
        liftS.k = 210; liftS.c = 21;
        liftS.set(0); jxS.set(1); jyS.set(1); wake();
      }, 45);
      wake();
    };
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((ev) => leftShell.addEventListener(ev, relDock));

    let orbDownTime = 0, orbWasHeld = false;
    const relOrb = () => {
      orbPressS.k = 280; orbPressS.c = 20;
      orbPressS.set(0);
      wake();
    };
    rightShell.addEventListener('pointerdown', (e) => {
      if (bar.classList.contains('search-mode')) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      clearTimeout(orbOpenTimer);
      orbDownTime = performance.now();
      orbWasHeld = false;
      orbPressS.k = 640; orbPressS.c = 28;
      orbPressS.set(1);
      wake();
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => rightShell.addEventListener(ev, () => {
      if (orbDownTime && performance.now() - orbDownTime >= 180) orbWasHeld = true;
      relOrb();
    }));
    rightShell.addEventListener('click', (e) => {
      e.stopPropagation();
      if (orbWasHeld) { orbWasHeld = false; relOrb(); return; }
      if (!bar.classList.contains('search-mode')) {
        // Brief 110ms window so a quick tap also displays the figure-8 liquid kiss before expanding search
        orbPressS.k = 640; orbPressS.c = 28; orbPressS.set(1); wake();
        clearTimeout(orbOpenTimer);
        orbOpenTimer = setTimeout(() => setSearchMode(true), 110);
      } else {
        searchInput.focus();
      }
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
      syncSelectedClasses(!lastLg);
      syncCollapsed();
      dxS.set(sel * getMetrics(lockedInnerW).step);
      wake();
    };
    view.resetThemeCache = () => { lastLg = null; lastCtxKey = ''; lastKey = ''; wake(); };
    view.destroy = () => {
      clearTimeout(tapTimer);
      clearTimeout(ctxTimer);
      clearTimeout(orbOpenTimer);
      ac?.abort();
      updaters.delete(dockTick);
      updaters.delete(ctxTick);
      dxS.destroy(); liftS.destroy(); jxS.destroy(); jyS.destroy(); shiftS.destroy(); orbPressS.destroy(); ctxProg.destroy();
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
     FlClash prism_ui SegmentedControl (1:1 Physics & Optics + Original Compact
     Width & Resting Liquid Glass Appearance)
     Exported as GlassPadTabBar (and alias GlassSegmentedControl)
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
    const count = Math.max(1, tabs.length);

    // FlClash prism_ui/lib/segmented_control.dart spring & geometry constants
    const TRACK_H = 48;               // Original compact pill height (48px, inset 3px, resting thumb 42px)
    const INSET = 3;
    const THUMB_H = TRACK_H - INSET * 2; // 42px
    const RATIO = 36 / 28;            // FlClash _ratio = 1.285714
    const LIFT_X = 10 * RATIO;        // ~12.86px per side on lift
    const LIFT_Y = 7 * RATIO;         // ~9.0px per side on lift (42 + 18 = 60px lifted)
    const REACH = 10;                 // _reach overdrag past end centers
    const LIFT_DISTANCE = 25 * RATIO; // 32.14px auto-lift threshold on tap-slide
    const STRETCH_GAIN = 1.2e-4;
    const STRETCH_AREA = 1.07;
    const LIFT_K = 600, LIFT_C = 48;
    const FOLLOW_K = 500, FOLLOW_C = 39;
    const SLIDE_K = 240.25, SLIDE_C = 26.35;
    const WIDTH_K = 320, WIDTH_C = 32;
    const STRETCH_K = 162, STRETCH_C = 7.6;
    const DIM_K = 169, DIM_C = 26;
    const MAX_SUBSTEP = 0.004;

    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const evOpts = ac ? { signal: ac.signal } : undefined;

    const stage = document.createElement('div');
    stage.className = 'lg-pad-stage' + ((opts.bare || opts.hideBody) ? ' bare' : '');
    const topBar = document.createElement('div');
    topBar.className = 'lg-pad-top';

    const track = document.createElement('div');
    track.className = 'lg-flseg-track';
    track.setAttribute('role', 'tablist');
    applyGlass(track, 'lgPadPill');

    // Layer 1: OutsideLens base labels (clipped with evenodd hole around live lens)
    const baseRow = document.createElement('div');
    baseRow.className = 'lg-flseg-base';

    // Layer 2: Thumb (original subtle translucent resting pill -> FlClash clear raised liquid glass on lift)
    const thumb = document.createElement('div');
    thumb.className = 'lg-flseg-thumb';
    const thumbFill = document.createElement('div');
    thumbFill.className = 'lg-flseg-fill';
    const thumbRim = document.createElement('div');
    thumbRim.className = 'lg-flseg-rim';

    // Layer 3: Inside-lens labels with LensContent foreground refraction
    const lensRefract = document.createElement('div');
    lensRefract.className = 'lg-flseg-lens-refract';
    const lensRow = document.createElement('div');
    lensRow.className = 'lg-flseg-lens-labels';
    lensRefract.appendChild(lensRow);

    thumb.append(thumbFill, lensRefract, thumbRim);
    track.append(baseRow, thumb);

    const body = document.createElement('div');
    body.className = 'lg-pad-body';
    const bodyTitle = document.createElement('div');
    bodyTitle.style.cssText = 'font-family:var(--lg-sf-display);font-size:22px;font-weight:700;margin-bottom:6px;';
    const bodyDesc = document.createElement('div');
    bodyDesc.style.cssText = 'font-size:13.5px;color:var(--lg-sub);line-height:1.55;max-width:520px;margin:0 auto;';
    body.append(bodyTitle, bodyDesc);

    let sel = binding ? clamp(binding.value, 0, count - 1) : 0;
    const baseTabEls = [];
    const lensTabEls = [];
    const dimVals = new Float32Array(count).fill(1);
    const dimVels = new Float32Array(count).fill(0);

    tabs.forEach((t, i) => {
      const bte = document.createElement('div');
      bte.className = 'lg-flseg-seg' + (i === sel ? ' active' : '');
      bte.setAttribute('role', 'tab');
      bte.setAttribute('aria-selected', i === sel ? 'true' : 'false');
      bte.textContent = t.label;
      baseRow.appendChild(bte);
      baseTabEls.push(bte);

      const lte = document.createElement('div');
      lte.className = 'lg-flseg-seg' + (i === sel ? ' active' : '');
      lte.textContent = t.label;
      lensRow.appendChild(lte);
      lensTabEls.push(lte);
    });

    function syncBody() {
      const t = tabs[sel];
      bodyTitle.textContent = t.label;
      bodyDesc.textContent = t.description || `当前处于 FlClash「${t.label}」视图。按住滑块拖动或点击远距标签，可体验 prism_ui 4ms 子步弹簧、恒定面积速度挤压拉伸与透明凸透镜抬升折射。`;
    }

    // Per-tab measured geometry (exact original compact widths)
    let trackW = 0;
    let tabCenters = new Float32Array(count);
    let tabWidths = new Float32Array(count);
    let x = 0, vx = 0;
    let wCur = 64, vw = 0;
    let lift = 0, vlift = 0;
    let stretch = 1, vstretch = 0;
    let dragging = false, grab = 0, dragGoal = 0, pressedIdx = -1, downLocalX = 0;
    let initializedPos = false;
    let lastK = '', lastGlassActive = null, lastThemeLight = null;
    let curLensW = 64;

    const centerOf = (i) => tabCenters[clamp(i, 0, count - 1)] || 0;
    const widthOf = (i) => tabWidths[clamp(i, 0, count - 1)] || 64;

    function indexAt(px) {
      let best = 0, bestDist = 1e9;
      for (let i = 0; i < count; i++) {
        const d = Math.abs(px - tabCenters[i]);
        if (d < bestDist) { bestDist = d; best = i; }
      }
      return best;
    }

    function measureTrack(snapIfNeeded = false) {
      const tw = track.clientWidth;
      if (tw <= 0) return false;
      let changed = Math.abs(tw - trackW) > 0.5;
      trackW = tw;
      for (let i = 0; i < count; i++) {
        const el = baseTabEls[i];
        const ew = Math.max(40, el.offsetWidth);
        const ec = INSET + el.offsetLeft + ew * 0.5;
        if (Math.abs(ew - tabWidths[i]) > 0.5 || Math.abs(ec - tabCenters[i]) > 0.5) changed = true;
        tabWidths[i] = ew;
        tabCenters[i] = ec;
      }
      if (!initializedPos || (snapIfNeeded && !dragging && Math.abs(vx) < 0.1)) {
        x = centerOf(sel);
        vx = 0;
        wCur = widthOf(sel);
        vw = 0;
        initializedPos = true;
      }
      if (changed) lastK = '';
      return true;
    }

    function syncSelectedAria() {
      for (let i = 0; i < count; i++) {
        const isSel = i === sel;
        baseTabEls[i].classList.toggle('active', isSel);
        baseTabEls[i].setAttribute('aria-selected', isSel ? 'true' : 'false');
        lensTabEls[i].classList.toggle('active', isSel);
      }
    }

    function commitTab(idx) {
      const next = clamp(idx, 0, count - 1);
      if (next !== sel) {
        sel = next;
        syncSelectedAria();
        syncBody();
        if (binding) binding.value = sel;
        if (opts.onSelect) opts.onSelect(sel, tabs[sel]);
      }
      wake();
    }

    const unsubBind = binding ? binding.subscribe((v) => { if (v !== sel) commitTab(v); }) : null;

    track.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      measureTrack(false);
      const rect = track.getBoundingClientRect();
      const localX = e.clientX - rect.left;
      downLocalX = localX;
      try { track.setPointerCapture(e.pointerId); } catch (_) {}
      if (Math.abs(localX - x) <= curLensW * 0.5) {
        dragging = true;
        grab = localX - x;
        dragGoal = x;
        pressedIdx = -1;
      } else {
        const idx = indexAt(localX);
        pressedIdx = idx !== sel ? idx : -1;
      }
      wake();
    }, evOpts);

    track.addEventListener('pointermove', (e) => {
      if (!dragging && pressedIdx === -1) return;
      const rect = track.getBoundingClientRect();
      const localX = e.clientX - rect.left;
      if (!dragging && pressedIdx !== -1 && Math.abs(localX - downLocalX) > 6) {
        // Promote horizontal drag from any tab seamlessly into thumb drag
        dragging = true;
        grab = 0;
        dragGoal = clamp(localX, centerOf(0) - REACH, centerOf(count - 1) + REACH);
        pressedIdx = -1;
        wake();
        return;
      }
      if (dragging) {
        const minX = centerOf(0) - REACH;
        const maxX = centerOf(count - 1) + REACH;
        dragGoal = clamp(localX - grab, minX, maxX);
        wake();
      } else if (pressedIdx !== -1) {
        const inVert = e.clientY >= rect.top - 12 && e.clientY <= rect.bottom + 12;
        if (!inVert || indexAt(localX) !== pressedIdx) {
          pressedIdx = -1;
          wake();
        }
      }
    }, evOpts);

    const onRelease = (e) => {
      const cancelled = e && (e.type === 'pointercancel' || e.type === 'lostpointercapture' || e.type === 'blur');
      if (dragging) {
        dragging = false;
        if (!cancelled) {
          commitTab(indexAt(dragGoal));
        } else {
          wake();
        }
      } else if (pressedIdx !== -1) {
        const target = pressedIdx;
        pressedIdx = -1;
        if (!cancelled) commitTab(target);
        else wake();
      }
    };
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((ev) => track.addEventListener(ev, onRelease, evOpts));
    if (typeof window !== 'undefined') window.addEventListener('blur', onRelease, evOpts);

    // Exact 1:1 _advance(dt) sub-stepped spring physics from segmented_control.dart
    function advancePhysics(dt) {
      const steps = Math.max(1, Math.ceil(dt / MAX_SUBSTEP));
      const h = dt / steps;
      const goal = dragging ? dragGoal : centerOf(sel);
      const goalW = widthOf(dragging ? indexAt(dragGoal) : sel);
      const posK = dragging ? FOLLOW_K : SLIDE_K;
      const posC = dragging ? FOLLOW_C : SLIDE_C;

      for (let s = 0; s < steps; s++) {
        const liftGoal = (dragging || Math.abs(goal - x) > LIFT_DISTANCE) ? 1 : 0;
        const alift = LIFT_K * (liftGoal - lift) - LIFT_C * vlift;
        vlift += alift * h;
        lift += vlift * h;

        const ax = posK * (goal - x) - posC * vx;
        vx += ax * h;
        x += vx * h;

        const aw = WIDTH_K * (goalW - wCur) - WIDTH_C * vw;
        vw += aw * h;
        wCur += vw * h;

        const stretching = 1 + (STRETCH_GAIN * Math.abs(vx)) / RATIO;
        const astretch = STRETCH_K * (stretching - stretch) - STRETCH_C * vstretch;
        vstretch += astretch * h;
        stretch += vstretch * h;

        for (let i = 0; i < count; i++) {
          const dGoal = (i === pressedIdx) ? 0.2 : 1.0;
          const ad = DIM_K * (dGoal - dimVals[i]) - DIM_C * dimVels[i];
          dimVels[i] += ad * h;
          dimVals[i] += dimVels[i] * h;
        }
      }

      const finalLiftGoal = (dragging || Math.abs(goal - x) > LIFT_DISTANCE) ? 1 : 0;
      let dimSettled = true;
      for (let i = 0; i < count; i++) {
        const dGoal = (i === pressedIdx) ? 0.2 : 1.0;
        if (Math.abs(dGoal - dimVals[i]) > 0.004 || Math.abs(dimVels[i]) > 0.02) {
          dimSettled = false;
        } else {
          dimVals[i] = dGoal;
          dimVels[i] = 0;
        }
      }

      const settled = !dragging &&
        Math.abs(goal - x) < 0.02 && Math.abs(vx) < 0.05 &&
        Math.abs(goalW - wCur) < 0.05 && Math.abs(vw) < 0.1 &&
        Math.abs(finalLiftGoal - lift) < 0.002 && Math.abs(vlift) < 0.01 &&
        Math.abs(stretch - 1) < 0.003 && Math.abs(vstretch) < 0.03 &&
        dimSettled;

      if (settled) {
        x = goal; vx = 0;
        wCur = goalW; vw = 0;
        lift = finalLiftGoal; vlift = 0;
        stretch = 1; vstretch = 0;
      }
      return !settled;
    }

    // IMPORTANT: return `active` (boolean) so global loop() stays alive until springs settle!
    const padTick = (rawDt) => {
      if (!measureTrack(false)) return false;
      const dt = clamp(rawDt || 0.016, 0.001, 0.05);
      const active = advancePhysics(dt);

      const glassLift = clamp(lift, 0, 1);
      const st = clamp(stretch, 0.7, 1.6);
      const trackH = track.clientHeight || TRACK_H;
      const baseThumbH = Math.max(20, trackH - INSET * 2);
      const scaleY = baseThumbH / THUMB_H;
      const liftX = LIFT_X * scaleY;
      const liftY = LIFT_Y * scaleY;
      const pw = Math.max(baseThumbH, (wCur + 2 * liftX * lift) * st);
      const ph = Math.max(baseThumbH * 0.78, (baseThumbH + 2 * liftY * lift) / Math.pow(st, STRETCH_AREA));
      curLensW = pw;

      const pl = x - pw * 0.5;
      const pt = trackH * 0.5 - ph * 0.5;
      const pr = Math.min(pw, ph) * 0.5;
      const isLightNow = globalTheme === 'light' || document.body.classList.contains('light');
      const glassActive = glassLift > 0.008;

      let dimSig = '';
      for (let i = 0; i < count; i++) dimSig += dimVals[i].toFixed(2);
      const k = `${pl.toFixed(2)}|${pt.toFixed(2)}|${pw.toFixed(2)}|${ph.toFixed(2)}|${glassLift.toFixed(3)}|${isLightNow ? 1 : 0}|${dimSig}`;
      if (k !== lastK) {
        lastK = k;

        for (let i = 0; i < count; i++) {
          baseTabEls[i].style.opacity = clamp(dimVals[i], 0.15, 1).toFixed(3);
        }

        thumb.style.width = `${pw.toFixed(2)}px`;
        thumb.style.height = `${ph.toFixed(2)}px`;
        thumb.style.borderRadius = `${pr.toFixed(2)}px`;
        thumb.style.transform = `translate3d(${pl.toFixed(2)}px, ${pt.toFixed(2)}px, 0)`;

        // Resting subtle translucent fill fades out as glassLift -> 1
        thumbFill.style.opacity = (1 - glassLift).toFixed(3);
        thumbRim.style.opacity = glassLift.toFixed(3);

        if (glassLift > 0.008) {
          thumb.style.boxShadow = isLightNow
            ? `0 ${(9 * glassLift).toFixed(1)}px ${(14 * glassLift).toFixed(1)}px rgba(0, 0, 0, ${(0.08 * glassLift).toFixed(3)}), 0 ${(2 * glassLift).toFixed(1)}px ${(4 * glassLift).toFixed(1)}px rgba(0, 0, 0, ${(0.05 * glassLift).toFixed(3)})`
            : `0 ${(9 * glassLift).toFixed(1)}px ${(18 * glassLift).toFixed(1)}px rgba(0, 0, 0, ${(0.24 * glassLift).toFixed(3)}), 0 ${(2 * glassLift).toFixed(1)}px ${(4 * glassLift).toFixed(1)}px rgba(0, 0, 0, ${(0.12 * glassLift).toFixed(3)})`;
        } else {
          thumb.style.boxShadow = 'none';
        }

        lensRow.style.width = `${trackW.toFixed(2)}px`;
        lensRow.style.height = `${trackH}px`;
        lensRow.style.transform = `translate3d(${(-pl).toFixed(2)}px, ${(-pt).toFixed(2)}px, 0)`;

        // OutsideLens evenodd clip-path hole in baseRow's local coordinates (offset by INSET)
        const bpl = pl - INSET, bpt = pt - INSET;
        const holePath = `M -40 -40 H ${(trackW + 40).toFixed(0)} V ${(trackH + 40).toFixed(0)} H -40 Z M ${(bpl + pr).toFixed(1)} ${bpt.toFixed(1)} H ${(bpl + pw - pr).toFixed(1)} A ${pr.toFixed(1)} ${pr.toFixed(1)} 0 0 1 ${(bpl + pw).toFixed(1)} ${(bpt + pr).toFixed(1)} V ${(bpt + ph - pr).toFixed(1)} A ${pr.toFixed(1)} ${pr.toFixed(1)} 0 0 1 ${(bpl + pw - pr).toFixed(1)} ${(bpt + ph).toFixed(1)} H ${(bpl + pr).toFixed(1)} A ${pr.toFixed(1)} ${pr.toFixed(1)} 0 0 1 ${bpl.toFixed(1)} ${(bpt + ph - pr).toFixed(1)} V ${(bpt + pr).toFixed(1)} A ${pr.toFixed(1)} ${pr.toFixed(1)} 0 0 1 ${(bpl + pr).toFixed(1)} ${bpt.toFixed(1)} Z`;
        baseRow.style.clipPath = `path(evenodd, '${holePath}')`;

        if (glassActive) {
          if (lastGlassActive !== true || lastThemeLight !== isLightNow) {
            ensureTextLensFilters();
            lensRefract.style.filter = 'url(#lgFlSegContentRefract)';
            if (supportsSvgBackdrop) {
              const br = isLightNow ? '1.0' : '1.33';
              thumb.style.backdropFilter = `url(#lgFlSegLensBg) brightness(${br})`;
              thumb.style.webkitBackdropFilter = `url(#lgFlSegLensBg) brightness(${br})`;
            }
            thumb.classList.add('is-lifted');
          }
          setFilterBlend('lgFlSegLensBg', glassLift);
          syncLensFilterBox('lgFlSegContentRefract', pw, ph, 16 * glassLift);
        } else if (lastGlassActive !== false) {
          lensRefract.style.filter = 'none';
          thumb.style.backdropFilter = '';
          thumb.style.webkitBackdropFilter = '';
          thumb.classList.remove('is-lifted');
          setFilterBlend('lgFlSegLensBg', 0);
          syncLensFilterBox('lgFlSegContentRefract', pw, ph, 0);
        }
        lastGlassActive = glassActive;
        lastThemeLight = isLightNow;
      }
      return active;
    };

    updaters.add(padTick);
    topBar.appendChild(track);
    stage.append(topBar, body);
    syncBody();

    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => {
      measureTrack(true);
      wake();
    }) : null;
    if (ro) ro.observe(track);

    requestAnimationFrame(() => {
      measureTrack(true);
      wake();
    });

    const view = new View(stage);
    view.setSelected = (idx) => commitTab(idx);
    view.resetThemeCache = () => { lastGlassActive = null; lastThemeLight = null; lastK = ''; wake(); };
    view.destroy = () => {
      ac?.abort();
      unsubBind?.();
      ro?.disconnect();
      updaters.delete(padTick);
      unapplyGlass(track);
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
    GlassTabBar, GlassPadTabBar, GlassSegmentedControl: GlassPadTabBar, GlassAlert, showAlert,
    GlassKaraokeButton, GlassTranslateButton, GlassVolumeSlider, GlassCapsuleSlider: GlassVolumeSlider,
    mount,
  };
  return api;
});
