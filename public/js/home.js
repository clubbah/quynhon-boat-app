/* Home page script (server/views/home.html). The server renders the page with
   live values already in it, in the page's language; this script draws the 3D
   map and keeps everything current. Words and markup come from home-view.js,
   which the server uses too, so the two always agree.
   Imported with ?v=N: bump N on every change. */
import { sunsetForecast } from '/js/sunset.js?v=2';
import { stormFreshness } from '/js/storm-state.js?v=1';
import { t, tType, getLang, getLocale, bindLangSwitcher } from '/js/i18n.js?v=39';
import {
  esc, cleanName, bucket, BUCKETS, flagUrl, typeAndCountry, agoText as agoFor, liveLine as liveFor, heroSub as heroSubFor,
  weatherTiles, wavePath, sunsetView, sunCountdown, clock, biggestShips, fleetRowsHtml, pulseListHtml, tickerHtml,
  trackedText, stormCard,
} from '/js/home-view.js?v=1';

const tr = { lang: getLang(), locale: getLocale(), t, tType };
const agoText = (iso) => agoFor(iso, tr);

const KEY = 'CKY69E5ib1MMQDfWMRvg';
const QN = { lat: 13.77, lng: 109.22 };
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
const $ = (s, r = document) => r.querySelector(s);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const TYPES = BUCKETS;
const SHIP_COL = { Cargo: '#fff3dc', Tanker: '#ff6b4a', Passenger: '#54e0a0', Fishing: '#ffc233', Other: '#b9c8cf' };
const TYPE_MATCH = ['match', ['get', 't'], 'Cargo', SHIP_COL.Cargo, 'Tanker', SHIP_COL.Tanker, 'Passenger', SHIP_COL.Passenger, 'Fishing', SHIP_COL.Fishing, SHIP_COL.Other];

const state = { vessels: new Map(), sky: 'live', filter: 'All', selected: null, exploring: false, mapReady: false, interacted: false, weather: null, pulse: [] };
let map = null;

/* ---------- Sky: light follows the real sun over Quy Nhon ---------- */
const PAL = {
  day:    { skyTop: '#2b7fd0', skyHor: '#cfe9f6', fog: '#dff1f8', sea: '#1c86b3', seaDeep: '#0f5f8c', land: '#eef0e4', green: '#cde2bd', urban: '#e9e7dc', building: '#dcd9cc', road: '#ffffff', label: '#1c3a4a', halo: '#ffffff', hillShadow: '#55766a', hillLight: '#ffffff' },
  sunset: { skyTop: '#2a3f78', skyHor: '#f79b57', fog: '#f4b384', sea: '#24506f', seaDeep: '#16324d', land: '#2b2a40', green: '#272c3f', urban: '#333049', building: '#3d3852', road: '#4d4763', label: '#f3d9c4', halo: '#1c1b2c', hillShadow: '#14131f', hillLight: '#c9785a' },
  night:  { skyTop: '#030810', skyHor: '#10263a', fog: '#0c1c2b', sea: '#071620', seaDeep: '#040d14', land: '#132731', green: '#10232c', urban: '#172e39', building: '#1c3540', road: '#7a6232', label: '#bccdd3', halo: '#0b1a21', hillShadow: '#050c11', hillLight: '#2b4a58' },
};
const hex2rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const rgb2hex = (c) => '#' + c.map((v) => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, '0')).join('');
function blend(w) {
  const out = {};
  for (const k of Object.keys(PAL.day)) {
    const d = hex2rgb(PAL.day[k]), s = hex2rgb(PAL.sunset[k]), n = hex2rgb(PAL.night[k]);
    out[k] = rgb2hex([0, 1, 2].map((i) => d[i] * w.d + s[i] * w.s + n[i] * w.n));
  }
  return out;
}
function sunElevation(date) {
  const rad = Math.PI / 180;
  const y = date.getUTCFullYear();
  const day = (Date.UTC(y, date.getUTCMonth(), date.getUTCDate()) - Date.UTC(y, 0, 0)) / 864e5;
  const hr = date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
  const g = (2 * Math.PI / 365) * (day - 1 + (hr - 12) / 24);
  const eqt = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g) - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
  const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
  const tst = hr * 60 + eqt + 4 * QN.lng;
  const ha = (tst / 4 - 180) * rad;
  const cosZ = Math.sin(QN.lat * rad) * Math.sin(decl) + Math.cos(QN.lat * rad) * Math.cos(decl) * Math.cos(ha);
  return 90 - Math.acos(clamp(cosZ, -1, 1)) / rad;
}
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
function skyWeights() {
  if (state.sky === 'day') return { d: 1, s: 0, n: 0 };
  if (state.sky === 'sunset') return { d: 0, s: 1, n: 0 };
  if (state.sky === 'night') return { d: 0, s: 0, n: 1 };
  const e = sunElevation(new Date());
  const d = smooth(-1, 9, e);
  const n = 1 - smooth(-11, -3, e);
  return { d, n, s: clamp(1 - d - n, 0, 1) };
}
let lastSkyKey = '';
let P = PAL.day;
function applySky(force) {
  const w = skyWeights();
  const key = [w.d, w.s, w.n].map((v) => v.toFixed(2)).join('|');
  if (key === lastSkyKey && !force) return;
  lastSkyKey = key;
  P = blend(w);
  const root = document.documentElement;
  const deep = hex2rgb(P.seaDeep);
  root.style.setProperty('--sky-top', P.skyTop);
  root.style.setProperty('--sky-hor', P.skyHor);
  root.style.setProperty('--sea', P.sea);
  root.style.setProperty('--sea-deep', P.seaDeep);
  root.style.setProperty('--scrim-a', `rgba(${deep.join(',')},.95)`);
  root.style.setProperty('--scrim-b', `rgba(${deep.join(',')},.5)`);
  root.style.setProperty('--glow', (w.s * 0.9).toFixed(2));
  root.dataset.ui = w.d >= 0.5 ? 'light' : 'dark';
  if (state.mapReady) paintMap(w);
}

/* ---------- Map ---------- */
let hiddenOnce = false, shipsLit = null;
function paintMap(w) {
  const set = (id, prop, v) => { try { map.setPaintProperty(id, prop, v); } catch { /* property not on this layer */ } };
  const hide = (id) => { try { map.setLayoutProperty(id, 'visibility', 'none'); } catch { /* ignore */ } };
  for (const l of map.getStyle().layers) {
    if (l.id.startsWith('qn-')) continue;
    const src = l['source-layer'] || '';
    if (l.type === 'background') set(l.id, 'background-color', P.land);
    else if (l.type === 'fill') {
      if (!hiddenOnce) set(l.id, 'fill-pattern', undefined);
      if (src === 'water') { set(l.id, 'fill-color', P.sea); set(l.id, 'fill-opacity', 1); }
      else if (src === 'building') { set(l.id, 'fill-color', P.building); set(l.id, 'fill-outline-color', P.building); }
      else if (src === 'globallandcover' || src === 'landcover') set(l.id, 'fill-color', P.green);
      else if (src === 'transportation' || src === 'aeroway') set(l.id, 'fill-color', P.road);
      else set(l.id, 'fill-color', P.urban);
    } else if (l.type === 'line') {
      if (src === 'waterway') set(l.id, 'line-color', P.sea);
      else if (src === 'transportation') {
        if (/outline|casing|hatching|ferry|railway|footway|path|tunnel/i.test(l.id)) { if (!hiddenOnce) hide(l.id); }
        else set(l.id, 'line-color', P.road);
      } else if (!hiddenOnce) hide(l.id);
    } else if (l.type === 'symbol') {
      if (src === 'place') { set(l.id, 'text-color', P.label); set(l.id, 'text-halo-color', P.halo); set(l.id, 'text-halo-width', 1.4); }
      else if (!hiddenOnce) hide(l.id);
    } else if (l.type === 'fill-extrusion' && !hiddenOnce) hide(l.id);
  }
  hiddenOnce = true;
  if (map.getLayer('qn-hills')) {
    set('qn-hills', 'hillshade-shadow-color', P.hillShadow);
    set('qn-hills', 'hillshade-highlight-color', P.hillLight);
    set('qn-hills', 'hillshade-accent-color', P.hillShadow);
  }
  if (typeof map.setSky === 'function') {
    try { map.setSky({ 'sky-color': P.skyTop, 'horizon-color': P.skyHor, 'fog-color': P.fog, 'sky-horizon-blend': 0.75, 'horizon-fog-blend': 0.7, 'fog-ground-blend': 0.25 }); } catch { /* older build */ }
  }
  const dark = w.d < 0.5;
  if (dark !== shipsLit) { // ships switch their lights on when the scene goes dark
    shipsLit = dark;
    set('qn-3d', 'fill-extrusion-color', ['get', dark ? 'n' : 'c']);
    set('qn-lights', 'circle-opacity', dark ? 0.95 : 0);
    try { map.setLight({ anchor: 'viewport', position: [1.3, 215, 32], intensity: dark ? 0.22 : 0.42, color: '#ffffff' }); } catch { /* keep the default light */ }
  }
  set('qn-halo', 'circle-opacity', w.n > 0.5 ? 0.6 : dark ? 0.4 : 0.12);
  for (const l of map.getStyle().layers) if (l.type === 'line' && l['source-layer'] === 'transportation' && !l.id.startsWith('qn-')) set(l.id, 'line-opacity', w.n > 0.5 ? 0.55 : 0.9);
  set('qn-names', 'text-color', dark ? '#ffffff' : '#ffffff');
  set('qn-names', 'text-halo-color', P.seaDeep);
}

/* ---------- Ship drawings ----------
   Every ship type has its own top-down drawing: a simple one for when a ship is
   only a few pixels long, and a detailed one that fades in as you zoom closer.
   Each comes in a day livery and a night livery with its lights on.
   All drawing is done in one design space: x across the beam (0 is the centre
   line), y from 0 at the bow to 84 at the stern. */
const ART = { R: 3, W: 30, H: 96, len: 84 };
const MINI = { R: 3, W: 14, H: 40, len: 30 };
const LIVERY = {
  Cargo: { hull: '#22313f', deck: '#f3e7cf', dims: [9.5, 20, 4] },
  Tanker: { hull: '#3a1a14', deck: '#e8583f', dims: [10.5, 22, 5] },
  Passenger: { hull: '#f7fbfc', deck: '#54e0a0', dims: [8.5, 30, 6] },
  Fishing: { hull: '#2c8fd4', deck: '#a8763f', dims: [10, 26, 2.5] },
  Other: { hull: '#3f5560', deck: '#b9c8cf', dims: [10, 16, 5] },
};
const BOXES = ['#c8553d', '#2e7f86', '#e0a23b', '#4a6fa5', '#8f9aa3', '#c8553d', '#4a6fa5', '#e0a23b', '#2e7f86', '#c8553d', '#8f9aa3', '#2e7f86'];
const WARM = '#ffd98a', INK = '#1c2d3a';
function hullPath(c, hw, bow, sr, inset) {
  const top = inset * 1.9, bot = 84 - inset, w = hw - inset, b = Math.max(4, bow - inset), r = Math.max(0.6, sr - inset * 0.8);
  c.beginPath();
  c.moveTo(0, top);
  c.bezierCurveTo(w * 0.55, top + b * 0.35, w, top + b * 0.7, w, top + b);
  c.lineTo(w, bot - r); c.quadraticCurveTo(w, bot, w - r, bot);
  c.lineTo(-w + r, bot); c.quadraticCurveTo(-w, bot, -w, bot - r);
  c.lineTo(-w, top + b);
  c.bezierCurveTo(-w, top + b * 0.7, -w * 0.55, top + b * 0.35, 0, top);
  c.closePath();
}
function rr(c, x, y, w, h, r) { c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath(); }
const box = (c, col, x, y, w, h) => { c.fillStyle = col; c.fillRect(x, y, w, h); };
const disc = (c, col, x, y, r) => { c.fillStyle = col; c.beginPath(); c.arc(x, y, r, 0, 7); c.fill(); };
function bridge(c, hw, y, h, funnel, band) {
  box(c, '#ffffff', -(hw - 1.9), y, 2 * (hw - 1.9), 2.2);
  box(c, '#ffffff', -(hw - 2.4), y, 2 * (hw - 2.4), h);
  box(c, INK, -(hw - 3), y + 0.5, 2 * (hw - 3), 1.3);
  box(c, funnel, -2.3, y + h * 0.52, 4.6, 3.8);
  box(c, band, -2.3, y + h * 0.52 + 1.1, 4.6, 1.1);
}
const DETAIL = {
  Cargo(c, hw) {
    const cw = (2 * (hw - 2.9)) / 3;
    for (let b = 0; b < 4; b++) for (let i = 0; i < 3; i++) box(c, BOXES[b * 3 + i], -(hw - 2.9) + i * cw + 0.25, 24 + b * 11.6, cw - 0.5, 10);
    disc(c, INK, -2.2, 15, 0.9); disc(c, INK, 2.2, 15, 0.9);
    bridge(c, hw, 72, 10.5, '#22313f', '#e0a23b');
  },
  Tanker(c, hw) {
    for (let y = 26; y <= 68; y += 7) box(c, 'rgba(120,30,18,.55)', -(hw - 2), y, 2 * (hw - 2), 0.6);
    box(c, '#ffd3c8', -1.6, 21, 1.1, 50); box(c, '#ffd3c8', 0.5, 21, 1.1, 50);
    box(c, '#ffe9e2', -(hw - 3.2), 43, 2 * (hw - 3.2), 1.4); box(c, '#ffe9e2', -(hw - 3.2), 46.4, 2 * (hw - 3.2), 1.4);
    for (const y of [29, 36, 54, 61]) { disc(c, '#ffd3c8', -5.2, y, 1); disc(c, '#ffd3c8', 5.2, y, 1); }
    bridge(c, hw, 73, 10, '#3a1a14', '#ffffff');
  },
  Passenger(c, hw) {
    c.fillStyle = '#ffffff'; rr(c, -(hw - 2.2), 27, 2 * (hw - 2.2), 54, 4); c.fill();
    c.fillStyle = '#e6eff2'; rr(c, -(hw - 4), 33, 2 * (hw - 4), 42, 3); c.fill();
    box(c, '#1f9c8f', -(hw - 2.2), 30.5, 2 * (hw - 2.2), 0.9); box(c, '#1f9c8f', -(hw - 2.2), 77.5, 2 * (hw - 2.2), 0.9);
    box(c, INK, -(hw - 3.4), 27.9, 2 * (hw - 3.4), 1.3);
    for (const y of [38, 46, 54, 62, 70]) for (const s of [-1, 1]) { c.fillStyle = '#ff8a3d'; rr(c, s * (hw - 3.4) - 0.8, y, 1.6, 4.6, 0.8); c.fill(); }
    c.fillStyle = '#0f4d57'; c.beginPath(); c.ellipse(0, 57, 2.4, 3.4, 0, 0, 7); c.fill(); box(c, '#54e0a0', -2.4, 56.4, 4.8, 1.1);
    c.fillStyle = '#57c7ff'; rr(c, -2.2, 66, 4.4, 5.5, 1.2); c.fill();
    c.strokeStyle = '#ffffff'; c.lineWidth = 0.8; c.beginPath(); c.arc(0, 19, 3, 0, 7); c.stroke();
  },
  Fishing(c, hw) { // seen from above: wooden deck, hatch, blue wheelhouse roof with its red-roofed upper cabin, green stern awning, the mast and flag
    for (let y = 14; y <= 80; y += 4) box(c, 'rgba(90,52,16,.35)', -hw, y, 2 * hw, 0.5);
    box(c, '#2c8fd4', -hw, 0, 2 * hw, 13);
    box(c, '#8a5a2b', -3.2, 22, 6.4, 11);
    box(c, '#1f6fa8', -(hw - 1.8), 48.6, 2 * (hw - 1.8), 26.8);
    box(c, '#e9f4fa', -(hw - 1.8), 48.6, 2 * (hw - 1.8), 1.4);
    box(c, '#c9342a', -4, 55.6, 8, 10.8);
    box(c, '#2f6b4c', -(hw - 2), 75.4, 2 * (hw - 2), 6.6);
    for (const s of [-1, 1]) for (let y = 26; y <= 46; y += 4) disc(c, '#f4f6f2', s * (hw - 1.6), y, 0.5);
    disc(c, '#7a4a24', 0, 16, 0.9); box(c, '#da251d', -0.6, 16.5, 1.2, 3.7);
  },
  Other(c, hw) {
    c.fillStyle = '#ff7a3d'; rr(c, -(hw - 3), 22, 2 * (hw - 3), 22, 2.5); c.fill();
    c.fillStyle = '#ffa06e'; rr(c, -(hw - 4.6), 26, 2 * (hw - 4.6), 14, 2); c.fill();
    box(c, INK, -(hw - 3.8), 22.8, 2 * (hw - 3.8), 1.4);
    box(c, '#22313f', -4.4, 46, 2.6, 4); box(c, '#22313f', 1.8, 46, 2.6, 4);
    disc(c, '#3f5560', 0, 61, 3); disc(c, '#22313f', 0, 61, 1.3);
    c.strokeStyle = '#3f5560'; c.lineWidth = 0.8; c.beginPath(); c.arc(0, 61, 9, 0.15 * Math.PI, 0.85 * Math.PI); c.stroke();
  },
};
/* the far-away drawings keep just the two or three marks that say what the ship is */
const MINI_BODY = { Cargo: '#fff3dc', Tanker: '#ff6b4a', Passenger: '#ffffff', Fishing: '#ffc233', Other: '#cdd9de' };
const MINI_DETAIL = {
  Cargo(c, hw) { box(c, '#c8553d', -(hw - 2.6), 24, 2 * (hw - 2.6), 18); box(c, '#2e7f86', -(hw - 2.6), 44, 2 * (hw - 2.6), 18); box(c, '#22313f', -hw, 66, 2 * hw, 3); box(c, '#ffffff', -hw, 69, 2 * hw, 10); },
  Tanker(c, hw) { box(c, '#ffe1d9', -1.6, 22, 3.2, 42); box(c, '#3a1a14', -hw, 66, 2 * hw, 3); box(c, '#ffffff', -hw, 69, 2 * hw, 10); },
  Passenger(c, hw) { box(c, '#54e0a0', -hw, 0, 2 * hw, 26); box(c, '#54e0a0', -hw, 76, 2 * hw, 8); disc(c, '#0f4d57', 0, 52, 3.2); },
  Fishing(c, hw) { box(c, '#1f6fa8', -(hw - 2.4), 48, 2 * (hw - 2.4), 27); box(c, '#c9342a', -3.4, 56, 6.8, 10); },
  Other(c, hw) { c.fillStyle = '#ff7a3d'; rr(c, -(hw - 2.6), 20, 2 * (hw - 2.6), 26, 3); c.fill(); disc(c, '#22313f', 0, 62, 3); },
};
const artCache = {};
function shipCanvas(type, night, mini) {
  const key = type + (night ? 'n' : 'd') + (mini ? 's' : 'a');
  if (artCache[key]) return artCache[key];
  const S = mini ? MINI : ART, k = S.len / 84, dpx = S.R * k; // dpx: bitmap pixels per design unit
  // from far away a ship is a bright fleck, so the simple drawing drops the dark hull rim and is a little beamier
  const L = mini ? { ...LIVERY[type], hull: MINI_BODY[type], deck: MINI_BODY[type] } : LIVERY[type];
  const hw = L.dims[0] * (mini ? 1.3 : 1), bow = L.dims[1], sr = L.dims[2], rim = mini ? 0 : 1.7;
  const cv = document.createElement('canvas'); cv.width = S.W * S.R; cv.height = S.H * S.R;
  const c = cv.getContext('2d');
  c.scale(S.R, S.R); c.translate(S.W / 2, (S.H - S.len) / 2); c.scale(k, k);
  const glow = (col, x, y, r, blur) => { c.save(); c.shadowColor = col; c.shadowBlur = blur * dpx; disc(c, col, x, y, r); disc(c, col, x, y, r); c.restore(); };
  // soft shadow underneath, so the ship sits on the water
  c.save(); c.shadowColor = mini ? 'rgba(0,10,20,.9)' : 'rgba(0,10,20,.6)'; c.shadowBlur = (mini ? 4.5 : 3.6) * dpx; hullPath(c, hw, bow, sr, 0); c.fillStyle = L.hull; c.fill(); if (mini) c.fill(); c.restore();
  hullPath(c, hw, bow, sr, 0); c.fillStyle = L.hull; c.fill();
  c.save();
  hullPath(c, hw, bow, sr, rim); c.fillStyle = L.deck; c.fill(); c.clip();
  (mini ? MINI_DETAIL : DETAIL)[type](c, hw);
  const g = c.createLinearGradient(-hw, 0, hw, 0); // light from one side gives the hull some roundness
  g.addColorStop(0, 'rgba(255,255,255,.18)'); g.addColorStop(0.5, 'rgba(255,255,255,0)'); g.addColorStop(1, 'rgba(0,0,0,.2)');
  c.fillStyle = g; c.fillRect(-20, -6, 40, 96);
  c.restore();
  hullPath(c, hw, bow, sr, 0); c.lineWidth = mini ? 1.2 : 0.8; c.strokeStyle = 'rgba(8,20,28,.85)'; c.stroke();
  if (night) {
    c.globalCompositeOperation = 'source-atop'; c.fillStyle = mini ? 'rgba(4,12,22,.42)' : 'rgba(4,12,22,.62)'; c.fillRect(-20, -6, 40, 96); c.globalCompositeOperation = 'source-over';
    if (type === 'Fishing') { for (const s of [-1, 1]) for (let y = 26; y <= 46; y += mini ? 10 : 4) glow('#fffbe0', s * (hw - 1.6), y, mini ? 2.4 : 0.6, mini ? 8 : 3); glow(WARM, 0, 50, mini ? 3.4 : 1.2, mini ? 8 : 4); }
    else if (mini) { glow(WARM, 0, type === 'Other' ? 30 : type === 'Passenger' ? 36 : 72, 4.6, 10); if (type === 'Passenger') glow(WARM, 0, 62, 4.6, 10); else if (type !== 'Other') glow(WARM, 0, 40, 2.6, 7); glow('#ffffff', 0, 8, 2.6, 6); }
    else if (type === 'Passenger') { for (let y = 31; y <= 78; y += 3.3) for (const s of [-1, 1]) glow('#ffe2a6', s * (hw - 2.9), y, 0.65, 2.2); glow(WARM, 0, 28.5, 1.2, 4); glow('#9be3ff', 0, 68.7, 1.6, 4); }
    else if (type === 'Other') { glow(WARM, -3, 23.5, 1, 3.5); glow(WARM, 3, 23.5, 1, 3.5); glow('#ffffff', -3.2, 68, 0.9, 4); glow('#ffffff', 3.2, 68, 0.9, 4); }
    else { const by = type === 'Cargo' ? 72.6 : 73.6; for (const x of [-4, 0, 4]) glow(WARM, x, by, 0.9, 3.5); for (const y of [27, 39, 51, 63]) glow(WARM, 0, y, 0.7, 3); glow('#ffffff', 0, 7, 0.9, 3); glow('#ffffff', 0, 82, 0.8, 3); }
  }
  return (artCache[key] = cv);
}
/* a small picture of a ship, bow to the right, for the filter chips and the ship card */
function thumb(type, len, night, mini) {
  const S = mini ? MINI : ART;
  const src = shipCanvas(type, !!night, !!mini), dpr = Math.min(devicePixelRatio || 1, 2), hgt = (len * S.W) / S.H;
  const cv = el('canvas'); cv.width = Math.round(len * dpr); cv.height = Math.round(hgt * dpr);
  cv.style.width = len + 'px'; cv.style.height = hgt.toFixed(1) + 'px'; cv.setAttribute('aria-hidden', 'true');
  const c = cv.getContext('2d'); c.scale(dpr, dpr); c.translate(len, 0); c.rotate(Math.PI / 2); c.drawImage(src, 0, 0, hgt, len);
  return cv;
}
/* ---------- 3D ship models ----------
   On the map each ship is a small model built from extruded blocks: hull, deck,
   then containers, pipes, bridge, funnel and so on. The parts are described in
   the same design space as the drawings above, plus a base and a top height. */
const FREEBOARD = { Cargo: 5, Tanker: 4, Passenger: 5, Fishing: 5.5, Other: 4.5 };
const STACKS = [6, 7.5, 5, 7, 6, 8, 5.5, 7, 6.5, 5, 7.5, 6];
const nightTone = (hex) => rgb2hex(hex2rgb(hex).map((v, i) => v * 0.42 + [4, 12, 22][i] * 0.58));
function hullOutline(hw, bow, sr, inset) {
  const top = inset * 1.9, bot = 84 - inset, w = hw - inset, b = Math.max(4, bow - inset), r = Math.max(0.6, sr - inset * 0.8);
  const bez = (p0, p1, p2, p3, t) => { const u = 1 - t; return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3; };
  const right = [];
  for (let i = 0; i <= 7; i++) { const t = i / 7; right.push([bez(0, w * 0.55, w, w, t), bez(top, top + b * 0.35, top + b * 0.7, top + b, t)]); }
  right.push([w, bot - r], [w - r * 0.3, bot - r * 0.3], [w - r, bot]);
  return [...right, ...right.slice(1).map(([x, y]) => [-x, y]).reverse()];
}
/* The hull outline cut off at y = cut: the front part of the hull, from the bow back. */
function bowSlice(hw, bow, cut) {
  const out = hullOutline(hw, bow, 2, 0), right = out.slice(0, out.length / 2 + 0.5 | 0);
  const pts = [];
  for (let i = 0; i < right.length; i++) {
    const [x, y] = right[i];
    if (y <= cut) { pts.push([x, y]); continue; }
    const [px, py] = right[i - 1]; pts.push([px + ((x - px) * (cut - py)) / (y - py), cut]); break;
  }
  return [...pts, ...pts.slice(1).map(([x, y]) => [-x, y]).reverse()];
}
/* A Vietnamese wooden fishing boat, as moored all over Quy Nhon: red below the
   waterline, a blue hull with a yellow stripe and a red rail, a bow that sweeps
   up, a blue wheelhouse with a band of windows toward the stern, a mast near
   the bow flying the red flag, tyres hung along the sides, a green awning over
   the stern and a row of squid lamps that light up at night. */
function fishingParts(parts, add, blk, hw, L, F) {
  const bow = L.dims[1], sr = L.dims[2];
  const RED = '#c9342a', BLUE = L.hull, YEL = '#f2c230', CAB = '#3d9fdc', ROOF = '#1f6fa8';
  const hull = hullOutline(hw, bow, sr, 0), inner = hullOutline(hw, bow, sr, 0.9);
  add(hull, 0, 0.5, RED);
  add(hull, 0.5, F - 0.7, BLUE);
  add(hull, F - 0.7, F - 0.3, YEL);
  parts.push({ poly: hull, holes: [inner], b: F - 0.3, h: F + 0.2, c: RED, n: nightTone(RED) }); // the rail, open in the middle
  add(inner, F - 0.5, F - 0.2, L.deck); // the deck sits a little below the rail
  // the bow steps up toward the nose
  add(bowSlice(hw, bow, 13), F - 0.3, F + 1.9, BLUE); add(bowSlice(hw, bow, 13), F + 1.9, F + 2.4, RED);
  add(bowSlice(hw, bow, 6), F + 2.4, F + 3.4, BLUE); add(bowSlice(hw, bow, 6), F + 3.4, F + 3.8, RED);
  // fish hold hatch
  blk(-3.2, 22, 3.2, 33, F, F + 1.1, '#8a5a2b');
  // wheelhouse: blue walls, a light band of windows, blue top, roof, a small upper cabin with a red roof
  const w = hw - 2.4;
  blk(-w, 50, w, 74, F, F + 2.6, CAB);
  blk(-w, 50, w, 74, F + 2.6, F + 4.3, '#e9f4fa', WARM);
  blk(-w, 50, w, 74, F + 4.3, F + 5.3, CAB);
  blk(-(hw - 1.8), 48.6, hw - 1.8, 75.4, F + 5.3, F + 5.8, ROOF);
  blk(-3.6, 56, 3.6, 66, F + 5.8, F + 7.5, CAB);
  blk(-4, 55.6, 4, 66.4, F + 7.5, F + 7.9, RED);
  // green awning over the stern
  blk(-(hw - 2), 75.4, hw - 2, 82, F + 4.6, F + 5, '#2f6b4c');
  // mast near the bow with a crossbar and the red flag, and a short post at the stern
  blk(-0.45, 15.6, 0.45, 16.5, F + 1.9, F + 15, '#7a4a24');
  blk(-4.2, 15.8, 4.2, 16.3, F + 11, F + 11.5, '#7a4a24');
  blk(-0.1, 16.5, 0.1, 20.2, F + 12.6, F + 14.9, '#da251d', '#8a1d16');
  blk(-0.35, 77.8, 0.35, 78.5, F + 5, F + 10.5, YEL);
  // squid lamps along both sides of the foredeck
  for (const s of [-1, 1]) for (let y = 26; y <= 46; y += 4) blk(s * (hw - 1.6) - 0.35, y - 0.35, s * (hw - 1.6) + 0.35, y + 0.35, F + 3, F + 3.7, '#f4f6f2', '#fffbe0');
  // old tyres hung over the side as fenders
  for (const s of [-1, 1]) for (const y of [30, 40, 52, 64]) blk(s > 0 ? hw : -hw - 0.55, y - 1, s > 0 ? hw + 0.55 : -hw, y + 1, F - 3, F - 1.2, '#1d1d1f');
}
const partsCache = {};
function shipParts(type) {
  if (partsCache[type]) return partsCache[type];
  const L = LIVERY[type], hw = L.dims[0], F = FREEBOARD[type], D = F + 0.4, parts = [];
  const add = (poly, b, h, c, lit) => parts.push({ poly, b, h, c, n: lit || nightTone(c) });
  const blk = (x0, y0, x1, y1, b, h, c, lit) => add([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], b, h, c, lit);
  if (type === 'Fishing') { fishingParts(parts, add, blk, hw, L, F); return (partsCache[type] = parts); }
  add(hullOutline(hw, L.dims[1], L.dims[2], 0), 0, F, L.hull);
  add(hullOutline(hw, L.dims[1], L.dims[2], 1.7), F, D, L.deck);
  if (type === 'Cargo') {
    const cw = (2 * (hw - 2.9)) / 3;
    for (let b = 0; b < 4; b++) for (let i = 0; i < 3; i++) blk(-(hw - 2.9) + i * cw + 0.25, 24 + b * 11.6, -(hw - 2.9) + (i + 1) * cw - 0.25, 34 + b * 11.6, D, D + STACKS[b * 3 + i], BOXES[b * 3 + i]);
    blk(-(hw - 2.4), 72, hw - 2.4, 82.5, D, D + 11, '#ffffff');
    blk(-(hw - 3), 71.5, hw - 3, 72, D + 7.6, D + 9.6, INK, WARM);
    blk(-2.3, 77.5, 2.3, 81.3, D + 11, D + 15, '#22313f');
    blk(-0.5, 12, 0.5, 13, D, D + 8, '#dfe6ea');
  } else if (type === 'Tanker') {
    blk(-1.6, 21, -0.5, 71, D, D + 1.3, '#ffd3c8'); blk(0.5, 21, 1.6, 71, D, D + 1.3, '#ffd3c8');
    blk(-(hw - 3.2), 43, hw - 3.2, 44.4, D, D + 1.8, '#ffe9e2'); blk(-(hw - 3.2), 46.4, hw - 3.2, 47.8, D, D + 1.8, '#ffe9e2');
    for (const y of [29, 36, 54, 61]) for (const s of [-1, 1]) blk(s * 5.2 - 0.9, y - 0.9, s * 5.2 + 0.9, y + 0.9, D, D + 0.9, '#ffd3c8');
    blk(-(hw - 2.4), 73, hw - 2.4, 83, D, D + 12, '#ffffff');
    blk(-(hw - 3), 72.5, hw - 3, 73, D + 8.4, D + 10.4, INK, WARM);
    blk(-2.3, 78, 2.3, 81.8, D + 12, D + 16, '#3a1a14');
    blk(-0.5, 12, 0.5, 13, D, D + 8, '#dfe6ea');
  } else if (type === 'Passenger') {
    blk(-(hw - 2.2), 27, hw - 2.2, 81, D, D + 5, '#ffffff');
    blk(-(hw - 3.4), 26.5, hw - 3.4, 27, D + 2.4, D + 4.2, INK, WARM);
    for (const s of [-1, 1]) blk(s * (hw - 2.2), 30, s * (hw - 2.15), 78, D + 2, D + 3.6, '#cfe0e6', WARM);
    blk(-(hw - 4), 33, hw - 4, 75, D + 5, D + 8.5, '#e6eff2');
    for (const y of [38, 46, 54, 62, 70]) for (const s of [-1, 1]) blk(s * (hw - 3.1) - 0.8, y, s * (hw - 3.1) + 0.8, y + 4.6, D + 5, D + 6.3, '#ff8a3d');
    blk(-2.2, 54, 2.2, 60.5, D + 8.5, D + 13, '#0f4d57');
    blk(-2.2, 66, 2.2, 71.5, D + 8.5, D + 8.75, '#57c7ff', '#9be3ff');
  } else {
    blk(-(hw - 3), 22, hw - 3, 44, D, D + 7, '#ff7a3d');
    blk(-(hw - 4.6), 26, hw - 4.6, 40, D + 7, D + 9.5, '#ffa06e');
    blk(-(hw - 3.8), 21.6, hw - 3.8, 22, D + 3.6, D + 5.6, INK, WARM);
    blk(-4.4, 46, -1.8, 50, D, D + 8, '#22313f'); blk(1.8, 46, 4.4, 50, D, D + 8, '#22313f');
    blk(-3, 58, 3, 64, D, D + 2.5, '#3f5560');
  }
  return (partsCache[type] = parts);
}

/* Ship length on screen, in pixels. Ships are drawn at twice true scale for the
   current zoom, with a small floor so the little boats stay visible and tappable. */
const MPP0 = 76026; // metres per screen pixel at zoom 0 at Quy Nhon's latitude
const SHIP_SCALE = 2.2;
const MIN_PX = [8, 9, 11, 13, 15, 17, 19, 21, 23]; // zoom 9 to 17
const pxAt = (z) => ['max', MIN_PX[z - 9], ['min', 150, ['*', (SHIP_SCALE * 2 ** z) / MPP0, ['coalesce', ['get', 'len'], 0]]]];
function shipPx(factor) {
  const stops = [];
  for (let z = 9; z <= 17; z++) stops.push(z, ['*', factor, pxAt(z)]);
  return ['interpolate', ['exponential', 2], ['zoom'], ...stops];
}
/* The same rule in metres, for the 3D models: how long to build a ship at this zoom. */
function modelLength(v, zoom) {
  const mpp = MPP0 / 2 ** zoom, zi = clamp(zoom, 9, 17) - 9, i0 = Math.floor(zi);
  const minPx = MIN_PX[i0] + (MIN_PX[Math.min(8, i0 + 1)] - MIN_PX[i0]) * (zi - i0);
  return Math.min(150 * mpp, Math.max(SHIP_SCALE * (v.length || 0), minPx * mpp));
}
function modelFeatures(v, zoom) {
  const s = modelLength(v, zoom) / 84, th = (headingOf(v) * Math.PI) / 180, cs = Math.cos(th), sn = Math.sin(th);
  const kx = 1 / (111320 * Math.cos((v.lat * Math.PI) / 180)), ky = 1 / 111320, id = String(v.mmsi);
  const place = ([x, y]) => { const dx = x * s, dy = (42 - y) * s; return [v.lng + (dx * cs + dy * sn) * kx, v.lat + (-dx * sn + dy * cs) * ky]; };
  return shipParts(bucket(v)).map((p) => {
    const close = (r) => { const out = r.map(place); out.push(out[0]); return out; };
    return { type: 'Feature', geometry: { type: 'Polygon', coordinates: [close(p.poly), ...(p.holes || []).map((h) => close(h).reverse())] }, properties: { mmsi: id, c: p.c, n: p.n, b: p.b * s, h: p.h * s } };
  });
}

const narrow = () => innerWidth < 760;
function homeView() {
  const h = $('#bay').clientHeight || innerHeight;
  const w = $('#bay').clientWidth || innerWidth;
  return narrow()
    ? { center: [109.266, 13.749], zoom: 11.8, pitch: 62, bearing: -96, padding: { top: 0, left: 0, right: 0, bottom: Math.round(h * 0.4) } }
    : { center: [109.268, 13.748], zoom: 12.65, pitch: 66, bearing: -96, padding: { top: 0, left: Math.round(w * 0.32), right: 0, bottom: Math.round(h * 0.14) } };
}

function initMap() {
  if (!window.maplibregl) return;
  try {
    map = new maplibregl.Map({
      container: 'map',
      style: `https://api.maptiler.com/maps/streets-v2/style.json?key=${KEY}`,
      center: [109.34, 13.74], zoom: 10.4, pitch: 30, bearing: -70,
      maxPitch: 80, attributionControl: false, antialias: true,
      pixelRatio: Math.min(devicePixelRatio || 1, 2),
    });
  } catch (e) { console.warn('Map unavailable', e); return; }
  map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
  setInteractive(false);
  map.on('error', () => {});
  // recolour as soon as the style arrives, so the map never shows its default colours while loading
  map.once('style.load', () => { try { paintMap(skyWeights()); } catch { /* painted again on load */ } });
  map.on('load', () => {
    try {
      map.addSource('qn-dem', { type: 'raster-dem', url: `https://api.maptiler.com/tiles/terrain-rgb-v2/tiles.json?key=${KEY}`, tileSize: 256 });
      map.addSource('qn-dem2', { type: 'raster-dem', url: `https://api.maptiler.com/tiles/terrain-rgb-v2/tiles.json?key=${KEY}`, tileSize: 256 });
      const firstRoad = map.getStyle().layers.find((l) => l.type === 'line' && l['source-layer'] === 'transportation');
      map.addLayer({ id: 'qn-hills', type: 'hillshade', source: 'qn-dem2', paint: { 'hillshade-exaggeration': 0.55, 'hillshade-illumination-direction': 300 } }, firstRoad ? firstRoad.id : undefined);
      map.setTerrain({ source: 'qn-dem', exaggeration: 1.7 });
    } catch (e) { console.warn('Terrain unavailable', e); }

    const empty = { type: 'FeatureCollection', features: [] };
    map.addSource('qn-ships', { type: 'geojson', data: empty });
    map.addSource('qn-3d', { type: 'geojson', data: empty });
    map.addSource('qn-wakes', { type: 'geojson', data: empty, lineMetrics: true });
    map.addSource('qn-sel', { type: 'geojson', data: empty });
    map.addSource('qn-track', { type: 'geojson', data: empty });
    map.addLayer({ id: 'qn-track', type: 'line', source: 'qn-track', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': 2, 'line-dasharray': [1, 2], 'line-opacity': 0.9 } });
    map.addLayer({ id: 'qn-wakes', type: 'line', source: 'qn-wakes', layout: { 'line-cap': 'round' }, paint: { 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1, 13, 1.8, 15, 3.5], 'line-gradient': ['interpolate', ['linear'], ['line-progress'], 0, 'rgba(255,255,255,0)', 1, 'rgba(255,255,255,0.9)'] } });
    map.addLayer({ id: 'qn-gear', type: 'circle', source: 'qn-ships', filter: ['==', ['get', 'gear'], 1], paint: { 'circle-radius': 1.5, 'circle-color': '#ffffff', 'circle-opacity': 0.5, 'circle-pitch-alignment': 'map' } });
    map.addLayer({ id: 'qn-halo', type: 'circle', source: 'qn-ships', filter: ['==', ['get', 'gear'], 0], paint: { 'circle-radius': shipPx(0.7), 'circle-color': TYPE_MATCH, 'circle-blur': 1, 'circle-opacity': 0.25, 'circle-pitch-alignment': 'map' } });
    map.addLayer({ id: 'qn-pulse', type: 'circle', source: 'qn-ships', filter: ['all', ['==', ['get', 'gear'], 0], ['>', ['get', 'sp'], 0.5]], paint: { 'circle-radius': 6, 'circle-color': 'rgba(255,255,255,0)', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1.2, 'circle-stroke-opacity': 0.6, 'circle-pitch-alignment': 'map', 'circle-radius-transition': { duration: 0 }, 'circle-stroke-opacity-transition': { duration: 0 } } });
    map.addLayer({ id: 'qn-sel', type: 'circle', source: 'qn-sel', paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 9, 13, 16, 15, 30], 'circle-color': 'rgba(255,255,255,.12)', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2.5, 'circle-pitch-alignment': 'map' } });
    map.addLayer({ id: 'qn-3d', type: 'fill-extrusion', source: 'qn-3d', paint: { 'fill-extrusion-color': ['get', 'c'], 'fill-extrusion-height': ['get', 'h'], 'fill-extrusion-base': ['get', 'b'], 'fill-extrusion-opacity': 1, 'fill-extrusion-vertical-gradient': true } });
    map.addLayer({ id: 'qn-lights', type: 'circle', source: 'qn-ships', filter: ['==', ['get', 'gear'], 0], paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 1.2, 13, 2, 15, 3], 'circle-color': WARM, 'circle-blur': 0.5, 'circle-opacity': 0 } });
    let zoomAt = 0; // the models are rebuilt as the zoom changes, so they keep the same on-screen size rule
    map.on('zoom', () => { const now = performance.now(); if (now - zoomAt > 120) { zoomAt = now; renderModels(); } });
    map.on('zoomend', renderModels);
    const fontLayers = map.getStyle().layers.filter((l) => l.type === 'symbol' && l.layout && Array.isArray(l.layout['text-font']));
    const font = ((fontLayers.find((l) => l['source-layer'] === 'place' && !/italic/i.test(l.layout['text-font'].join(' '))) || fontLayers.find((l) => !/italic/i.test(l.layout['text-font'].join(' '))) || fontLayers[0] || { layout: {} }).layout['text-font']);
    if (font) map.addLayer({ id: 'qn-names', type: 'symbol', source: 'qn-ships', filter: NAME_FILTER, layout: { 'text-field': ['get', 'name'], 'text-font': font, 'text-size': ['interpolate', ['linear'], ['zoom'], 11, 10, 14, 13], 'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-letter-spacing': 0.06, 'text-optional': true, 'text-padding': 6 }, paint: { 'text-color': '#ffffff', 'text-halo-color': P.seaDeep, 'text-halo-width': 1.6 } });

    if (narrow()) { const a = $('#map .maplibregl-ctrl-attrib'); if (a) { a.classList.remove('maplibregl-compact-show'); a.removeAttribute('open'); } }
    state.mapReady = true; shipsLit = null;
    applySky(true);
    renderShips();
    $('#bay').classList.add('map-ready');
    const home = homeView();
    if (reduced) map.jumpTo(home);
    else { map.easeTo({ ...home, duration: 5200, easing: (t) => 1 - Math.pow(1 - t, 3) }); map.once('moveend', () => { driftStart = performance.now(); startLoop(); }); }
    if (reduced) startLoop();
    map.on('moveend', () => maskNames(false));
    map.on('click', (e) => { if (state.exploring) pick([e.point.x, e.point.y]); });
    map.on('mousemove', (e) => { if (state.exploring) map.getCanvas().style.cursor = hit([e.point.x, e.point.y]) ? 'pointer' : ''; });
  });
}
function setInteractive(on) {
  for (const h of ['dragPan', 'scrollZoom', 'touchZoomRotate', 'doubleClickZoom', 'dragRotate', 'keyboard', 'boxZoom', 'touchPitch']) {
    try { map[h][on ? 'enable' : 'disable'](); } catch { /* handler missing */ }
  }
}
function hit(pt) {
  if (!state.mapReady) return null;
  const fs = map.queryRenderedFeatures([[pt[0] - 18, pt[1] - 18], [pt[0] + 18, pt[1] + 18]], { layers: ['qn-halo', 'qn-3d'] });
  let best = null, bd = Infinity; // the ship nearest the tap wins, so close neighbours can be told apart
  for (const f of fs) {
    const v = state.vessels.get(String(f.properties.mmsi));
    if (!v) continue;
    const p = map.project([v.lng, v.lat]);
    const d = (p.x - pt[0]) ** 2 + (p.y - pt[1]) ** 2;
    if (d < bd) { bd = d; best = String(v.mmsi); }
  }
  return best;
}
function pick(pt) {
  const mmsi = hit(pt);
  if (mmsi) select(String(mmsi), false); else closeCard();
}

/* ship names that would sit behind the headline are hidden, so the two never tangle */
const NAME_FILTER = ['all', ['==', ['get', 'gear'], 0], ['>=', ['coalesce', ['get', 'len'], 0], 95]];
let maskAt = 0, maskKey = '';
function maskNames(force) {
  if (!state.mapReady || !map.getLayer('qn-names')) return;
  const now = performance.now();
  if (!force && now - maskAt < 1200) return;
  maskAt = now;
  const hide = [];
  if (!state.exploring) {
    const m = $('#map').getBoundingClientRect();
    const boxes = ['.live', '.count', '.count-label', '.sub', '.actions'].map((s) => $(s).getBoundingClientRect());
    for (const v of state.vessels.values()) {
      if (v.is_gear || !(v.length >= 95) || !Number.isFinite(v.lat) || !Number.isFinite(v.lng)) continue;
      const p = map.project([v.lng, v.lat]);
      const x = p.x + m.left, y = p.y + m.top;
      if (boxes.some((r) => x > r.left - 70 && x < r.right + 70 && y > r.top - 34 && y < r.bottom + 12)) hide.push(String(v.mmsi));
    }
  }
  const key = hide.sort().join(',');
  if (key === maskKey) return;
  maskKey = key;
  map.setFilter('qn-names', hide.length ? [...NAME_FILTER, ['!', ['in', ['to-string', ['get', 'mmsi']], ['literal', hide]]]] : NAME_FILTER);
}

/* idle camera drift and pulse rings; paused when the hero is off screen */
let raf = 0, heroVisible = true, driftStart = 0;
function startLoop() { if (!raf && !reduced) raf = requestAnimationFrame(frame); }
function frame(ts) {
  raf = 0;
  if (!state.mapReady || document.hidden || !heroVisible) return;
  const t = (ts % 2600) / 2600;
  try {
    map.setPaintProperty('qn-pulse', 'circle-radius', 4 + 14 * t);
    map.setPaintProperty('qn-pulse', 'circle-stroke-opacity', 0.75 * (1 - t));
    if (!state.interacted && !state.exploring && driftStart && !map.isEasing()) {
      map.setBearing(homeView().bearing + 5 * Math.sin((ts - driftStart) / 9000));
    }
  } catch { /* style not ready */ }
  raf = requestAnimationFrame(frame);
}
new IntersectionObserver((es) => { heroVisible = es[0].isIntersecting; if (heroVisible) startLoop(); }, { threshold: 0.05 }).observe($('#bay'));
document.addEventListener('visibilitychange', () => { if (!document.hidden) startLoop(); });

/* ---------- Ships ---------- */
const validDeg = (x) => Number.isFinite(x) && x >= 0 && x < 360;
const headingOf = (v) => (validDeg(v.heading) ? v.heading : validDeg(v.course) ? v.course : 0);
const isShip = (v) => !v.is_gear && Number.isFinite(v.lat) && Number.isFinite(v.lng);
function offset(lat, lng, bearing, metres) {
  const b = bearing * Math.PI / 180;
  return [lng + (metres * Math.sin(b)) / (111320 * Math.cos(lat * Math.PI / 180)), lat + (metres * Math.cos(b)) / 111320];
}
function renderModels() {
  if (!state.mapReady || !map.getSource('qn-3d')) return;
  const z = map.getZoom(), feats = [];
  for (const v of state.vessels.values()) {
    if (!isShip(v)) continue;
    if (state.filter !== 'All' && bucket(v) !== state.filter) continue;
    for (const f of modelFeatures(v, z)) feats.push(f);
  }
  map.getSource('qn-3d').setData({ type: 'FeatureCollection', features: feats });
}
let renderQueued = false;
function queueRender() { if (renderQueued) return; renderQueued = true; setTimeout(() => { renderQueued = false; renderShips(); renderFleet(); }, 600); }
function renderShips() {
  if (!state.mapReady) return;
  const feats = [], wakes = [];
  for (const v of state.vessels.values()) {
    if (!Number.isFinite(v.lat) || !Number.isFinite(v.lng)) continue;
    const t = bucket(v);
    if (state.filter !== 'All' && !v.is_gear && t !== state.filter) continue;
    feats.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [v.lng, v.lat] }, properties: { mmsi: v.mmsi, name: cleanName(v.name) || String(v.mmsi), t, len: v.length || 0, sp: v.speed || 0, hd: headingOf(v), gear: v.is_gear ? 1 : 0 } });
    if (!v.is_gear && v.speed > 0.5 && validDeg(v.course)) {
      const tail = offset(v.lat, v.lng, v.course + 180, clamp(v.speed * 75, 160, 1200));
      wakes.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: [tail, [v.lng, v.lat]] }, properties: {} });
    }
  }
  map.getSource('qn-ships').setData({ type: 'FeatureCollection', features: feats });
  map.getSource('qn-wakes').setData({ type: 'FeatureCollection', features: wakes });
  renderModels();
  const s = state.selected && state.vessels.get(state.selected);
  map.getSource('qn-sel').setData({ type: 'FeatureCollection', features: s ? [{ type: 'Feature', geometry: { type: 'Point', coordinates: [s.lng, s.lat] }, properties: {} }] : [] });
  maskNames(true);
}
function flagImg(code) {
  const src = flagUrl(code, '40x30');
  if (!src) return null;
  const i = el('img'); i.src = src; i.alt = ''; i.loading = 'lazy'; i.width = 24; i.height = 18;
  return i;
}
/* biggest ships in view: the server draws the list first; it is redrawn from
   the live feed. Rows are buttons with data-mmsi, handled by one listener. */
function renderFleet() {
  const ships = biggestShips(state.vessels.values());
  if (ships.length) $('#rows').innerHTML = fleetRowsHtml(ships, tr);
}
$('#rows').addEventListener('click', (e) => {
  const b = e.target.closest('.ship-row'); if (!b) return;
  scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' }); select(String(b.dataset.mmsi), true);
});

/* ---------- Ship card ---------- */

function select(mmsi, fly) {
  const v = state.vessels.get(mmsi);
  if (!v) return;
  state.selected = mmsi; state.interacted = true;
  renderShips();
  if (state.mapReady) { try { map.getSource('qn-track').setData({ type: 'FeatureCollection', features: [] }); } catch { /* ignore */ } }
  if (fly && state.mapReady) map.easeTo({ center: [v.lng, v.lat], zoom: Math.max(map.getZoom(), 13.4), duration: reduced ? 0 : 1600 });
  const card = $('#card'); card.textContent = '';
  const head = el('div', 'card-head');
  const f = flagImg(v.flag_country); if (f) { f.width = 40; f.height = 30; head.append(f); }
  const tt = el('div'); tt.append(el('h2', '', cleanName(v.name) || 'MMSI ' + v.mmsi), el('p', '', typeAndCountry(v, tr)));
  const close = el('button', 'card-close', t('h_close')); close.type = 'button'; close.addEventListener('click', closeCard);
  head.append(tt, close);
  const art = el('div', 'card-art'); art.append(thumb(bucket(v), 190, document.documentElement.dataset.ui === 'dark'));
  const dl = el('dl');
  const moving = v.speed > 0.5;
  const none = t('h_not_given');
  const facts = [
    [t('speed'), (v.speed != null ? Number(v.speed).toFixed(1) : '0.0') + ' kn'],
    [t('status'), t(moving ? 'moving' : 'stopped')],
    [t('destination'), cleanName(v.destination) || none],
    [t('h_size'), v.length ? v.length + ' × ' + (v.width || '?') + ' m' : none],
    [t('draught'), v.draught ? v.draught + ' m' : none],
    [t('h_last_heard'), v.updated_at ? agoText(v.updated_at) : t('h_unknown')],
  ];
  for (const [k, val] of facts) { const d = el('div'); d.append(el('dt', '', k), el('dd', '', val)); dl.append(d); }
  const actions = el('div', 'card-actions');
  const track = el('button', 'btn btn-accent', t('h_track_show')); track.type = 'button';
  track.addEventListener('click', async () => {
    track.disabled = true; track.textContent = t('h_track_loading');
    try {
      const pts = await (await fetch('/api/vessels/' + encodeURIComponent(mmsi) + '/track')).json();
      const coords = pts.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng)).map((p) => [p.lng, p.lat]);
      if (coords.length > 1 && state.mapReady) {
        map.getSource('qn-track').setData({ type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: {} });
        track.textContent = t('h_track_shown');
      } else track.textContent = t('h_track_none');
    } catch { track.textContent = t('h_track_error'); }
  });
  const centre = el('button', 'btn btn-line', t('h_centre')); centre.type = 'button';
  centre.addEventListener('click', () => { scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' }); const cur = state.vessels.get(mmsi); if (cur && state.mapReady) map.easeTo({ center: [cur.lng, cur.lat], zoom: Math.max(map.getZoom(), 13.8), duration: reduced ? 0 : 1400 }); });
  actions.append(track, centre);
  card.append(head, art, dl, actions);
  card.classList.add('open');
}
function closeCard() {
  $('#card').classList.remove('open');
  if (state.selected) { state.selected = null; renderShips(); if (state.mapReady) { try { map.getSource('qn-track').setData({ type: 'FeatureCollection', features: [] }); } catch { /* ignore */ } } }
}

/* ---------- Explore mode: full map control behind a labelled button ---------- */
function enterExplore(focusSearch) {
  if (!state.mapReady) { toast(t('h_map_loading')); return; }
  state.exploring = true; state.interacted = true;
  scrollTo({ top: 0, behavior: 'auto' });
  $('.hero-copy').style.transform = ''; $('.hero-copy').style.opacity = '';
  document.body.classList.add('exploring');
  setInteractive(true);
  map.resize();
  maskNames(true);
  map.easeTo({ pitch: 48, zoom: map.getZoom() + 0.35, padding: { top: 0, bottom: 0, left: 0, right: 0 }, duration: reduced ? 0 : 1200 });
  if (focusSearch) setTimeout(() => $('#q').focus(), 350); else $('#exitBtn').focus();
}
function exitExplore() {
  state.exploring = false;
  document.body.classList.remove('exploring');
  setInteractive(false);
  $('#results').textContent = ''; $('#q').value = '';
  if (state.filter !== 'All') { state.filter = 'All'; renderChips(); renderShips(); }
  map.resize();
  map.easeTo({ ...homeView(), duration: reduced ? 0 : 1600 });
  $('#exploreBtn').focus();
}
function renderChips() {
  const box = $('#chips'); box.textContent = '';
  for (const t of ['All', ...TYPES]) {
    const b = el('button', 'chip' + (state.filter === t ? ' on' : '')); b.type = 'button';
    if (t !== 'All') b.append(thumb(t, 38, false));
    b.append(document.createTextNode(t === 'All' ? tr.t('h_all_ships') : tType(t)));
    b.setAttribute('aria-pressed', state.filter === t ? 'true' : 'false');
    b.addEventListener('click', () => { state.filter = t; renderChips(); renderShips(); });
    box.append(b);
  }
}
$('#exploreBtn').addEventListener('click', () => enterExplore(false));
$('#findBtn').addEventListener('click', () => enterExplore(true));
$('#exitBtn').addEventListener('click', exitExplore);
document.addEventListener('keydown', (e) => { if (e.key !== 'Escape') return; if ($('#card').classList.contains('open')) closeCard(); else if (state.exploring) exitExplore(); });
$('#q').addEventListener('input', (e) => {
  const q = e.target.value.trim().toLowerCase(); const box = $('#results'); box.textContent = '';
  if (q.length < 2) return;
  const found = [...state.vessels.values()].filter((v) => isShip(v) && (cleanName(v.name).toLowerCase().includes(q) || String(v.mmsi).includes(q))).slice(0, 7);
  if (!found.length) { const n = el('button', '', t('h_search_none')); n.type = 'button'; n.disabled = true; box.append(n); return; }
  for (const v of found) {
    const b = el('button'); b.type = 'button';
    b.append(el('span', '', cleanName(v.name) || v.mmsi), el('small', '', v.vessel_type_label ? tType(v.vessel_type_label) : ''));
    b.addEventListener('click', () => { box.textContent = ''; select(String(v.mmsi), true); });
    box.append(b);
  }
});
/* taps on the hero reach the ships without the map ever trapping a scroll */
const hero = $('#bay');
const heroPoint = (e) => { const r = $('#map').getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
hero.addEventListener('click', (e) => { if (state.exploring || e.target.closest('button,a,input,.viewas,.ticker,.maplibregl-ctrl')) return; pick(heroPoint(e)); });
let moveQueued = false;
hero.addEventListener('mousemove', (e) => { if (state.exploring || moveQueued) return; moveQueued = true; requestAnimationFrame(() => { moveQueued = false; hero.style.cursor = hit(heroPoint(e)) ? 'pointer' : ''; }); });

/* ---------- Data ---------- */
const getJSON = async (u) => { const r = await fetch(u); if (!r.ok) throw new Error(u + ' ' + r.status); return r.json(); };
function countUp(node, to) {
  if (reduced || !Number.isFinite(to)) { node.textContent = to; return; }
  const from = parseInt(node.textContent, 10) || 0, t0 = performance.now(), dur = 1100;
  const step = (now) => { const p = clamp((now - t0) / dur, 0, 1); node.textContent = Math.round(from + (to - from) * (1 - Math.pow(1 - p, 3))); if (p < 1) requestAnimationFrame(step); };
  requestAnimationFrame(step);
}
let stats = null;
function heroSub() {
  $('#heroSub').textContent = heroSubFor(stats, state.weather, tr) || '\u00a0';
}
/* "Live" means the receiver was heard in the last 5 minutes, not just that the clock is running */
function liveLine() {
  let newest = 0;
  for (const v of state.vessels.values()) { const ms = v.updated_at ? new Date(v.updated_at).getTime() : 0; if (ms > newest) newest = ms; }
  const line = liveFor(newest ? new Date(newest).toISOString() : null, tr);
  $('.live').classList.toggle('stale', line.stale);
  $('#liveLine').textContent = line.text;
}
async function loadStats() { try { stats = await getJSON('/api/port-stats'); countUp($('#count'), stats.total); heroSub(); } catch (e) { console.warn(e); } }
/* replaces the whole list, so ships that have left the bay drop off the map */
async function loadVessels() {
  try {
    const list = await getJSON('/api/vessels');
    if (!Array.isArray(list)) return;
    const next = new Map();
    for (const v of list) next.set(String(v.mmsi), v);
    state.vessels = next;
    if (state.selected && !next.has(state.selected)) closeCard();
    renderShips(); renderFleet(); liveLine();
  } catch (e) { console.warn(e); }
}
function connect() {
  let ws;
  try { ws = new WebSocket((location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host); } catch { return; }
  ws.addEventListener('message', (ev) => {
    let msg; try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'snapshot' && Array.isArray(msg.vessels)) { for (const v of msg.vessels) state.vessels.set(String(v.mmsi), { ...state.vessels.get(String(v.mmsi)), ...v }); queueRender(); }
    if (msg.type === 'update' && msg.vessel) { const k = String(msg.vessel.mmsi); state.vessels.set(k, { ...state.vessels.get(k), ...msg.vessel }); queueRender(); }
    if (msg.type === 'arrival' && msg.vessel) { state.pulse.unshift({ ...msg.vessel, event: 'arrival', timestamp: new Date().toISOString(), fresh: true }); renderPulse(); }
    if (msg.type === 'departure') loadPulse();
  });
  ws.addEventListener('close', () => setTimeout(connect, 4000));
}

/* weather tiles */

async function loadWeather() {
  try {
    const w = await getJSON('/api/weather'); state.weather = w;
    const tiles = weatherTiles(w, tr); if (!tiles) return;
    const c = w.weather.current;
    $('#tempVal').textContent = tiles.temp;
    $('#tempNote').textContent = tiles.tempNote;
    $('#tempMark').style.left = tiles.tempMark + '%';
    $('#windVal').textContent = tiles.wind;
    $('#windNote').textContent = tiles.windNote;
    $('#windArrow').style.transform = 'rotate(' + tiles.windRotate + 'deg)';
    document.documentElement.style.setProperty('--wind-dur', clamp(32 / Math.max(c.wind_speed_10m, 1), 0.7, 5).toFixed(2) + 's');
    $('#humVal').textContent = tiles.hum;
    $('#humRing').style.strokeDashoffset = tiles.humOffset;
    $('#humNote').textContent = tiles.humNote;
    if (tiles.wave != null) {
      $('#waveVal').textContent = tiles.wave;
      $('#waveNote').textContent = tiles.waveNote;
      $('#waveFront').setAttribute('d', wavePath(tiles.waveAmp, 0));
      $('#waveBack').setAttribute('d', wavePath(tiles.waveAmp * 0.7, 1.6));
      document.documentElement.style.setProperty('--wave-dur', tiles.wavePeriod + 's');
      if (!reduced) document.querySelectorAll('.waves').forEach((n) => n.classList.add('run'));
    }
    heroSub(); renderSunset();
  } catch (e) { console.warn(e); }
}

/* sunset band */
let sunTimes = null;
function renderSunset() {
  const w = state.weather && state.weather.weather;
  if (!w || !w.daily) return;
  const f = sunsetForecast(w);
  const iso = (s) => new Date(s + ':00+07:00');
  sunTimes = { rise: iso(w.daily.sunrise[0]), set: iso(w.daily.sunset[0]), setNext: w.daily.sunset[1] ? iso(w.daily.sunset[1]) : null };
  const sv = sunsetView(f, w.daily.sunset[0], tr);
  $('#sunSky').style.background = `linear-gradient(${sv.colors.sky[0]} 0%, ${sv.colors.sky[1]} 62%, ${sv.colors.sky[2]} 100%)`;
  $('#sunSea').style.backgroundColor = sv.colors.sea;
  $('#sunTime').textContent = sv.time;
  $('#sunKicker').textContent = sv.kicker;
  $('#sunRating').textContent = sv.word;
  $('#sunDesc').textContent = sv.desc;
  [...$('#meter').children].forEach((n, i) => n.classList.toggle('on', i <= sv.index));
  [...$('#meterLabels').children].forEach((n, i) => n.classList.toggle('on', i === sv.index));
  $('#factors').innerHTML = sv.factorsHtml;
  drawSun();
}
function drawSun() {
  const svg = $('#sunScene'); const W = svg.clientWidth || 1200, H = svg.clientHeight || 420;
  if (!sunTimes) return;
  const now = Date.now(), hy = H - 2;
  const frac = clamp((now - sunTimes.rise) / (sunTimes.set - sunTimes.rise), 0, 1);
  const up = now >= sunTimes.rise && now <= sunTimes.set;
  const x0 = W * 0.07, x2 = W * 0.93, top = H * 0.14, cy = hy - 2 * (hy - top);
  const bx = (1 - frac) * (1 - frac) * x0 + 2 * (1 - frac) * frac * (W / 2) + frac * frac * x2;
  const by = (1 - frac) * (1 - frac) * hy + 2 * (1 - frac) * frac * cy + frac * frac * hy;
  const hp = [0, .08, .2, .31, .44, .55, .68, .8, .91, 1].map((p, i) => [p * W, hy - [10, 26, 14, 34, 18, 30, 12, 38, 20, 14][i] * clamp(H / 420, 0.6, 1.2)]);
  let hills = `M0 ${hy + 2} L${hp[0][0]} ${hp[0][1]}`;
  for (let i = 1; i < hp.length - 1; i++) hills += ` Q${hp[i][0].toFixed(0)} ${hp[i][1].toFixed(0)} ${((hp[i][0] + hp[i + 1][0]) / 2).toFixed(0)} ${((hp[i][1] + hp[i + 1][1]) / 2).toFixed(0)}`;
  hills += ` L${W} ${hp[hp.length - 1][1]} L${W} ${hy + 2} Z`;
  const fmt = (d) => clock(d, tr);
  // CJK characters are about twice as wide as Latin ones at this size.
  const textW = (str) => [...str].reduce((a, ch) => a + (/[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uff00-\uffef]/.test(ch) ? 13.5 : 7.6), 0);
  const tag = (x, y, s, anchor) => { const wd = textW(s) + 18; const left = anchor === 'start' ? x : anchor === 'end' ? x - wd : x - wd / 2; return `<rect x="${left}" y="${y - 17}" width="${wd}" height="25" fill="#0b1d24"/><text x="${left + wd / 2}" y="${y}" text-anchor="middle">${s}</text>`; };
  const target = now > sunTimes.set && sunTimes.setNext ? sunTimes.setNext : sunTimes.set;
  const mins = Math.max(0, Math.round((target - now) / 60000));
  $('#sunCount').textContent = sunCountdown(mins, tr);
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.innerHTML = `
    <defs><radialGradient id="sg"><stop offset="0" stop-color="#fff" stop-opacity=".95"/><stop offset=".22" stop-color="#ffe2b0" stop-opacity=".75"/><stop offset="1" stop-color="#ffb060" stop-opacity="0"/></radialGradient></defs>
    <path d="M ${x0} ${hy} Q ${W / 2} ${cy} ${x2} ${hy}" fill="none" stroke="rgba(255,255,255,.5)" stroke-width="2" stroke-dasharray="1 11" stroke-linecap="round"/>
    ${up ? `<circle cx="${bx}" cy="${by}" r="${Math.min(W, H) * 0.3}" fill="url(#sg)"/><circle cx="${bx}" cy="${by}" r="${clamp(W * 0.014, 12, 22)}" fill="#fff6dc"/>` : ''}
    <path d="${hills}" fill="rgba(20,32,52,.5)"/>
    <g class="shimmer">${up ? [0, 1, 2, 3, 4].map((i) => `<line x1="${bx - 46 + i * 9}" x2="${bx + 46 - i * 9}" y1="${hy - 3}" y2="${hy - 3}" stroke-width="2" opacity=".3"/>`).join('') : ''}</g>
    <g fill="#fff" style="font-family:var(--body)" font-size="13" font-weight="600">
      ${tag(14, hy - 54, esc(t('h_sunrise_at').replace('{t}', fmt(sunTimes.rise))), 'start')}
      ${tag(W - 14, hy - 54, esc(t('h_sunset_at').replace('{t}', fmt(sunTimes.set))), 'end')}
      ${up ? tag(clamp(bx, 40, W - 40), by - clamp(W * 0.014, 12, 22) - 16, esc(t('h_sky_now')), 'middle') : ''}
    </g>`;
}
new ResizeObserver(() => drawSun()).observe($('#sunSky'));

/* arrivals */

function renderPulse() {
  $('#pulse').innerHTML = pulseListHtml(state.pulse, tr);
  const tk = $('#ticker');
  const ticker = tickerHtml(state.pulse, tr);
  tk.innerHTML = ticker.html;
  if (!ticker.count) return;
  tk.style.setProperty('--dur', Math.max(30, ticker.count * 7) + 's');
  tk.classList.toggle('run', !reduced);
  state.pulse.forEach((p) => { p.fresh = false; });
}
async function loadPulse() { try { state.pulse = await getJSON('/api/port-pulse'); renderPulse(); } catch (e) { console.warn(e); } }
async function loadStorm() {
  try {
    const snap = await getJSON('/api/storms');
    const card = stormCard(snap, tr, stormFreshness(snap).state);
    $('#stormHead').textContent = card.head;
    $('#stormSub').textContent = card.sub;
  } catch { /* keep what the server rendered */ }
}
async function loadArchive() { try { const a = await getJSON('/api/archive-stats'); if (a && a.totalUnique) $('#trendsLink').textContent = trackedText(a, tr); } catch { /* keep default label */ } }

/* ---------- Page chrome ---------- */
let toastTimer = 0;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2800); }
document.querySelectorAll('.viewas button').forEach((b) => b.addEventListener('click', () => {
  state.sky = b.dataset.sky;
  document.querySelectorAll('.viewas button').forEach((x) => x.classList.toggle('on', x === b));
  applySky(true);
}));
$('#menuBtn').addEventListener('click', () => { const open = $('#top').classList.toggle('open'); $('#menuBtn').setAttribute('aria-expanded', open ? 'true' : 'false'); });
$('#nav').addEventListener('click', (e) => { if (e.target.closest('a')) { $('#top').classList.remove('open'); $('#menuBtn').setAttribute('aria-expanded', 'false'); } });
bindLangSwitcher();
let scrollQueued = false;
addEventListener('scroll', () => {
  if (scrollQueued) return; scrollQueued = true;
  requestAnimationFrame(() => {
    scrollQueued = false;
    const h = $('#bay').clientHeight || 600;
    $('#top').classList.toggle('solid', scrollY > h - 90);
    if (!reduced && !state.exploring && scrollY < h) { const c = $('.hero-copy'); c.style.transform = `translateY(${(scrollY * 0.22).toFixed(1)}px)`; c.style.opacity = clamp(1 - scrollY / (h * 0.75), 0, 1).toFixed(2); }
  });
}, { passive: true });
const io = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } }, { threshold: 0.12, rootMargin: '0px 0px -6% 0px' });
document.querySelectorAll('.rv').forEach((n) => io.observe(n));
let resizeTimer = 0;
addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (state.mapReady && !state.exploring && !state.interacted) map.jumpTo(homeView()); }, 250); });

applySky(true);
liveLine();
renderChips();
loadStats(); loadVessels(); loadWeather(); loadPulse(); loadStorm(); loadArchive();
connect();
initMap();
setInterval(() => { liveLine(); applySky(false); drawSun(); }, 30000);
setInterval(() => { loadStats(); loadPulse(); loadVessels(); }, 60000);
/* the idle camera drift ends at the visitor's first touch, scroll or key press */
const stopDrift = () => { state.interacted = true; };
for (const ev of ['wheel', 'touchstart', 'pointerdown', 'keydown', 'scroll']) addEventListener(ev, stopDrift, { passive: true, once: true });
addEventListener('orientationchange', () => setTimeout(() => { if (state.mapReady && !state.exploring && !state.selected) map.jumpTo(homeView()); }, 400));
setInterval(loadWeather, 15 * 60000);
