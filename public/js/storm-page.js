/* Storm tracker page (server/views/storm-next.html).
   The server renders the page in its language with the status, numbers and
   local weather filled in; this script draws the map, keeps the status live
   and runs explore mode. What may be claimed from a reading of a given age
   comes from storm-state.js, the same rules the server uses. */
import { t, getLang, getLocale, bindLangSwitcher } from '/js/i18n.js?v=38';
import { stormStatusView } from '/js/storm-state.js?v=1';
import { levelTag, LEVELS, stormNums, rainTile, rainBarsHtml, radarLabel } from '/js/storm-view.js?v=1';
import { weatherTiles, wavePath } from '/js/home-view.js?v=1';
import { skyNow, paintBase } from '/next/core.js?v=1';

const KEY = 'CKY69E5ib1MMQDfWMRvg';
const QN = { lat: 13.77, lng: 109.22 };
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
const $ = (s, r = document) => r.querySelector(s);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const tr = { lang: getLang(), locale: getLocale(), t };
const setText = (id, text) => { const n = document.getElementById(id); if (n) n.textContent = text; };

const HEX = { none: '#54e0a0', monitor: '#57c7ff', watch: '#f6b73c', warning: '#ff6b4a', unknown: '#d5dde0' };
const EMPTY = { type: 'FeatureCollection', features: [] };
const hero = $('#hero');
const narrow = () => innerWidth < 760;

// Preview without a live storm: ?storm=warning|watch|monitor|clear shows a
// made-up reading (always flagged as one), &age=240 makes it that many minutes
// old, and ?storm=unavailable shows the page with no reading at all.
const params = new URLSearchParams(location.search);
const DEMO = ['warning', 'watch', 'monitor', 'clear', 'unavailable'].includes(params.get('storm')) ? params.get('storm') : '';
const DEMO_AGE = DEMO && parseInt(params.get('age'), 10) > 0 ? parseInt(params.get('age'), 10) : 0;
if (DEMO) document.body.classList.add('demo');

const state = { snap: null, hasAnswer: false, retries: 0, level: hero.dataset.level || 'unknown', view: null, mapReady: false, exploring: false, sky: null };
const radar = { host: '', frames: [], idx: 0, timer: 0, playing: !reduced };
let map = null, stormMarker = null, linkMarker = null;

/* ---------- Page chrome ---------- */
function initChrome() {
  const top = $('#top'), btn = $('#menuBtn'), nav = $('#nav');
  btn.addEventListener('click', () => { const open = top.classList.toggle('open'); btn.setAttribute('aria-expanded', open ? 'true' : 'false'); });
  nav.addEventListener('click', (e) => { if (e.target.closest('a')) { top.classList.remove('open'); btn.setAttribute('aria-expanded', 'false'); } });
  const onScroll = () => top.classList.toggle('solid', scrollY > (hero.clientHeight || 600) - 90);
  addEventListener('scroll', onScroll, { passive: true }); onScroll();
  const io = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } }, { threshold: 0.12, rootMargin: '0px 0px -6% 0px' });
  document.querySelectorAll('.rv').forEach((n) => io.observe(n));
  // The bottom strip's height decides where the hero text ends (--foot-h in the CSS).
  // On a phone the text's height also decides how tall the first screen is, so
  // the map keeps a clear band above the text (--copy-h, used in the CSS).
  const foot = $('.hero-foot'), copy = $('.hero-copy'), wrap = hero.closest('.hero-wrap') || hero;
  let reframe = 0;
  const ro = new ResizeObserver(() => {
    wrap.style.setProperty('--foot-h', foot.offsetHeight + 'px');
    wrap.style.setProperty('--copy-h', copy.offsetHeight + 'px');
    clearTimeout(reframe);
    reframe = setTimeout(() => { if (state.mapReady && !state.exploring) { map.resize(); frame(false); } }, 200);
  });
  ro.observe(foot); ro.observe(copy);
}

/* ---------- Status ---------- */
const fmtClock = (ms) => new Date(ms).toLocaleTimeString(tr.locale, { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Ho_Chi_Minh' });
const fmtWhen = (ms) => new Date(ms).toLocaleString(tr.locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Ho_Chi_Minh' });

function renderReading() {
  const s = state.snap;
  const view = stormStatusView(s, { t, now: Date.now(), fmtClock, fmtWhen });
  state.view = view;
  state.level = view.cls;
  hero.dataset.level = view.cls;
  setText('levelText', levelTag(view.cls, tr));
  setText('storm-status-title', view.title);
  setText('storm-status-desc', view.desc);
  setText('storm-status-age', view.age);
  setText('storm-updated', view.updated);
  const meta = $('#storm-meta');
  if (view.showMeta) {
    const n = stormNums(s, tr);
    setText('sm-distance', n.distance); setText('sm-dir', n.dir); setText('sm-closest', n.closest);
    setText('sm-eta', n.eta); setText('sm-wind', n.wind); setText('sm-category', n.category); setText('sm-alert', n.alert);
    meta.hidden = false;
  } else meta.hidden = true;
  for (const l of LEVELS) { const c = document.getElementById('lv-' + l); if (c) c.classList.toggle('on', l === view.cls); }
  $('#wholeBtn').textContent = drawnStorm() ? t('storm_whole') : t('st_whole_region');
}

async function loadStorms() {
  try {
    const res = await fetch('/api/storms' + (DEMO ? `?demo=${DEMO}${DEMO_AGE ? `&age=${DEMO_AGE}` : ''}` : ''));
    if (res.status === 503) {
      // No reading to give yet. Just after a restart the server has one within
      // seconds, so ask again shortly a few times before saying it cannot check.
      if (!state.snap && !DEMO && state.retries < 3) { state.retries++; setTimeout(loadStorms, 20000); return; }
      // Not "no storms": keep the last reading, whose age decides what is shown.
      state.hasAnswer = true;
      renderReading(); renderMap(false);
      return;
    }
    if (!res.ok) throw new Error('storm data ' + res.status);
    state.snap = await res.json();
    state.retries = 0;
    state.hasAnswer = true;
    renderReading(); renderMap(true);
  } catch (e) { console.warn('[Storm]', e.message); } // a network error on the visitor's side: leave the page as it is
}

/* ---------- Map ---------- */
// The storm is drawn while the reading is current, and as its last known
// position once it is old; with no reading at all there is nothing to draw.
function drawnStorm() {
  const s = state.snap;
  return s && s.active && s.storm && s.storm.current ? s.storm : null;
}
function padding() {
  const h = hero.clientHeight, w = hero.clientWidth;
  if (state.exploring) return { top: 90, left: 40, right: 60, bottom: 60 };
  if (!narrow()) return { top: 110, left: Math.round(w * 0.46), right: 70, bottom: 90 };
  // On a phone the storm goes in the band between the top bar (or the demo
  // flag) and the top of the text.
  const flag = document.body.classList.contains('demo') && $('.demo-flag');
  const top = Math.max(130, flag ? flag.offsetTop + flag.offsetHeight + 44 : 0);
  const copyTop = $('.hero-copy').offsetTop;
  const bottom = Math.max(Math.round(h * 0.4), h - copyTop + 64);
  return { top, left: 30, right: 30, bottom: Math.min(bottom, h - top - 120) };
}
function frame(animate) {
  if (!state.mapReady) return;
  const storm = drawnStorm();
  let b = [[103, 6], [127, 23]];
  if (storm) {
    const c = storm.current, bb = storm.bbox || [c.lng, c.lat, c.lng, c.lat];
    b = [[Math.min(bb[0], QN.lng, c.lng) - 0.8, Math.min(bb[1], QN.lat, c.lat) - 0.8], [Math.max(bb[2], QN.lng, c.lng) + 0.8, Math.max(bb[3], QN.lat, c.lat) + 0.8]];
  }
  map.fitBounds(b, { padding: padding(), duration: animate && !reduced ? 1600 : 0, maxZoom: 7.5 });
}
function cycloneEl(name, hex) {
  const w = el('div', 'cyclone');
  w.innerHTML = '<svg viewBox="0 0 100 100" aria-hidden="true"><g fill="none" stroke-linecap="round"><path d="M50 50 C50 30 70 22 84 30 C74 26 60 32 58 46" stroke-width="9"/><path d="M50 50 C50 70 30 78 16 70 C26 74 40 68 42 54" stroke-width="9"/><path d="M50 50 C70 50 78 70 70 84 C74 74 68 60 54 58" stroke-width="9"/><path d="M50 50 C30 50 22 30 30 16 C26 26 32 40 46 42" stroke-width="9"/></g><circle cx="50" cy="50" r="11" fill="#fff" stroke="#0b1d24" stroke-width="4"/></svg>';
  w.querySelectorAll('path').forEach((p) => p.setAttribute('stroke', hex));
  w.append(el('div', 'cy-name', name));
  return w;
}
function renderMap(animate) {
  if (!state.mapReady) return;
  const storm = drawnStorm(), current = state.view && state.view.cls !== 'unknown';
  const set = (id, data) => { const src = map.getSource(id); if (src) src.setData(data || EMPTY); };
  set('qn-cone', storm && current && storm.cone);
  set('qn-past', storm && storm.pastTrack);
  set('qn-forecast', storm && current && storm.forecastTrack);
  set('qn-points', storm && storm.points);
  set('qn-link', storm && current ? { type: 'Feature', geometry: { type: 'LineString', coordinates: [[QN.lng, QN.lat], [storm.current.lng, storm.current.lat]] }, properties: {} } : EMPTY);
  try { map.setPaintProperty('qn-forecast', 'line-color', HEX[state.level] || '#ffffff'); } catch { /* layer not ready */ }
  if (stormMarker) { stormMarker.remove(); stormMarker = null; }
  if (linkMarker) { linkMarker.remove(); linkMarker = null; }
  if (storm) {
    // An old reading keeps the storm on the map, labelled as its last known position.
    const label = current ? (storm.name || t('storm_nav')) : `${storm.name || t('storm_nav')} · ${t('storm_leg_last')}`;
    stormMarker = new maplibregl.Marker({ element: cycloneEl(label, HEX[state.level]) }).setLngLat([storm.current.lng, storm.current.lat]).addTo(map);
    const km = state.snap.threat && state.snap.threat.currentDistanceKm;
    if (current && km != null) linkMarker = new maplibregl.Marker({ element: el('div', 'link-label', km + ' km') }).setLngLat([(QN.lng + storm.current.lng) / 2, (QN.lat + storm.current.lat) / 2]).addTo(map);
  }
  // While someone is moving the map themselves, leave the view where they put it.
  if (!state.exploring) frame(animate);
}
function setInteractive(on) {
  for (const h of ['dragPan', 'scrollZoom', 'touchZoomRotate', 'doubleClickZoom', 'dragRotate', 'keyboard', 'boxZoom', 'touchPitch']) {
    try { map[h][on ? 'enable' : 'disable'](); } catch { /* handler missing */ }
  }
}
function paint(force) {
  const next = skyNow('live'), changed = !state.sky || next.key !== state.sky.key;
  state.sky = next;
  if (state.mapReady && (changed || force)) { paintBase(map, next.P, { borders: true }); tintRadar(); }
}
/* The free radar tiles come in blue only, which vanishes on a blue daytime sea.
   By day they are shifted to violet so rain shows on sea and land alike. */
function tintRadar() {
  if (!state.mapReady || !map.getLayer('qn-radar')) return;
  const dark = state.sky && state.sky.dark;
  map.setPaintProperty('qn-radar', 'raster-hue-rotate', dark ? 0 : 85);
  map.setPaintProperty('qn-radar', 'raster-saturation', dark ? 0 : 0.35);
  map.setPaintProperty('qn-radar', 'raster-opacity', dark ? 0.7 : 0.8);
}
function initMap() {
  if (!window.maplibregl) return;
  try {
    map = new maplibregl.Map({ container: 'map', style: `https://api.maptiler.com/maps/streets-v2/style.json?key=${KEY}`, center: [114, 14], zoom: narrow() ? 3.2 : 4.2, attributionControl: false, pixelRatio: Math.min(devicePixelRatio || 1, 2) });
  } catch (e) { console.warn('Map unavailable', e); return; }
  map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
  setInteractive(false);
  map.on('error', () => {});
  // recolour as soon as the style arrives, so the map never shows its default colours while loading
  map.once('style.load', () => { try { paintBase(map, state.sky.P, { borders: true }); } catch { /* painted again on load */ } });
  map.on('load', () => {
    for (const id of ['qn-cone', 'qn-past', 'qn-forecast', 'qn-points', 'qn-link']) map.addSource(id, { type: 'geojson', data: EMPTY });
    map.addLayer({ id: 'qn-cone-fill', type: 'fill', source: 'qn-cone', paint: { 'fill-color': ['match', ['get', 'sev'], 'red', HEX.warning, 'orange', HEX.watch, HEX.none], 'fill-opacity': 0.22 } });
    map.addLayer({ id: 'qn-cone-line', type: 'line', source: 'qn-cone', paint: { 'line-color': ['match', ['get', 'sev'], 'red', HEX.warning, 'orange', HEX.watch, HEX.none], 'line-width': 1.5, 'line-opacity': 0.8 } });
    map.addLayer({ id: 'qn-link', type: 'line', source: 'qn-link', paint: { 'line-color': '#ffffff', 'line-width': 1.5, 'line-dasharray': [1, 3], 'line-opacity': 0.9 } });
    map.addLayer({ id: 'qn-past', type: 'line', source: 'qn-past', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': 3.5, 'line-opacity': 0.9 } });
    map.addLayer({ id: 'qn-forecast', type: 'line', source: 'qn-forecast', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': 3.5, 'line-dasharray': [1.6, 1.6] } });
    map.addLayer({ id: 'qn-points', type: 'circle', source: 'qn-points', paint: { 'circle-radius': 4, 'circle-color': '#ffffff', 'circle-stroke-color': '#0b1d24', 'circle-stroke-width': 1.5 } });
    const pin = el('div', 'qn-pin'); pin.append(el('i'), el('span', '', t('storm_leg_qn')));
    new maplibregl.Marker({ element: pin, anchor: 'left', offset: [-7, 0] }).setLngLat([QN.lng, QN.lat]).addTo(map);
    if (narrow()) { const a = $('#map .maplibregl-ctrl-attrib'); if (a) { a.classList.remove('maplibregl-compact-show'); a.removeAttribute('open'); } }
    state.mapReady = true;
    paint(true);
    hero.classList.add('map-ready');
    renderMap(false);
    loadRadar();
  });
}

/* ---------- Rain radar (RainViewer) ---------- */
const frameUrl = (f) => `${radar.host}${f.path}/256/{z}/{x}/{y}/2/1_1.png`;
function showRadarLabel() {
  const f = radar.frames[radar.idx];
  setText('radarLabel', f ? radarLabel(fmtClock(f.time * 1000), tr) : '');
}
function showFrame(i) {
  radar.idx = i;
  const src = map.getSource('qn-radar');
  if (src && src.setTiles) src.setTiles([frameUrl(radar.frames[i])]);
  showRadarLabel();
}
function playRadar(on) {
  radar.playing = on;
  clearInterval(radar.timer);
  if (on) radar.timer = setInterval(() => { if (!document.hidden) showFrame((radar.idx + 1) % radar.frames.length); }, 900);
  $('#radarBtn').textContent = t(on ? 'st_radar_pause' : 'st_radar_play');
}
async function loadRadar() {
  try {
    const res = await fetch('https://api.rainviewer.com/public/weather-maps.json');
    const data = await res.json();
    radar.host = data.host;
    const past = (data.radar && data.radar.past) || [];
    radar.frames = [...past, ...((data.radar && data.radar.nowcast) || [])];
    if (!radar.frames.length) return;
    radar.idx = past.length ? past.length - 1 : 0;
    map.addSource('qn-radar', { type: 'raster', tiles: [frameUrl(radar.frames[radar.idx])], tileSize: 256, maxzoom: 7 });
    map.addLayer({ id: 'qn-radar', type: 'raster', source: 'qn-radar', paint: { 'raster-opacity': 0.6, 'raster-fade-duration': 0 } }, 'qn-cone-fill');
    tintRadar();
    showRadarLabel();
    $('#radarBtn').hidden = false;
    playRadar(radar.playing);
  } catch (e) { console.warn('Rain radar unavailable', e); }
}
$('#radarBtn').addEventListener('click', () => playRadar(!radar.playing));

/* ---------- Explore mode ---------- */
function enterExplore() {
  if (!state.mapReady) return;
  state.exploring = true;
  scrollTo({ top: 0, behavior: 'auto' });
  document.body.classList.add('exploring');
  setInteractive(true);
  map.resize(); frame(true);
  $('#exitBtn').focus();
}
function exitExplore() {
  state.exploring = false;
  document.body.classList.remove('exploring');
  setInteractive(false);
  map.resize(); frame(true);
  $('#exploreBtn').focus();
}
$('#exploreBtn').addEventListener('click', enterExplore);
$('#exitBtn').addEventListener('click', exitExplore);
$('#focusBtn').addEventListener('click', () => map.flyTo({ center: [QN.lng, QN.lat], zoom: 7.5, padding: padding(), duration: reduced ? 0 : 1200 }));
$('#wholeBtn').addEventListener('click', () => frame(true));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.exploring) exitExplore(); });

/* ---------- Local conditions ---------- */
async function loadWeather() {
  try {
    const res = await fetch('/api/weather');
    if (!res.ok) return;
    const data = await res.json();
    const w = weatherTiles(data, tr);
    if (w) {
      setText('windVal', w.wind); setText('windNote', w.windNote);
      $('#windArrow').style.transform = `rotate(${w.windRotate}deg)`;
      document.documentElement.style.setProperty('--wind-dur', clamp(32 / Math.max(w.wind, 1), 0.7, 5).toFixed(2) + 's');
      setText('tempVal', w.temp); setText('tempNote', w.tempNote);
      $('#tempMark').style.left = w.tempMark + '%';
      if (w.wave != null) {
        setText('waveVal', w.wave); setText('waveNote', w.waveNote);
        $('#waveFront').setAttribute('d', wavePath(w.waveAmp, 0)); $('#waveBack').setAttribute('d', wavePath(w.waveAmp * 0.7, 1.6));
        document.documentElement.style.setProperty('--wave-dur', w.wavePeriod + 's');
        if (!reduced) document.querySelectorAll('.waves').forEach((n) => n.classList.add('run'));
      }
    }
    const rain = rainTile(data, tr);
    if (rain) { setText('rainVal', rain.val); setText('rainNote', rain.note); $('#rainBars').innerHTML = rainBarsHtml(rain.bars); }
  } catch (e) { console.warn('[Storm] local weather', e.message); }
}

bindLangSwitcher();
paint();
initChrome();
loadStorms(); loadWeather();
initMap();
setInterval(() => paint(false), 60000);
setInterval(loadStorms, 5 * 60000);
setInterval(loadWeather, 15 * 60000);
// A reading gets older between fetches: re-check its age every minute so the page stops calling it current.
setInterval(() => {
  if (!state.hasAnswer) return;
  const before = state.level;
  renderReading();
  if (state.level !== before) renderMap(false);
}, 60000);
let resizeTimer = 0;
addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (state.mapReady && !state.exploring) frame(false); }, 250); });
