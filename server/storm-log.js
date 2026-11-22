/**
 * Storm history: one row in storm_log per tropical cyclone, keyed by its
 * GDACS event id. This is what a "storms near Quy Nhon" table is built from.
 *
 * Rows come from two places:
 *
 *   live     recordStorms() is called on the daily record's 15-minute tick
 *            with the tracker's snapshot. It keeps, for every storm in the
 *            basin, the nearest its centre came to Quy Nhon, its peak wind,
 *            its highest GDACS alert level and the highest threat level the
 *            site showed for it.
 *
 *   archive  scripts/backfill-storms.js reads GDACS's own archive of closed
 *            storms and stores the ones whose track passed near Quy Nhon,
 *            with GDACS's dates, alert level and maximum wind.
 *
 * Nothing here deletes or lowers a recorded value: distances only go down,
 * winds and levels only go up.
 */

import { haversine } from './geo.js';

const QUY_NHON = { lat: 13.77, lng: 109.22 };
const LEVEL_RANK = { none: 0, monitor: 1, watch: 2, warning: 3 };
const ALERT_RANK = { Green: 1, Orange: 2, Red: 3 };

const least = (a, b) => (a == null ? b : b == null ? a : Math.min(a, b));
const most = (a, b) => (a == null ? b : b == null ? a : Math.max(a, b));
const higher = (rank, a, b) => ((rank[b] || 0) > (rank[a] || 0) ? b : a);
const int = (n) => (Number.isFinite(n) ? Math.round(n) : null);

// ── Live readings ──

/**
 * Fold the tracker's current snapshot into storm_log. The caller decides
 * whether the snapshot is usable (fresh, not a demo, not a repeat): see
 * stormReading() in daily-log.js. Returns how many storms were recorded.
 */
export function recordStorms(db, snapshot, nowMs = Date.now()) {
  if (!snapshot || !snapshot.active || !snapshot.storm) return 0;
  const primary = snapshot.storm;
  const seen = [{
    eventid: primary.eventid,
    name: primary.name,
    alertlevel: primary.alertlevel,
    windKmh: primary.windKmh,
    km: snapshot.threat?.currentDistanceKm,
    level: snapshot.threat?.level,
  }];
  for (const o of snapshot.others || []) {
    seen.push({ eventid: o.eventid, name: o.name, alertlevel: o.alertlevel, windKmh: o.windKmh, km: o.currentDistanceKm, level: o.level });
  }

  const at = new Date(nowMs).toISOString();
  const get = db.prepare('SELECT * FROM storm_log WHERE eventid = ?');
  const insert = db.prepare(`INSERT INTO storm_log (eventid, name, first_at, last_at, nearest_km, nearest_at,
    peak_wind_kmh, alertlevel, max_level, readings, source, updated_at)
    VALUES (@eventid, @name, @at, @at, @km, @nearest_at, @wind, @alertlevel, @level, 1, 'live', @at)`);
  const update = db.prepare(`UPDATE storm_log SET name = @name, last_at = @last_at, nearest_km = @km, nearest_at = @nearest_at,
    peak_wind_kmh = @wind, alertlevel = @alertlevel, max_level = @level, readings = readings + 1, source = @source,
    updated_at = @at WHERE eventid = @eventid`);

  let n = 0;
  for (const s of seen) {
    // Demo storms carry ids like "demo-warning": only real GDACS ids are logged.
    if (!Number.isInteger(s.eventid)) continue;
    const km = int(s.km);
    const row = get.get(s.eventid);
    if (!row) {
      insert.run({
        eventid: s.eventid, name: s.name || null, at, km, nearest_at: km != null ? at : null,
        wind: int(s.windKmh), alertlevel: s.alertlevel || null, level: LEVEL_RANK[s.level] != null ? s.level : 'monitor',
      });
    } else {
      const nearer = km != null && (row.nearest_km == null || km < row.nearest_km);
      update.run({
        eventid: s.eventid,
        name: s.name || row.name,
        // An archive row already has the storm's own last advisory time.
        last_at: row.source === 'gdacs archive' ? row.last_at : at,
        km: least(row.nearest_km, km),
        nearest_at: nearer ? at : row.nearest_at,
        wind: most(row.peak_wind_kmh, int(s.windKmh)),
        alertlevel: higher(ALERT_RANK, row.alertlevel, s.alertlevel),
        level: higher(LEVEL_RANK, row.max_level, s.level),
        source: row.source,
        at,
      });
    }
    n++;
  }
  return n;
}

// ── GDACS archive ──

// Distance in km from Quy Nhon to the nearest point of the segment a-b, with
// a and b as [lng, lat]. The closest point is found on a flat local map,
// which is accurate enough to pick the point, and its distance is then
// measured properly.
function segmentKm(a, b) {
  const kx = 111.32 * Math.cos((QUY_NHON.lat * Math.PI) / 180);
  const ky = 110.57;
  const ax = (a[0] - QUY_NHON.lng) * kx; const ay = (a[1] - QUY_NHON.lat) * ky;
  const bx = (b[0] - QUY_NHON.lng) * kx; const by = (b[1] - QUY_NHON.lat) * ky;
  const dx = bx - ax; const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
  return haversine(QUY_NHON.lat, QUY_NHON.lng, a[1] + (b[1] - a[1]) * t, a[0] + (b[0] - a[0]) * t);
}

const isPoint = (c) => Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]);

/**
 * The nearest a storm's centre came to Quy Nhon, in km, from a GDACS
 * geometry. Only the track it actually followed counts: forecast lines run
 * on past where the storm really went. Null when there is no track.
 */
export function trackNearestKm(geom) {
  let best = Infinity;
  for (const f of (geom && geom.features) || []) {
    const g = f.geometry;
    const p = f.properties || {};
    if (!g || p.forecast === true || p.forecast === 'true') continue;
    if (g.type === 'Point' && isPoint(g.coordinates)) {
      best = Math.min(best, haversine(QUY_NHON.lat, QUY_NHON.lng, g.coordinates[1], g.coordinates[0]));
    } else if (g.type === 'LineString' || g.type === 'MultiLineString') {
      for (const line of (g.type === 'LineString' ? [g.coordinates] : g.coordinates)) {
        const pts = (line || []).filter(isPoint);
        if (pts.length === 1) best = Math.min(best, segmentKm(pts[0], pts[0]));
        for (let i = 1; i < pts.length; i++) best = Math.min(best, segmentKm(pts[i - 1], pts[i]));
      }
    }
  }
  return Number.isFinite(best) ? Math.round(best) : null;
}

/** One page of GDACS's archive of closed cyclones, all alert levels. */
export function archiveListUrl(from, to, page = 1) {
  return 'https://www.gdacs.org/gdacsapi/api/events/geteventlist/SEARCH?eventlist=TC'
    + `&alertlevel=Green;Orange;Red&fromDate=${from}&toDate=${to}&pageSize=100&pageNumber=${page}`;
}

/**
 * Whether an archive entry is worth fetching the track for. The list gives
 * only where the storm ended, and a storm can pass Quy Nhon and then curve
 * away to Japan or cross into the Bay of Bengal. So this keeps every storm
 * that ended anywhere in the western Pacific or east of India (85 E to the
 * date line, 10 S to 55 N), and any storm GDACS says affected Vietnam. It
 * only leaves out the other oceans.
 */
export function mightComeNear(feature) {
  const p = (feature && feature.properties) || {};
  if (p.eventtype !== 'TC') return false;
  if (/viet\s?nam/i.test(String(p.country || ''))) return true;
  if ((p.affectedcountries || []).some((c) => c && (c.iso2 === 'VN' || c.iso3 === 'VNM'))) return true;
  const c = feature.geometry && feature.geometry.type === 'Point' ? feature.geometry.coordinates : null;
  return isPoint(c) && c[0] >= 85 && c[0] <= 180 && c[1] >= -10 && c[1] <= 55;
}

// GDACS writes its times as "2025-11-01T06:00:00": UTC with no marker. Stored
// like that, a page on a server in another time zone would read it as local
// time and could show the wrong day. Store it marked as UTC.
function utc(s) {
  if (typeof s !== 'string' || !s) return null;
  return /(Z|[+-]\d{2}:?\d{2})$/.test(s) ? s : `${s}Z`;
}

/**
 * A storm_log row from one entry of GDACS's archive list and that storm's
 * geometry. Null when the entry is not a usable cyclone record.
 */
export function archiveStormRow(feature, geom) {
  const p = (feature && feature.properties) || {};
  if (p.eventtype !== 'TC' || !Number.isInteger(p.eventid)) return null;
  const nearest = trackNearestKm(geom);
  if (nearest == null) return null;
  const wind = p.severitydata && p.severitydata.severity;
  return {
    eventid: p.eventid,
    // GDACS names look like "KALMAEGI-25": the suffix is the season.
    name: String(p.eventname || p.name || '').replace(/-\d{2}$/, '').trim() || null,
    first_at: utc(p.fromdate),
    last_at: utc(p.todate),
    nearest_km: nearest,
    peak_wind_kmh: int(wind),
    alertlevel: ALERT_RANK[p.alertlevel] ? p.alertlevel : null,
  };
}

/**
 * Store an archive row. A storm the live tracker already logged keeps its
 * live fields (threat level, readings) and gains GDACS's dates; distances
 * and winds keep the more extreme value. Returns 'added' or 'merged'.
 */
export function storeArchiveStorm(db, row, nowMs = Date.now()) {
  const at = new Date(nowMs).toISOString();
  const old = db.prepare('SELECT * FROM storm_log WHERE eventid = ?').get(row.eventid);
  if (!old) {
    db.prepare(`INSERT INTO storm_log (eventid, name, first_at, last_at, nearest_km, nearest_at, peak_wind_kmh,
      alertlevel, max_level, readings, source, updated_at)
      VALUES (@eventid, @name, @first_at, @last_at, @nearest_km, NULL, @peak_wind_kmh, @alertlevel, NULL, 0, 'gdacs archive', @at)`)
      .run({ ...row, at });
    return 'added';
  }
  const nearer = row.nearest_km < (old.nearest_km ?? Infinity);
  db.prepare(`UPDATE storm_log SET name = @name, first_at = @first_at, last_at = @last_at, nearest_km = @nearest_km,
    nearest_at = @nearest_at, peak_wind_kmh = @peak_wind_kmh, alertlevel = @alertlevel, source = @source, updated_at = @at
    WHERE eventid = @eventid`).run({
    eventid: row.eventid,
    name: row.name || old.name,
    first_at: row.first_at || old.first_at,
    last_at: row.last_at || old.last_at,
    nearest_km: least(old.nearest_km, row.nearest_km),
    // The archive track has no time for its nearest point.
    nearest_at: nearer ? null : old.nearest_at,
    peak_wind_kmh: most(old.peak_wind_kmh, row.peak_wind_kmh),
    alertlevel: higher(ALERT_RANK, old.alertlevel, row.alertlevel),
    source: old.source === 'live' ? 'live, gdacs archive' : old.source,
    at,
  });
  return 'merged';
}

/** Storms for pages, most recent first. withinKm keeps those that came that near. */
export function getStormLog(db, { withinKm = null, limit = 100 } = {}) {
  const where = withinKm != null ? 'WHERE nearest_km IS NOT NULL AND nearest_km <= @km' : '';
  return db.prepare(`SELECT * FROM storm_log ${where} ORDER BY COALESCE(first_at, updated_at) DESC LIMIT @limit`)
    .all({ km: withinKm, limit });
}
