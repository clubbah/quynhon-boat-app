// Text and HTML builders for the home page (server/views/home.html). Pure
// functions, no DOM: the server uses them to put live values in the page HTML
// and public/js/home.js uses them to keep the page current, so both always
// produce the same words and markup.
//
// `tr` is { lang, locale, t(key), tType(label) }.

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const TZ = 'Asia/Ho_Chi_Minh';
const fill = (s, vars) => String(s).replace(/\{(\w+)\}/g, (m, k) => (vars[k] ?? m));

// Strip the battery suffix some Vietnamese fishing transponders add
// ("NHAT LINH45%"), and squeeze spaces.
export const cleanName = (n) => String(n || '').replace(/[\s-]*\d{1,3}%\s*$/, '').replace(/\s+/g, ' ').trim();
export const shipName = (v) => cleanName(v.name) || String(v.mmsi);

// The five map buckets. Anything else (tug, pilot, ...) is drawn as Other.
export const BUCKETS = ['Cargo', 'Tanker', 'Passenger', 'Fishing', 'Other'];
export const bucket = (v) => (BUCKETS.slice(0, 4).includes(v.vessel_type_label) ? v.vessel_type_label : 'Other');

export function flagUrl(code, size = '40x30') {
  const c = String(code || '').trim().toLowerCase();
  return /^[a-z]{2}$/.test(c) ? `https://flagcdn.com/${size}/${c}.png` : '';
}

export function countryName(code, tr) {
  const c = String(code || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(c)) return '';
  try { return new Intl.DisplayNames([tr.lang, 'en'], { type: 'region' }).of(c) || c; } catch { return c; }
}

// "Cargo · Panama" in the page language.
export function typeAndCountry(v, tr) {
  return [v.vessel_type_label ? tr.tType(v.vessel_type_label) : tr.t('h_vessel'), countryName(v.flag_country, tr)]
    .filter(Boolean).join(' · ');
}

export function clock(date, tr) {
  return new Intl.DateTimeFormat(tr.locale, { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(date));
}

export function longDay(date, tr) {
  return new Intl.DateTimeFormat(tr.locale, { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(date));
}

export function agoText(iso, tr, now = Date.now()) {
  const m = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60000));
  if (m < 1) return tr.t('h_ago_now');
  if (m < 60) return fill(tr.t('h_ago_min'), { n: m });
  const h = Math.round(m / 60);
  return h < 24 ? fill(tr.t('h_ago_hr'), { n: h }) : fill(tr.t('h_ago_day'), { n: Math.round(h / 24) });
}

export const compass = (deg) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round((((deg % 360) + 360) % 360) / 45) % 8];
export function compassWord(deg, tr) {
  const words = tr.t('h_compass_words');
  const i = Math.round((((deg % 360) + 360) % 360) / 45) % 8;
  return Array.isArray(words) ? words[i] : compass(deg);
}

// ── Hero ──

// "Live 14:05 · Thursday, 3 December", or "Last update 12 min ago · ..." when
// nothing has been heard from the receiver for 5 minutes.
export function liveLine(newestIso, tr, now = Date.now()) {
  const stale = newestIso && now - new Date(newestIso).getTime() > 5 * 60000;
  const head = stale ? fill(tr.t('h_last_update'), { ago: agoText(newestIso, tr, now) }) : fill(tr.t('h_live_at'), { time: clock(now, tr) });
  return { stale: !!stale, text: `${head} · ${longDay(now, tr)}` };
}

// "12 moving · 40 at anchor · 27° · wind 14 km/h NE · waves 0.8 m"
export function heroSub(stats, weather, tr) {
  const bits = [];
  if (stats) bits.push(fill(tr.t('h_sub_moving'), { n: stats.moving }), fill(tr.t('h_sub_anchor'), { n: stats.anchored }));
  const c = weather?.weather?.current;
  if (c) {
    bits.push(Math.round(c.temperature_2m) + '°', fill(tr.t('h_sub_wind'), { n: Math.round(c.wind_speed_10m), dir: tr.lang === 'en' ? compass(c.wind_direction_10m) : compassWord(c.wind_direction_10m, tr) }));
    const m = weather.marine?.current;
    if (m && m.wave_height != null) bits.push(fill(tr.t('h_sub_waves'), { n: m.wave_height }));
  }
  return bits.join(' · ');
}

// ── Weather tiles ──

export function weatherTiles(weather, tr) {
  const c = weather?.weather?.current;
  if (!c) return null;
  const m = weather.marine?.current;
  const hum = c.relative_humidity_2m;
  const out = {
    temp: Math.round(c.temperature_2m),
    tempNote: fill(tr.t('h_feels'), { n: Math.round(c.apparent_temperature) }),
    tempMark: clamp(((c.temperature_2m - 10) / 30) * 100, 0, 100),
    wind: Math.round(c.wind_speed_10m),
    windNote: fill(tr.t('h_from'), { dir: compassWord(c.wind_direction_10m, tr) }),
    windRotate: c.wind_direction_10m + 180,
    hum: Math.round(hum),
    humNote: tr.t(hum >= 80 ? 'h_humid' : hum >= 60 ? 'h_comfortable' : 'h_dry'),
    humOffset: (238.76 * (1 - clamp(hum, 0, 100) / 100)).toFixed(1),
    wave: null, waveNote: '',
  };
  if (m && m.wave_height != null) {
    out.wave = m.wave_height;
    out.waveNote = fill(tr.t('h_wave_from'), { dir: compassWord(m.wave_direction, tr), s: Math.round(m.wave_period) });
    out.waveAmp = clamp(m.wave_height * 13, 4, 34);
    out.wavePeriod = clamp(m.wave_period, 3, 14);
  }
  return out;
}

export function wavePath(amp, phase) {
  let d = '';
  for (let x = 0; x <= 800; x += 10) d += (x ? 'L' : 'M') + x + ' ' + (52 + amp * Math.sin((x / 200) * 2 * Math.PI + phase)).toFixed(1);
  return d;
}

// ── Sunset band ──

export const SUN_LEVELS = ['ordinary', 'nice', 'vivid', 'spectacular'];
export const SUN_COLORS = {
  ordinary: { sky: ['#51688a', '#a3a5b4', '#d8b69b'], sea: '#2f455a' },
  nice: { sky: ['#3f5f9a', '#d49a86', '#f6c18a'], sea: '#2c4468' },
  vivid: { sky: ['#2f4a90', '#e0727a', '#ffb066'], sea: '#33325f' },
  spectacular: { sky: ['#23317a', '#d2417a', '#ff8f45'], sea: '#2c2456' },
};
const MARK = { good: '+ ', neutral: '~ ', poor: '− ' };

// f is sunsetForecast()'s result (or null).
export function sunsetView(f, dailySunset, tr) {
  const level = (f && f.level) || 'ordinary';
  return {
    level,
    index: SUN_LEVELS.indexOf(level),
    colors: SUN_COLORS[level],
    kicker: tr.t(f && f.when === 'tomorrow' ? 'h_sunset_tomorrow' : 'h_sunset_tonight'),
    time: (f && f.time) || (dailySunset ? String(dailySunset).split('T')[1] : '--:--'),
    word: tr.t('sunset_' + level),
    desc: tr.t('sunset_desc_' + level),
    factorsHtml: ((f && f.factors) || []).map((x) => `<span>${esc((MARK[x.status] || '') + tr.t('sunset_f_' + x.key))}</span>`).join(''),
  };
}

export function sunCountdown(mins, tr) {
  if (mins >= 60) return fill(tr.t('h_in_hm'), { h: Math.floor(mins / 60), m: mins % 60 });
  if (mins > 0) return fill(tr.t('h_in_m'), { m: mins });
  return tr.t('h_happening');
}

// ── Biggest ships in view ──

// A size is only believed from a named ship with an IMO number: small boats
// with mis-set transponders report 300 m and more (same rule as the server's
// canBeLargest in server/vessel-class.js).
const hasImo = (imo) => /^\d{7}$/.test(String(imo ?? '').trim()) && String(imo).trim() !== '0000000';
export const sizeBelievable = (v) => !!(v && v.name && hasImo(v.imo) && v.length >= 1 && v.length <= 450);

export function biggestShips(vessels, n = 10) {
  return [...vessels]
    .filter((v) => !v.is_gear && Number.isFinite(v.lat) && Number.isFinite(v.lng) && sizeBelievable(v))
    .sort((a, b) => b.length - a.length || String(a.name).localeCompare(String(b.name)))
    .slice(0, n);
}

export function fleetRowsHtml(ships, tr) {
  if (!ships.length) return '';
  const max = ships[0].length;
  return ships.map((v, i) => {
    const f = flagUrl(v.flag_country);
    return `<button class="ship-row" type="button" data-mmsi="${esc(v.mmsi)}">`
      + `<span class="sr-name">${f ? `<img src="${f}" alt="" loading="lazy" width="24" height="18">` : ''}`
      + `<span><b>${esc(shipName(v))}</b><small>${esc(typeAndCountry(v, tr))}</small></span></span>`
      + `<span class="sr-bar"><i class="t-${bucket(v)}" style="--w:${Math.max(6, (v.length / max) * 100).toFixed(1)}%;--i:${i}"></i></span>`
      + `<span class="sr-len">${esc(v.length)} m</span></button>`;
  }).join('');
}

// ── Arrivals ──

export function pulseListHtml(pulse, tr, now = Date.now()) {
  return pulse.filter((p) => p.event === 'arrival').slice(0, 6).map((p) => {
    const f = flagUrl(p.flag_country);
    return `<li${p.fresh ? ' class="new"' : ''}>${f ? `<img src="${f}" alt="" loading="lazy" width="24" height="18">` : '<span></span>'}`
      + `<span><b>${esc(shipName(p))}</b><small>${esc(p.vessel_type_label ? tr.tType(p.vessel_type_label) : tr.t('h_vessel'))}</small></span>`
      + `<time datetime="${esc(p.timestamp)}">${esc(agoText(p.timestamp, tr, now))}</time></li>`;
  }).join('');
}

export function tickerHtml(pulse, tr, now = Date.now()) {
  const items = pulse.slice(0, 10);
  let html = '';
  for (let k = 0; k < 2; k++) {
    for (const p of items) {
      html += `<span${k ? ' aria-hidden="true"' : ''}><b>${esc(tr.t(p.event === 'departure' ? 'pulse_departure' : 'pulse_arrival'))}</b>${esc(shipName(p))}`
        + `<i>${esc([p.vessel_type_label ? tr.tType(p.vessel_type_label) : '', agoText(p.timestamp, tr, now)].filter(Boolean).join(' · '))}</i></span>`;
    }
  }
  return { html, count: items.length };
}

export function trackedText(archive, tr) {
  if (!archive || !archive.totalUnique) return tr.t('nav_trends');
  return fill(tr.t('h_tracked'), { n: Number(archive.totalUnique).toLocaleString(tr.locale) });
}

// ── Storm card ──

// freshness is stormFreshness(snapshot).state from storm-state.js: past 3 hours
// ('stale') the card no longer claims anything about storms.
export function stormCard(snapshot, tr, freshness = 'fresh') {
  if (!snapshot) return { head: tr.t('storm_nav'), sub: tr.t('h_storm_sub') };
  if (freshness === 'stale' || freshness === 'missing') return { head: tr.t('storm_unknown_title'), sub: tr.t('storm_unknown_none') };
  const none = !snapshot.active || !snapshot.threat || snapshot.threat.level === 'none';
  return none
    ? { head: tr.t('storm_clear_title'), sub: tr.t('h_storm_none_sub') }
    : { head: tr.t('h_storm_active'), sub: tr.t('h_storm_active_sub') };
}
