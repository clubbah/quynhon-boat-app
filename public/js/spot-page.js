/* "What's that boat?" page (server/views/spot-next.html).
   The server renders the page text in its language; this script draws the
   look-around view, the list of ships and runs the phone compass. */
import { t, getLang, getLocale, bindLangSwitcher, tType } from '/js/i18n.js?v=39';
import { compassWord as compassWordTr, agoText as agoTextTr, typeAndCountry } from '/js/home-view.js?v=1';
import { compassShort } from '/js/storm-view.js?v=1';
import { KEY, QN, reduced, $, el, clamp, skyNow, toast, getJSON, cleanName, bucket, validDeg, isShip, flagImg, haversineKm, bearingDeg, angleDelta, shipThumb } from '/next/core.js?v=1';

const tr = { lang: getLang(), locale: getLocale(), t, tType };
const fill = (s, vars) => String(s).replace(/\{(\w+)\}/g, (m, k) => (vars[k] ?? m));
const compass = (deg) => compassShort(deg, tr);
const compassWord = (deg) => compassWordTr(deg, tr);
const agoText = (iso) => agoTextTr(iso, tr);

/* The look-around view starts from a public spot on the city beach. */
const VIEWPOINT = { lat: 13.7605, lng: 109.2265, h: 6 };
// A ship within 25 degrees of the centre line can be named: phone compasses drift, and 25 is what the old /spot page used (Lang, 2026-12-03).
const MAX_KM = 40, RETICLE = 25, HORIZON = 0.42;
const SMOOTHING = 0.15;
// Magnetic declination at Quy Nhon (~2026): about -0.6 degrees (true = magnetic - 0.6).
const DECLINATION = -0.6;
const DEBUG = new URLSearchParams(location.search).has('debug');
const vf = $('#vf'), layer = $('#ships');
const st = { mode: 'look', heading: 62, obs: { ...VIEWPOINT }, vessels: [], ships: [], view: [], lock: null, lockId: null, pinned: null, offset: 0, fov: 60, hasHeading: false, touched: false, aligning: false };
// The correction is only ever set in the explicit "Line it up" step. An earlier
// build let any sideways swipe change it, so that old saved value is dropped.
try { localStorage.removeItem('qnSpotOffset'); st.offset = clamp(Number(localStorage.getItem('qnSpotTrim')) || 0, -180, 180); } catch { /* storage blocked */ }
const headingOf = (v) => (validDeg(v.heading) ? v.heading : validDeg(v.course) ? v.course : 0);
const kmText = (d) => (d < 1 ? Math.round(d * 1000) + ' m' : d.toFixed(1) + ' km');

/* ---------- Ships relative to the viewer ---------- */
function compute() {
  const o = st.obs;
  st.range = Math.min(MAX_KM, 3.57 * (Math.sqrt(Math.max(o.h, 2)) + Math.sqrt(20))); // how far a ship stays above the horizon
  st.ships = st.vessels.filter(isShip)
    .map((v) => ({ v, id: String(v.mmsi), d: haversineKm(o.lat, o.lng, v.lat, v.lng), b: bearingDeg(o.lat, o.lng, v.lat, v.lng) }))
    .filter((s) => s.d <= st.range && s.d > 0.03)
    .sort((a, b) => a.d - b.d);
  buildSkyline();
}
/* The ship you are most likely looking at: best alignment first, then nearer, then bigger. */
function pick() {
  st.view = st.ships.map((s) => ({ ...s, off: angleDelta(s.b, st.heading) })).filter((s) => Math.abs(s.off) <= st.fov / 2 + 4);
  let lock = null;
  if (st.pinned) lock = st.view.find((s) => s.id === st.pinned && Math.abs(s.off) <= (st.mode === 'live' ? st.fov / 2 : RETICLE + 6)) || null;
  if (!lock) {
    st.pinned = null;
    let best = Infinity;
    for (const s of st.view) {
      if (Math.abs(s.off) > RETICLE) continue;
      const score = Math.abs(s.off) + s.d * 0.35 - Math.min(5, (s.v.length || 20) / 50);
      if (score < best) { best = score; lock = s; }
    }
  }
  const id = lock ? lock.id : null, changed = id !== st.lockId;
  st.lock = lock; st.lockId = id;
  return changed;
}

/* ---------- The real skyline ----------
   The outline of the hills and islands around the bay, worked out from terrain
   data for where the viewer stands. It is the reference for lining the compass
   up: the drawn hills should sit over the real ones. */
const DEM_Z = 10, R_EARTH = 7.4e6, VEX = 2.4; // terrain zoom, earth radius with normal refraction, vertical stretch
const demTiles = new Map();
const skyline = { prof: null, at: null, busy: false, peak: null };
const tileX = (lng) => ((lng + 180) / 360) * 2 ** DEM_Z;
const tileY = (lat) => { const r = (lat * Math.PI) / 180; return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** DEM_Z; };
function demTile(x, y) {
  const k = x + '/' + y;
  if (!demTiles.has(k)) demTiles.set(k, (async () => {
    try {
      const blob = await (await fetch(`https://api.maptiler.com/tiles/terrain-rgb-v2/${DEM_Z}/${x}/${y}.webp?key=${KEY}`)).blob();
      const bmp = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      const cv = document.createElement('canvas'); cv.width = bmp.width; cv.height = bmp.height;
      const c = cv.getContext('2d', { willReadFrequently: true }); c.drawImage(bmp, 0, 0);
      return { n: bmp.width, d: c.getImageData(0, 0, bmp.width, bmp.height).data };
    } catch (e) { console.warn('terrain tile unavailable', e); return null; }
  })());
  return demTiles.get(k);
}
function elevAt(lat, lng, grid) {
  const X = tileX(lng), Y = tileY(lat), tx = Math.floor(X), ty = Math.floor(Y), t = grid.get(tx + '/' + ty);
  if (!t) return 0;
  const i = Math.min(t.n - 1, Math.floor((X - tx) * t.n)), j = Math.min(t.n - 1, Math.floor((Y - ty) * t.n)), o = (j * t.n + i) * 4;
  return -10000 + (t.d[o] * 65536 + t.d[o + 1] * 256 + t.d[o + 2]) * 0.1;
}
async function buildSkyline() {
  const o = st.obs;
  if (skyline.busy) return;
  if (skyline.at && haversineKm(o.lat, o.lng, skyline.at.lat, skyline.at.lng) < 0.3 && Math.abs(o.h - skyline.at.h) < 15) return;
  skyline.busy = true;
  try {
    const R = 0.3, jobs = [];
    for (let x = Math.floor(tileX(o.lng - R)); x <= Math.floor(tileX(o.lng + R)); x++) for (let y = Math.floor(tileY(o.lat + R)); y <= Math.floor(tileY(o.lat - R)); y++) jobs.push(demTile(x, y).then((t) => [x + '/' + y, t]));
    const grid = new Map((await Promise.all(jobs)).filter((e) => e[1]));
    if (!grid.size) return;
    const prof = new Float32Array(720).fill(-9), cosLat = Math.cos((o.lat * Math.PI) / 180);
    const eye = Math.max(o.h, Math.max(0, elevAt(o.lat, o.lng, grid)) + 2);
    for (let a = 0; a < 720; a++) {
      const b = ((a / 2) * Math.PI) / 180, sn = Math.sin(b), cs = Math.cos(b);
      let best = -9;
      for (let d = 250; d < 32000; d += Math.max(70, d * 0.012)) {
        const e = elevAt(o.lat + (d * cs) / 111320, o.lng + (d * sn) / (111320 * cosLat), grid);
        if (e < 1) continue;
        const ang = (Math.atan2(e - eye - (d * d) / (2 * R_EARTH), d) * 180) / Math.PI;
        if (ang > best) best = ang;
      }
      prof[a] = best;
    }
    skyline.prof = prof; skyline.at = { ...o };
    // the highest point of the Phuong Mai peninsula as seen from here, for its label
    const mid = bearingDeg(o.lat, o.lng, 13.775, 109.285); let pk = null;
    if (haversineKm(o.lat, o.lng, 13.775, 109.285) > 2.5) for (let off = -55; off <= 55; off += 0.5) { const az = (mid + off + 360) % 360, v = prof[Math.round(az * 2) % 720]; if (v > 0.4 && (!pk || v > pk.v)) pk = { az, v }; }
    skyline.peak = pk;
    draw();
  } finally { skyline.busy = false; }
}
const skyAt = (az) => { if (!skyline.prof) return -9; const f = (((az % 360) + 360) % 360) * 2, i = Math.floor(f) % 720, t = f - Math.floor(f); return skyline.prof[i] * (1 - t) + skyline.prof[(i + 1) % 720] * t; };
function drawSkyline(W, H, ppd, hy) {
  const cv = $('#skyline'), dpr = Math.min(devicePixelRatio || 1, 2);
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const c = cv.getContext('2d'); c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, W, H);
  if (!skyline.prof) return;
  const half = st.fov / 2 + 1;
  c.beginPath(); c.moveTo(-2, hy + 1);
  for (let off = -half; off <= half; off += 0.4) c.lineTo(W / 2 + off * ppd, hy - Math.max(0, skyAt(st.heading + off)) * ppd * VEX);
  c.lineTo(W + 2, hy + 1); c.closePath();
  c.fillStyle = document.documentElement.dataset.ui === 'dark' ? '#0d1f27' : '#5f8a7c'; c.fill();
}
/* where the sun is, as a second reference when it is up */
function sunAzEl(date) {
  const rad = Math.PI / 180, y = date.getUTCFullYear();
  const day = (Date.UTC(y, date.getUTCMonth(), date.getUTCDate()) - Date.UTC(y, 0, 0)) / 864e5;
  const hr = date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
  const g = ((2 * Math.PI) / 365) * (day - 1 + (hr - 12) / 24);
  const eqt = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g) - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
  const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
  const ha = (hr * 60 + eqt + 4 * QN.lng) / 4 - 180, lat = QN.lat * rad;
  const cosZ = clamp(Math.sin(lat) * Math.sin(decl) + Math.cos(lat) * Math.cos(decl) * Math.cos(ha * rad), -1, 1), zen = Math.acos(cosZ);
  const a = Math.acos(clamp((Math.sin(lat) * cosZ - Math.sin(decl)) / (Math.cos(lat) * Math.sin(zen)), -1, 1)) / rad;
  return { az: ha > 0 ? (a + 180) % 360 : (540 - a) % 360, el: 90 - zen / rad };
}
const marks = {};
function mark(id, text, cls) { if (!marks[id]) { marks[id] = el('span', 'mark' + (cls ? ' ' + cls : ''), text); $('#marks').append(marks[id]); } return marks[id]; }
function placeMark(m, az, y, W, ppd) {
  const off = angleDelta(az, st.heading);
  if (Math.abs(off) > st.fov / 2 - 2) { m.style.display = 'none'; return; }
  m.style.display = 'block'; m.style.left = (W / 2 + off * ppd).toFixed(1) + 'px'; m.style.top = y.toFixed(1) + 'px';
}
function drawMarks(W, ppd, hy) {
  const sun = sunAzEl(new Date()), ms = mark('sun', t('sv_sun'), 'sun');
  if (sun.el > -0.5) { const y = Math.max(182, hy - sun.el * ppd * VEX - 24); placeMark(ms, sun.az, y, W, ppd); ms.style.setProperty('--drop', Math.max(0, hy - y - 22) + 'px'); } else ms.style.display = 'none';
  const mp = mark('peak', t('sv_peak'));
  if (skyline.peak) placeMark(mp, skyline.peak.az, hy - skyline.peak.v * ppd * VEX - 28, W, ppd); else mp.style.display = 'none';
  const mi = mark('isle', t('sv_isle')), o = st.obs, km = haversineKm(o.lat, o.lng, 13.6204, 109.3487), iaz = bearingDeg(o.lat, o.lng, 13.6204, 109.3487);
  if (km > 3 && km < 31 && skyAt(iaz) > -1) placeMark(mi, iaz, hy - Math.max(0, skyAt(iaz)) * ppd * VEX - 28, W, ppd); else mi.style.display = 'none';
}

/* ---------- Drawing ---------- */
/* Side views of the ships, bow to the right, waterline at y = 30, in the same
   paint as the map's ships (home.js LIVERY and the fishing boat model). The
   .b group is the body, dimmed after dark; the .w group is windows and lamps,
   which light up after dark. */
const INK = '#1c2d3a';
const SIDE = {
  Cargo: '<g class="b"><path fill="#22313f" d="M2 22H98L92 30H6Z"/><rect fill="#f3e7cf" x="3" y="20.8" width="94" height="1.4"/>'
    + '<rect fill="#c8553d" x="22" y="16.4" width="14" height="4.4"/><rect fill="#2e7f86" x="22" y="12" width="14" height="4.4"/>'
    + '<rect fill="#e0a23b" x="38" y="16.4" width="14" height="4.4"/><rect fill="#4a6fa5" x="38" y="12" width="14" height="4.4"/><rect fill="#8f9aa3" x="38" y="7.6" width="14" height="4.4"/>'
    + '<rect fill="#4a6fa5" x="54" y="16.4" width="14" height="4.4"/><rect fill="#c8553d" x="54" y="12" width="14" height="4.4"/>'
    + '<rect fill="#2e7f86" x="70" y="16.4" width="14" height="4.4"/><rect fill="#e0a23b" x="70" y="12" width="14" height="4.4"/>'
    + '<rect fill="#ffffff" x="6" y="8" width="12" height="12.8"/><rect fill="#22313f" x="9" y="3" width="4" height="5"/><rect fill="#e0a23b" x="9" y="4.4" width="4" height="1.2"/>'
    + '<rect fill="#dfe6ea" x="92" y="13" width="0.8" height="8"/></g>'
    + '<g class="w"><rect fill="' + INK + '" x="6.6" y="10" width="10.8" height="1.6"/></g>',
  Tanker: '<g class="b"><path fill="#3a1a14" d="M2 23H96L90 30H5Z"/><rect fill="#e8583f" x="3" y="21.4" width="92" height="1.8"/>'
    + '<rect fill="#ffd3c8" x="22" y="20.2" width="62" height="1.2"/><rect fill="#ffe9e2" x="51" y="16.6" width="3" height="3.6"/>'
    + '<rect fill="#ffd3c8" x="34" y="18.2" width="2" height="2"/><rect fill="#ffd3c8" x="70" y="18.2" width="2" height="2"/>'
    + '<rect fill="#ffffff" x="6" y="9" width="12" height="12.4"/><rect fill="#3a1a14" x="9" y="4" width="4" height="5"/><rect fill="#ffffff" x="9" y="5.4" width="4" height="1.2"/>'
    + '<rect fill="#dfe6ea" x="90" y="14" width="0.8" height="7.4"/></g>'
    + '<g class="w"><rect fill="' + INK + '" x="6.6" y="11" width="10.8" height="1.6"/></g>',
  Passenger: '<g class="b"><path fill="#f7fbfc" d="M3 22H97L90 30H8Z"/><rect fill="#1f9c8f" x="5.5" y="25.4" width="87.5" height="1.2"/>'
    + '<rect fill="#ffffff" x="12" y="13" width="70" height="9"/><rect fill="#e6eff2" x="20" y="7" width="50" height="6"/>'
    + '<rect fill="#ff8a3d" x="24" y="19.4" width="8" height="2.2"/><rect fill="#ff8a3d" x="36" y="19.4" width="8" height="2.2"/><rect fill="#ff8a3d" x="48" y="19.4" width="8" height="2.2"/><rect fill="#ff8a3d" x="60" y="19.4" width="8" height="2.2"/>'
    + '<rect fill="#0f4d57" x="42" y="1" width="7" height="6"/><rect fill="#54e0a0" x="42" y="2.8" width="7" height="1.2"/></g>'
    + '<g class="w"><rect fill="' + INK + '" x="14" y="15" width="66" height="1.6"/><rect fill="' + INK + '" x="22" y="9" width="46" height="1.4"/></g>',
  Fishing: '<g class="b"><path fill="#2c8fd4" d="M10 21Q50 24.5 92 16L86 28H15Z"/><path fill="#c9342a" d="M15 28H86L84.6 30H16.2Z"/>'
    + '<path fill="#f2c230" d="M11.2 23Q50 26.4 90.6 18.4L90.2 19.8Q50 27.8 11.6 24.4Z"/><path fill="#c9342a" d="M10 21Q50 24.5 92 16L92 14.8Q50 23.3 10 19.8Z"/>'
    + '<rect fill="#3d9fdc" x="16" y="12" width="20" height="9.6"/><rect fill="#1f6fa8" x="14.5" y="10.8" width="23" height="1.3"/>'
    + '<rect fill="#3d9fdc" x="21" y="7.4" width="9" height="3.4"/><rect fill="#c9342a" x="20.5" y="6.6" width="10" height="1"/>'
    + '<rect fill="#2f6b4c" x="7.5" y="13.4" width="8.5" height="1.1"/><rect fill="#f2c230" x="9" y="14.4" width="0.8" height="6.4"/>'
    + '<rect fill="#7a4a24" x="76" y="2" width="1" height="16.4"/><rect fill="#7a4a24" x="71" y="6" width="11" height="0.8"/><path fill="#da251d" d="M77 2.4h6v3.6h-6Z"/>'
    + '<circle fill="#1d1d1f" cx="32" cy="24" r="1.1"/><circle fill="#1d1d1f" cx="46" cy="24.6" r="1.1"/><circle fill="#1d1d1f" cx="60" cy="24.2" r="1.1"/></g>'
    + '<g class="w"><rect fill="#e9f4fa" x="17" y="14" width="18" height="2.4"/>'
    + '<circle fill="#f4f6f2" cx="44" cy="21.4" r="0.8"/><circle fill="#f4f6f2" cx="52" cy="21.2" r="0.8"/><circle fill="#f4f6f2" cx="60" cy="20.8" r="0.8"/><circle fill="#f4f6f2" cx="68" cy="20.2" r="0.8"/></g>',
  Other: '<g class="b"><path fill="#3f5560" d="M8 22H92L86 30H12Z"/><rect fill="#b9c8cf" x="9" y="20.8" width="82" height="1.4"/>'
    + '<rect fill="#ff7a3d" x="30" y="12" width="24" height="9"/><rect fill="#ffa06e" x="34" y="7" width="16" height="5"/>'
    + '<rect fill="#22313f" x="57" y="9" width="2.5" height="12"/><rect fill="#22313f" x="61" y="9" width="2.5" height="12"/><rect fill="#dfe6ea" x="41.6" y="2" width="0.8" height="5"/></g>'
    + '<g class="w"><rect fill="' + INK + '" x="31" y="14" width="22" height="1.6"/></g>',
};
const nodes = new Map();
function nodeFor(s) {
  let n = nodes.get(s.id);
  if (n) return n;
  const box = el('div', 'sv');
  box.innerHTML = '<svg viewBox="0 0 100 32" aria-hidden="true">' + SIDE[bucket(s.v)] + '</svg>';
  const tag = el('span', 'tag'); box.append(tag);
  box.addEventListener('click', () => { if (dragMoved) return; chooseShip(s.id); });
  layer.append(box);
  n = { box, svg: box.firstChild, tag };
  nodes.set(s.id, n);
  return n;
}
let tapePpd = 0;
function buildTape() {
  const W = vf.clientWidth; st.fov = clamp(W / 13, 56, 96); tapePpd = W / st.fov;
  const strip = $('#tape'); strip.textContent = ''; strip.style.width = 1080 * tapePpd + 'px';
  const names = {}; for (let d = 0; d < 360; d += 45) names[d] = compass(d);
  for (let d = 0; d <= 1080; d += 5) {
    const deg = d % 360, x = d * tapePpd, major = d % 15 === 0;
    const tick = el('i', major ? 'm' : ''); tick.style.left = x + 'px'; strip.append(tick);
    if (names[deg] != null) { const b = el('b', 'c', names[deg]); b.style.left = x + 'px'; strip.append(b); }
    else if (d % 15 === 0) { const b = el('b', '', String(deg)); b.style.left = x + 'px'; strip.append(b); }
  }
}
let queued = false;
const draw = () => { if (!queued) { queued = true; requestAnimationFrame(render); } };
function render() {
  queued = false;
  const W = vf.clientWidth, H = vf.clientHeight, ppd = W / st.fov;
  // the horizon is kept in the gap between the compass tape and the bottom panel, whatever the screen height
  const sheetTop = H - $('#sheet').offsetHeight, hy = clamp(H * HORIZON, 236, Math.max(236, sheetTop - 74)), drop = clamp(sheetTop - hy - 28, 0, 46);
  vf.style.setProperty('--hz', ((hy / H) * 100).toFixed(2) + '%');
  $('#tape').style.transform = `translateX(${(W / 2 - (st.heading + 360) * tapePpd).toFixed(1)}px)`;
  $('#aimRead').textContent = String(Math.round(st.heading) % 360).padStart(3, '0') + '° ' + compass(st.heading);
  $('#aim').style.height = Math.max(0, hy + drop + 14 - 124) + 'px';
  const changed = pick();
  const seen = new Set(), placed = [];
  // The named ship's tag goes first, then the nearest to the centre line. A
  // name tag is drawn only where it does not touch one already placed, using
  // each tag's own width (the named ship's tag is about twice as wide).
  const order = [...st.view].sort((a, b) => (b.id === st.lockId) - (a.id === st.lockId) || Math.abs(a.off) - Math.abs(b.off));
  const tagW = (txt, lock) => [...txt].length * (lock ? 9.6 : 7.2) + (lock ? 22 : 18);
  for (const s of order) {
    seen.add(s.id);
    const n = nodeFor(s);
    const rel = ((headingOf(s.v) - s.b) * Math.PI) / 180, side = Math.max(0.32, Math.abs(Math.sin(rel)));
    const px = clamp((((s.v.length || 25) * side) / (s.d * 1000) / ((st.fov * Math.PI) / 180)) * W * 1.5, 22, 120);
    const x = W / 2 + s.off * ppd, y = hy + clamp(drop * (1 - s.d / 14), 0, drop);
    n.box.style.transform = `translate(${(x - px / 2).toFixed(1)}px,${(y - px * 0.3).toFixed(1)}px)`;
    n.svg.style.width = px.toFixed(1) + 'px';
    n.svg.style.transform = Math.sin(rel) < 0 ? 'scaleX(-1)' : '';
    n.box.style.opacity = clamp(1.08 - s.d / 30, 0.5, 1).toFixed(2);
    n.box.style.zIndex = String(Math.round(2000 - s.d * 20));
    const isLock = s.id === st.lockId;
    n.box.classList.toggle('lock', isLock);
    n.tag.textContent = isLock ? (cleanName(s.v.name) || 'MMSI ' + s.id) + ' · ' + kmText(s.d) : cleanName(s.v.name) || s.id;
    const half = tagW(n.tag.textContent, isLock) / 2 + 6;
    const room = isLock || (placed.length < 6 && placed.every((p) => x + half < p.l || x - half > p.r));
    n.box.classList.toggle('show', room && !isLock);
    if (room) placed.push({ l: x - half, r: x + half });
  }
  for (const [id, n] of nodes) if (!seen.has(id)) { n.box.remove(); nodes.delete(id); }
  if (changed || st.dirty) { st.dirty = false; renderSheet(); }
  if (changed && st.mode === 'live' && st.lock && navigator.vibrate) navigator.vibrate(60); // only when the named ship changes
  drawSkyline(W, H, ppd, hy); drawMarks(W, ppd, hy);
  drawRadar();
  if (DEBUG) debug();
}
function renderSheet() {
  const who = $('#who'), facts = $('#facts'); who.textContent = ''; facts.textContent = '';
  const s = st.lock;
  if (!s) {
    const box = el('div'); box.append(el('h2', '', t('sv_none_title')), el('p', '', st.view.length ? t('sv_none_turn') : t('sv_none_empty')));
    who.append(box);
    for (const [k, v] of [[t('sv_in_view'), String(st.view.length)], [t('sv_in_range'), String(st.ships.length)], [t('sv_looking'), compassWord(st.heading)]]) { const d = el('div'); d.append(el('dt', '', k), el('dd', '', v)); facts.append(d); }
    return;
  }
  const v = s.v;
  who.append(shipThumb(bucket(v), 128));
  const box = el('div'); box.style.minWidth = '0';
  const p = el('p'); const f = flagImg(v.flag_country); if (f) p.append(f);
  p.append(document.createTextNode(typeAndCountry(v, tr)));
  box.append(el('h2', '', cleanName(v.name) || 'MMSI ' + s.id), p);
  who.append(box);
  const rows = [
    [t('sv_distance'), kmText(s.d)],
    [t('sv_direction'), Math.round(s.b) + '° ' + compass(s.b)],
    [t('sv_speed'), (v.speed != null ? Number(v.speed).toFixed(1) : '0.0') + ' kn'],
    [t('sv_size'), v.length ? v.length + ' × ' + (v.width || '?') + ' m' : t('sv_not_given')],
    [t('sv_going'), cleanName(v.destination) || t('sv_not_given')],
    [t('sv_last_heard'), v.updated_at ? agoText(v.updated_at) : t('sv_unknown')],
  ];
  for (const [k, val] of rows) { const d = el('div'); d.append(el('dt', '', k), el('dd', '', val)); facts.append(d); }
}
function drawRadar() {
  const R = 54, c = 60, km = 12, half = (st.fov / 2) * Math.PI / 180;
  let h = `<circle cx="${c}" cy="${c}" r="${R}" fill="rgba(6,14,20,.62)" stroke="#fff" stroke-opacity=".6"/><circle cx="${c}" cy="${c}" r="${R / 2}" fill="none" stroke="#fff" stroke-opacity=".3"/>`;
  h += `<path d="M${c} ${c}L${c - R * Math.sin(half)} ${c - R * Math.cos(half)}A${R} ${R} 0 0 1 ${c + R * Math.sin(half)} ${c - R * Math.cos(half)}Z" fill="#fff" fill-opacity=".2"/>`;
  for (const s of st.ships) {
    const a = (angleDelta(s.b, st.heading) * Math.PI) / 180, r = Math.min(1, s.d / km) * R;
    const lock = s.id === st.lockId;
    h += `<circle cx="${(c + r * Math.sin(a)).toFixed(1)}" cy="${(c - r * Math.cos(a)).toFixed(1)}" r="${lock ? 4 : 2.2}" fill="${lock ? '#ffcf6b' : '#fff'}"${lock ? ' stroke="#0b1d24" stroke-width="1.2"' : ''}/>`;
  }
  h += `<circle cx="${c}" cy="${c}" r="3" fill="#5cf0a0"/>`;
  $('#radar').innerHTML = h;
}
function renderList() {
  const rows = $('#rows'); rows.textContent = '';
  $('#listLede').textContent = fill(t(st.mode === 'live' ? 'sv_list_from_you' : 'sv_list_from_beach'), { n: st.ships.length, km: Math.round(st.range) });
  for (const s of st.ships) {
    const b = el('button', 'rowb'); b.type = 'button';
    const n = el('span', 'n'); const f = flagImg(s.v.flag_country); if (f) n.append(f);
    const box = el('span'); box.append(el('b', '', cleanName(s.v.name) || s.id), el('small', '', [s.v.vessel_type_label ? tType(s.v.vessel_type_label) : t('h_vessel'), s.v.length ? s.v.length + ' m' : ''].filter(Boolean).join(' · ')));
    n.append(box);
    b.append(n, el('span', 'd', kmText(s.d)), el('span', 'w', fill(t('sv_to_the'), { dir: compassWord(s.b) })));
    b.addEventListener('click', () => { scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' }); chooseShip(s.id); });
    rows.append(b);
  }
}
let statusIsHello = false;
function status(msg) { statusIsHello = false; $('#status').textContent = msg; }
function placeRadar() { $('#radar').style.bottom = $('#sheet').offsetHeight + 14 + 'px'; }

/* ---------- Looking around ---------- */
let tween = 0;
function turnTo(target) {
  cancelAnimationFrame(tween);
  if (reduced) { st.heading = (target + 360) % 360; draw(); return; }
  const from = st.heading, diff = angleDelta(target, from), t0 = performance.now(), dur = clamp(Math.abs(diff) * 9, 250, 900);
  const step = (now) => { const p = clamp((now - t0) / dur, 0, 1), e = 1 - Math.pow(1 - p, 3); st.heading = (from + diff * e + 360) % 360; draw(); if (p < 1) tween = requestAnimationFrame(step); };
  tween = requestAnimationFrame(step);
}
function chooseShip(id) {
  const s = st.ships.find((x) => x.id === id); if (!s) return;
  st.pinned = id; st.touched = true;
  if (st.mode === 'look' || !st.hasHeading) turnTo(s.b); else draw();
}
function stepShip(dir) {
  const sorted = [...st.ships].map((s) => ({ ...s, off: angleDelta(s.b, st.heading) })).sort((a, b) => a.off - b.off);
  if (!sorted.length) return;
  const here = st.lock ? st.lock.off : 0;
  const pool = st.mode === 'live' && st.hasHeading ? sorted.filter((s) => Math.abs(s.off) <= st.fov / 2) : sorted;
  if (!pool.length) return;
  let next = dir > 0 ? pool.find((s) => s.off > here + 0.01 && s.id !== st.lockId) : [...pool].reverse().find((s) => s.off < here - 0.01 && s.id !== st.lockId);
  if (!next) next = dir > 0 ? pool[0] : pool[pool.length - 1];
  chooseShip(next.id);
}
$('#nextBtn').addEventListener('click', () => stepShip(1));
$('#prevBtn').addEventListener('click', () => stepShip(-1));
/* Dragging sideways turns the view. With the compass running it trims the alignment instead. */
let dragStart = null, dragMoved = false, hinted = false;
vf.addEventListener('pointerdown', (e) => {
  if (e.target.closest('.sheet,button,a')) return;
  dragStart = { x: e.clientX, y: e.clientY, heading: st.heading, offset: st.offset, horizontal: false }; dragMoved = false;
});
addEventListener('pointermove', (e) => {
  if (!dragStart) return;
  const dx = e.clientX - dragStart.x, dy = e.clientY - dragStart.y;
  if (!dragStart.horizontal) { if (Math.abs(dx) < 8 || Math.abs(dx) < Math.abs(dy)) return; dragStart.horizontal = true; vf.classList.add('dragging'); cancelAnimationFrame(tween); st.touched = true; }
  dragMoved = true;
  const deg = dx / (vf.clientWidth / st.fov);
  if (st.mode === 'live' && st.hasHeading) {
    if (!st.aligning) { if (!hinted) { hinted = true; toast(t('sv_hint_align')); } return; }
    st.offset = ((dragStart.offset - deg + 540) % 360) - 180; applyHeading(); tuneText();
  }
  else { st.heading = (dragStart.heading - deg + 720) % 360; st.pinned = null; draw(); }
});
const endDrag = () => {
  if (!dragStart) return;
  if (dragStart.horizontal && st.aligning) saveTrim();
  dragStart = null; vf.classList.remove('dragging'); setTimeout(() => { dragMoved = false; }, 0);
};
addEventListener('pointerup', endDrag); addEventListener('pointercancel', endDrag);
vf.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  if (st.mode === 'live' && st.hasHeading) return;
  e.preventDefault(); st.touched = true; st.pinned = null; st.heading = (st.heading + (e.key === 'ArrowRight' ? 5 : -5) + 360) % 360; draw();
});
function saveTrim() { try { localStorage.setItem('qnSpotTrim', String(Math.round(st.offset * 10) / 10)); } catch { /* storage blocked */ } }
function tuneText() {
  const o = Math.round(st.offset);
  $('#tuneText').textContent = st.aligning ? t('sv_tune_drag') : o === 0 ? t('sv_tune_q') : fill(t('sv_tune_fixed'), { n: Math.abs(o) });
  $('#alignBtn').textContent = st.aligning ? t('sv_done') : t('sv_align');
}
function setAligning(on) {
  st.aligning = on; vf.classList.toggle('aligning', on);
  if (!on) saveTrim();
  tuneText(); placeRadar(); draw();
}
$('#alignBtn').addEventListener('click', () => setAligning(!st.aligning));
$('#tuneReset').addEventListener('click', () => { st.offset = 0; try { localStorage.removeItem('qnSpotTrim'); } catch { /* storage blocked */ } applyHeading(); tuneText(); });

/* ---------- Compass handling ----------
   Carried over unchanged from the current /spot page, where each part was a fix
   for a real phone:
    1. `deviceorientationabsolute` and `deviceorientation` must not share a handler.
       On Android Chrome both fire interleaved and the relative one has an
       arbitrary zero, so a shared handler settles between a real heading and a
       bogus one. Sources are taken in strict priority instead.
    2. `360 - alpha` is only the heading while the phone lies flat. Held upright
       like a camera, raw alpha is off by tens of degrees, so the heading is
       computed from the full rotation: where the back camera points. */
let compassHeading = null, smoothedHeading = null, rawHeading = null, headingSource = null;
let gotAbsolute = false, iosAccuracy = null, warnTimer = null, orientationSensor = null, sensorActive = false, tiltMag = null;
let gpsAccuracy = null, geoWatchId = null, active = false, listAt = 0;
function lerpAngle(from, to, t) {
  let diff = ((to - from + 540) % 360) - 180;
  return ((from + diff * t) + 360) % 360;
}
function combineHeading(backE, backN, topE, topN) {
  const backMag = Math.hypot(backE, backN);
  const topMag = Math.hypot(topE, topN);
  tiltMag = backMag;
  const w = Math.min(backMag / 0.35, 1); // >= ~20 degrees of tilt -> pure camera direction
  let e = 0, n = 0;
  if (backMag > 1e-6) { e += (backE / backMag) * w; n += (backN / backMag) * w; }
  if (topMag > 1e-6) { e += (topE / topMag) * (1 - w); n += (topN / topMag) * (1 - w); }
  if (Math.abs(e) < 1e-9 && Math.abs(n) < 1e-9) return null;
  return ((Math.atan2(e, n) * 180 / Math.PI) + 360) % 360;
}
// Earth frame: X=east, Y=north, Z=up. Device rotation R = Rz(a)*Rx(b)*Ry(g)
// (W3C deviceorientation order). Project the back camera (-Z_device) and
// top edge (+Y_device) onto the horizontal plane.
function headingFromEuler(alpha, beta, gamma) {
  const d = Math.PI / 180;
  const a = alpha * d, b = beta * d, g = gamma * d;
  const ca = Math.cos(a), sa = Math.sin(a);
  const cb = Math.cos(b), sb = Math.sin(b);
  const cg = Math.cos(g), sg = Math.sin(g);
  const backE = -(ca * sg + sa * sb * cg);
  const backN = -(sa * sg - ca * sb * cg);
  const topE = -sa * cb;
  const topN = ca * cb;
  return combineHeading(backE, backN, topE, topN);
}
// Same projection from a unit quaternion [x,y,z,w] (device -> earth ENU).
function headingFromQuaternion(q) {
  const [x, y, z, w] = q;
  const zx = 2 * (x * z + w * y), zy = 2 * (y * z - w * x);
  const yx = 2 * (x * y - w * z), yy = 1 - 2 * (x * x + z * z);
  return combineHeading(-zx, -zy, yx, yy);
}
// Chrome Android: prefer the fused quaternion sensor when available.
function startSensor() {
  if (!('AbsoluteOrientationSensor' in window)) return false;
  try {
    const sensor = new AbsoluteOrientationSensor({ frequency: 20 });
    sensor.addEventListener('reading', () => {
      if (!sensor.quaternion) return;
      sensorActive = true;
      gotAbsolute = true;
      acceptHeading(headingFromQuaternion(sensor.quaternion), 'sensor');
    });
    sensor.addEventListener('error', () => {
      try { sensor.stop(); } catch (e) { /* already stopped */ }
      if (orientationSensor === sensor) { orientationSensor = null; sensorActive = false; }
    });
    sensor.start();
    orientationSensor = sensor;
    return true;
  } catch (e) {
    orientationSensor = null;
    return false;
  }
}
function acceptHeading(heading, source) {
  if (heading == null || !Number.isFinite(heading)) return;
  heading = ((heading + DECLINATION) + 360) % 360;
  rawHeading = heading;
  headingSource = source;
  smoothedHeading = smoothedHeading == null ? heading : lerpAngle(smoothedHeading, heading, SMOOTHING);
  compassHeading = smoothedHeading;
  if (!st.hasHeading) {
    st.hasHeading = true; status(st.offset ? t('sv_st_using_fixed') : t('sv_st_using')); statusIsHello = true;
    setTimeout(() => { if (st.hasHeading && statusIsHello) status(''); }, 5000); // then get out of the way
  }
  applyHeading();
}
function applyHeading() {
  if (compassHeading == null) return;
  st.heading = (compassHeading + st.offset + 360) % 360;
  draw();
}
// Android Chrome: fused absolute orientation (magnetometer + gyro)
function onOrientationAbsolute(e) {
  if (sensorActive) return;
  if (e.alpha == null) return;
  gotAbsolute = true;
  acceptHeading(headingFromEuler(e.alpha, e.beta || 0, e.gamma || 0), 'absolute');
}
// iOS Safari (webkitCompassHeading) + Firefox Android (absolute flag) +
// last-resort relative fallback for devices with neither.
function onOrientationGeneric(e) {
  if (sensorActive) return;
  if (e.webkitCompassHeading != null) {
    gotAbsolute = true;
    iosAccuracy = e.webkitCompassAccuracy != null ? e.webkitCompassAccuracy : null;
    acceptHeading(e.webkitCompassHeading, 'ios'); // already tilt-compensated by CoreMotion
    if (iosAccuracy != null && (iosAccuracy < 0 || iosAccuracy > 30)) compassWarn();
    return;
  }
  if (e.absolute && e.alpha != null) {
    gotAbsolute = true;
    acceptHeading(headingFromEuler(e.alpha, e.beta || 0, e.gamma || 0), 'absolute');
    return;
  }
  if (!gotAbsolute && e.alpha != null) acceptHeading(headingFromEuler(e.alpha, e.beta || 0, e.gamma || 0), 'relative');
}
function compassWarn() { status(t('sv_st_shaky')); }
function debug() {
  const f = (v, n = 1) => (v == null ? '--' : Number(v).toFixed(n));
  const lines = [
    'mode: ' + st.mode + '  src: ' + (headingSource || '--') + (headingSource === 'relative' ? '  (!) no absolute compass' : ''),
    'heading: raw ' + f(rawHeading) + '  smoothed ' + f(smoothedHeading) + '  trim ' + f(st.offset) + '  shown ' + f(st.heading),
    'browser: ' + navigator.userAgent.replace(/^Mozilla\/5\.0 /, '').slice(0, 70),
    'skyline: ' + (skyline.prof ? 'drawn' : 'not loaded') + '  sun az ' + f(sunAzEl(new Date()).az, 0) + ' el ' + f(sunAzEl(new Date()).el, 0),
    tiltMag != null ? 'tilt: ' + f(tiltMag, 2) + (tiltMag >= 0.35 ? '  (camera mode)' : '  (near-flat: top-edge blend)') : null,
    iosAccuracy != null ? 'ios accuracy: +/-' + f(iosAccuracy) + (iosAccuracy < 0 ? ' (uncalibrated)' : '') : null,
    'viewer: ' + f(st.obs.lat, 5) + ', ' + f(st.obs.lng, 5) + '  +/-' + f(gpsAccuracy, 0) + 'm  height ' + f(st.obs.h, 0) + 'm',
    'ships: ' + st.ships.length + ' in range (' + f(st.range, 0) + ' km), ' + st.view.length + ' in view, fov ' + f(st.fov, 0),
  ].filter(Boolean);
  [...st.view].sort((a, b) => Math.abs(a.off) - Math.abs(b.off)).slice(0, 4).forEach((c) => lines.push((c.id === st.lockId ? '* ' : '  ') + (cleanName(c.v.name) || c.id) + '  ' + f(c.d) + 'km  brg ' + f(c.b, 0) + '  off ' + f(c.off, 0)));
  const d = $('#debug'); d.classList.add('on');
  // One line until tapped, so the readout does not hide the view.
  d.textContent = debugFull ? lines.join('\n') + '\n(tap to shrink)'
    : 'compass ' + f(rawHeading) + ' (' + (headingSource || '--') + ')  shown ' + f(st.heading) + '  (tap for more)';
}
let debugFull = false;
$('#debug').addEventListener('click', () => { debugFull = !debugFull; debug(); });

/* ---------- Start / stop the live compass ---------- */
async function startLive() {
  if (st.mode === 'live' || active) { stopLive(t('sv_st_looking')); return; }
  const btn = $('#liveBtn'); btn.disabled = true;
  status(t('sv_st_asking'));
  // iOS compass permission (must come straight from the button press)
  if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
    try {
      const response = await DeviceOrientationEvent.requestPermission();
      if (response !== 'granted') { status(t('sv_st_motion_no')); btn.disabled = false; return; }
    } catch (e) { status(t('sv_st_motion_no')); btn.disabled = false; return; }
  }
  if (!navigator.geolocation) { status(t('sv_st_no_geo')); btn.disabled = false; return; }
  status(t('sv_st_finding'));
  geoWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      const lat = pos.coords.latitude, lng = pos.coords.longitude;
      const away = haversineKm(lat, lng, QN.lat, QN.lng);
      if (away > 60) { stopLive(fill(t('sv_st_far'), { n: Math.round(away) })); return; }
      gpsAccuracy = pos.coords.accuracy ?? null;
      const alt = pos.coords.altitude, altOk = alt != null && pos.coords.altitudeAccuracy != null && pos.coords.altitudeAccuracy < 30;
      st.obs = { lat, lng, h: altOk ? clamp(alt, 2, 200) : 10 };
      if (!active) {
        // Compass priority: quaternion sensor (Chrome Android) > absolute stream >
        // generic stream (iOS webkitCompassHeading / Firefox absolute / relative).
        startSensor();
        addEventListener('deviceorientationabsolute', onOrientationAbsolute, true);
        addEventListener('deviceorientation', onOrientationGeneric, true);
        warnTimer = setTimeout(() => {
          if (!active) return;
          if (!st.hasHeading) status(t('sv_st_no_compass'));
          else if (!gotAbsolute) compassWarn();
        }, 3500);
        active = true; st.mode = 'live'; st.pinned = null;
        vf.classList.add('is-live'); btn.disabled = false; btn.textContent = innerWidth < 900 ? t('sv_stop') : t('sv_stop_long');
        status(t('sv_st_located'));
        tuneText(); placeRadar(); listAt = 0;
      }
      compute();
      if (Date.now() - listAt > 8000) { listAt = Date.now(); renderList(); st.dirty = true; } // a fix arrives about once a second
      draw();
    },
    () => { stopLive(t('sv_st_no_loc')); },
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 2000 },
  );
}
function stopLive(message) {
  active = false;
  if (orientationSensor) { try { orientationSensor.stop(); } catch (e) { /* already stopped */ } orientationSensor = null; }
  sensorActive = false;
  removeEventListener('deviceorientationabsolute', onOrientationAbsolute, true);
  removeEventListener('deviceorientation', onOrientationGeneric, true);
  if (warnTimer) { clearTimeout(warnTimer); warnTimer = null; }
  if (geoWatchId != null) { navigator.geolocation.clearWatch(geoWatchId); geoWatchId = null; }
  compassHeading = smoothedHeading = rawHeading = null; headingSource = null; gotAbsolute = false; iosAccuracy = null; tiltMag = null; gpsAccuracy = null;
  st.mode = 'look'; st.hasHeading = false; st.pinned = null; st.obs = { ...VIEWPOINT };
  st.aligning = false; vf.classList.remove('aligning');
  vf.classList.remove('is-live');
  const btn = $('#liveBtn'); btn.disabled = false; btn.textContent = t('sv_live');
  status(message);
  compute(); renderList(); placeRadar(); st.dirty = true; draw();
}
$('#liveBtn').addEventListener('click', startLive);

/* ---------- Page chrome ---------- */
function initChrome() {
  const top = $('#top'), btn = $('#menuBtn'), nav = $('#nav');
  btn.addEventListener('click', () => { const open = top.classList.toggle('open'); btn.setAttribute('aria-expanded', open ? 'true' : 'false'); });
  nav.addEventListener('click', (e) => { if (e.target.closest('a')) { top.classList.remove('open'); btn.setAttribute('aria-expanded', 'false'); } });
  const onScroll = () => top.classList.toggle('solid', scrollY > (vf.clientHeight || 600) - 90);
  addEventListener('scroll', onScroll, { passive: true }); onScroll();
  const io = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } }, { threshold: 0.12, rootMargin: '0px 0px -6% 0px' });
  document.querySelectorAll('.rv').forEach((n) => io.observe(n));
}

/* ---------- Data and start-up ---------- */
async function loadVessels() {
  try {
    const list = await getJSON('/api/vessels');
    if (!Array.isArray(list)) return;
    st.vessels = list; compute(); renderList(); st.dirty = true; draw();
  } catch (e) { console.warn(e); if (!st.vessels.length) status(t('sv_st_feed')); }
}
const SKY = new URLSearchParams(location.search).get('sky'); // ?sky=day|sunset|night previews a time of day
function sky() { skyNow(['day', 'sunset', 'night'].includes(SKY) ? SKY : 'live'); }
sky();
bindLangSwitcher();
initChrome();
buildTape(); renderSheet(); placeRadar();
status(t('sv_st_looking'));
draw();
loadVessels().then(() => {
  // a slow first turn toward the anchorage shows that the view moves
  if (!st.touched && st.mode === 'look' && st.ships.length) { const far = st.ships.reduce((a, b) => ((b.v.length || 0) > (a.v.length || 0) ? b : a)); turnTo(far.b); st.pinned = far.id; }
});
new ResizeObserver(() => { buildTape(); placeRadar(); draw(); }).observe(vf);
new ResizeObserver(placeRadar).observe($('#sheet'));
setInterval(loadVessels, 30000);
setInterval(sky, 60000);
