/**
 * Text for the redesigned storm tracker (server/views/storm-next.html), built
 * the same way by the server render (server/render.js) and the page script
 * (public/js/storm-page.js). Pure functions, no DOM.
 *
 * What may be claimed from a reading of a given age is decided by
 * storm-state.js (stormStatusView); this file only formats the numbers.
 *
 * `tr` is { t(key) } in the page language.
 */

const fill = (s, vals) => String(s).replace(/\{(\w+)\}/g, (m, k) => (k in vals ? vals[k] : m));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/** The four levels in order, plus 'unknown' when the page cannot vouch for the reading. */
export const LEVELS = ['none', 'monitor', 'watch', 'warning'];
export const levelTag = (cls, tr) => tr.t('st_lv_' + (LEVELS.includes(cls) ? cls : 'unknown'));

export function compassShort(deg, tr) {
  if (deg == null || !Number.isFinite(Number(deg))) return '';
  const list = tr.t('storm_compass');
  return Array.isArray(list) ? list[Math.round((((deg % 360) + 360) % 360) / 45) % 8] : '';
}

export const etaText = (h, tr) => (h == null ? tr.t('no_data') : h < 48 ? `${h}h` : `${Math.round(h / 24)}d`);

/** The row of numbers under the headline, while a storm is shown as current. */
export function stormNums(snapshot, tr) {
  const st = (snapshot && snapshot.storm) || {};
  const th = (snapshot && snapshot.threat) || {};
  const km = (n) => (n == null ? tr.t('no_data') : `${n} km`);
  const alertKey = { Green: 'storm_alert_green', Orange: 'storm_alert_orange', Red: 'storm_alert_red' }[st.alertlevel];
  return {
    distance: km(th.currentDistanceKm),
    dir: th.currentDistanceKm != null ? compassShort(th.currentBearing != null ? th.currentBearing : th.bearing, tr) : '',
    closest: km(th.distanceKm),
    eta: etaText(th.etaHours, tr),
    wind: st.windKmh != null ? `${st.windKmh} km/h` : tr.t('no_data'),
    category: st.category || tr.t('no_data'),
    alert: alertKey ? tr.t(alertKey) : (st.alertlevel || ''),
  };
}

/** The rain tile: rain this hour and the chance of rain for the next six hours. */
export function rainTile(weather, tr) {
  const c = weather && weather.weather && weather.weather.current;
  if (!c) return null;
  const out = { val: c.precipitation != null ? c.precipitation : 0, note: '', bars: [] };
  const h = weather.weather.hourly;
  const at = h && h.time && c.time ? h.time.findIndex((x) => x.slice(0, 13) === c.time.slice(0, 13)) : -1;
  if (at >= 0 && h.precipitation_probability) {
    for (let i = at; i < Math.min(at + 6, h.time.length); i++) {
      const p = clamp(h.precipitation_probability[i] || 0, 0, 100);
      out.bars.push({ pct: Math.max(3, p * 0.7), hour: h.time[i].slice(11, 13) });
    }
    out.note = fill(tr.t('st_rain_chance'), { n: Math.round(h.precipitation_probability[at] || 0) });
  }
  return out;
}

export const rainBarsHtml = (bars) => bars.map((b) => `<div><i style="height:${b.pct}%"></i><span>${b.hour}</span></div>`).join('');

export const radarLabel = (time, tr) => fill(tr.t('st_radar_label'), { time });
