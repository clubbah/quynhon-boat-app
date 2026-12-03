/**
 * Storm Monitor
 *
 * Tracks active tropical cyclones near Quy Nhon using GDACS (the UN/EU Global
 * Disaster Alert and Coordination System). GDACS is free, needs no API key,
 * and covers the Western Pacific basin that affects Vietnam (NOAA's hurricane
 * center does not).
 *
 * Flow, mirroring the weather cache in index.js:
 *   1. Fetch the list of active tropical cyclones.
 *   2. Keep only ones in our basin (South China Sea + Western Pacific).
 *   3. For each, fetch its track geometry (past track, forecast track, wind
 *      buffers) and compute how close it gets to Quy Nhon and when.
 *   4. Pick the most threatening storm, grade the threat, and cache it.
 *
 * Alerting is on-site banner only: the frontend reads /api/storms and shows a
 * banner when threat.level is "warning" or "watch". Nothing is persisted —
 * the banner is a pure function of the latest GDACS data.
 */

import { haversine, bearingTo, segmentKm } from './geo.js';

// Quy Nhon — same point the threat distance is measured to (matches map.js center).
const QUY_NHON = { lat: 13.77, lng: 109.22 };

// EVENTS4APP returns every currently-active GDACS event and is reachable from
// the production server. (The MAP/eventtypes=TC variant 404s from the server's
// IP, and SEARCH returns historical storms.) We filter to active tropical
// cyclones in parseEventList below.
const GDACS_EVENTLIST = 'https://www.gdacs.org/gdacsapi/api/events/geteventlist/EVENTS4APP';

// Our basin: South China Sea + Western Pacific genesis region, generous enough
// to catch a storm a week out east of the Philippines, tight enough to skip
// Atlantic / East-Pacific systems we never need to fetch geometry for.
const BASIN = { minLng: 99, maxLng: 170, minLat: -5, maxLat: 45 };

// Every cyclone GDACS currently lists, worldwide (see listCandidates). The
// parameter is "eventtype", singular: "eventtypes" gives HTTP 400.
const GDACS_TC_LIST = 'https://www.gdacs.org/gdacsapi/api/events/geteventlist/MAP?eventtype=TC';

// GDACS keeps a storm listed as current for days after its last advisory (one
// was still listed 2.9 days later), and a real storm near Vietnam gets an
// advisory every 6 hours. So a storm with no update for this long has gone
// quiet: it has dissipated, or GDACS has stopped updating it, and the data
// cannot tell those apart. What happens next depends on what it was:
//   - no threat to Quy Nhon (monitor level): it is treated as over.
//   - already past: at its last advisory the nearest point of its path to
//     Quy Nhon lay on the track it had travelled, not on its forecast. It had
//     come as close as it was going to and was moving away, so it is treated
//     as over, whatever its level. Without this, every storm that passes
//     nearby would leave the page saying it cannot check for days afterwards.
//   - a watch or a warning that was still approaching: it is kept, marked
//     quiet with its last update time, and the pages show it as an old
//     reading they cannot vouch for (see storm-state.js). A threat must not
//     disappear by going silent. It goes away when GDACS marks it not
//     current, drops it from both lists, or a fresh advisory changes it.
const STORM_QUIET_AFTER_MS = 48 * 60 * 60 * 1000;

// Refresh fast while a storm is active so the home banner reads as live, and
// relax when the basin is clear to stay light on the GDACS API.
const ACTIVE_TTL_MS = 8 * 60 * 1000;        // serve cached data for 8 min during a storm
const CALM_TTL_MS = 20 * 60 * 1000;         // ...20 min when nothing is active
const ACTIVE_INTERVAL_MS = 10 * 60 * 1000;  // re-poll GDACS every 10 min during a storm
const CALM_INTERVAL_MS = 30 * 60 * 1000;    // ...every 30 min when clear
const FIRST_RUN_DELAY_MS = 15 * 1000;       // warm the cache shortly after boot

const RETRY_AFTER_MS = 2 * 60 * 1000;       // after a failed refresh, wait before asking GDACS again
const RETRY_INTERVAL_MS = 5 * 60 * 1000;    // the poller's own retry while refreshes are failing
// A hung GDACS connection must not hold a refresh open, so every request has
// a time limit. The two event lists get longer than a storm's track: in
// production from 26 Nov to 3 Dec 2026, 213 of 215 failed refreshes were the
// list timing out at 20 s, with stretches of two hours and more on 27 and 28
// Nov where every retry did. The lists are fetched side by side, so the list
// phase takes 45 s at worst, well inside the 2-minute gap before a retry.
const LIST_TIMEOUT_MS = 45 * 1000;
const TRACK_TIMEOUT_MS = 20 * 1000;

let stormCache = { data: null, fetchedAt: 0 };
let lastFailure = null;   // { at, message } while the most recent refresh attempt failed
let inFlight = null;      // the refresh in progress, shared by everyone who asks meanwhile

// A failed refresh must never read as "no storms". The rule everywhere below:
// a snapshot is only replaced by a complete new one. While refreshes fail,
// callers keep getting the last good snapshot with its old updatedAt, plus
// refreshFailedAt so a page can say it could not check. If there has never
// been a good snapshot they get null, and /api/storms answers 503.
function currentSnapshot() {
  const data = stormCache.data;
  if (!data || !lastFailure) return data;
  return { ...data, refreshFailedAt: new Date(lastFailure.at).toISOString() };
}

// ── Public API ──

// Whether it is time to ask GDACS again: the cached snapshot is older than
// its TTL (or there is none), and the last attempt did not just fail.
function refreshDue(now = Date.now()) {
  const ttl = (stormCache.data && stormCache.data.active) ? ACTIVE_TTL_MS : CALM_TTL_MS;
  if (stormCache.data && (now - stormCache.fetchedAt) < ttl) return false;
  if (lastFailure && (now - lastFailure.at) < RETRY_AFTER_MS) return false;
  return true;
}

// The snapshot, refreshed from GDACS first when a refresh is due. This waits
// for GDACS, so it is for the poller only. See currentSnapshot() for what
// happens when a refresh fails.
export async function getStormSnapshot() {
  if (!refreshDue()) return currentSnapshot();
  return startRefresh();
}

/**
 * What /api/storms answers: whatever snapshot is cached, at once. A visitor's
 * request never waits on GDACS, which can take 45 s to answer or to time out.
 * If a refresh is due it is started behind the answer, and whoever asks next
 * gets the result. With no snapshot at all (just after a restart) this is
 * null and the route answers 503, which the pages treat as "no reading".
 */
export function stormSnapshotNow() {
  if (refreshDue()) startRefresh();
  return currentSnapshot();
}

// Start a refresh, or join the one in progress. The promise never rejects: a
// failure is recorded and the last good snapshot is what it resolves to.
function startRefresh() {
  if (!inFlight) {
    inFlight = (async () => {
      try {
        const data = await buildSnapshot();
        stormCache = { data, fetchedAt: Date.now() };
        lastFailure = null;
      } catch (err) {
        lastFailure = { at: Date.now(), message: err.message };
        const kept = stormCache.data ? `keeping the reading from ${stormCache.data.updatedAt}` : 'no earlier reading to fall back on';
        console.error(`[Storm] Refresh failed (${err.message}), ${kept}`);
      } finally {
        inFlight = null;
      }
      return currentSnapshot();
    })();
  }
  return inFlight;
}

// Synchronous, never fetches: what page renders use, so a slow GDACS can never
// hold up a page. Null until the first fetch after boot has finished.
export function peekStormSnapshot() {
  return currentSnapshot();
}

export function startStormMonitor() {
  console.log('[Storm] Monitor started. Source: GDACS tropical cyclones. ' +
    `Refresh every ${ACTIVE_INTERVAL_MS / 60000} min while active, ` +
    `${CALM_INTERVAL_MS / 60000} min when clear.`);
  // Self-rescheduling loop: poll often while a storm is active so the banner
  // stays live, and back off when the basin is clear. The next run is only
  // scheduled once this one has finished, so a slow refresh can never overlap
  // the next scheduled one, however long GDACS takes. A visitor's request that
  // arrives meanwhile joins the refresh in progress (inFlight) and does not
  // start another.
  const run = async () => {
    let active = false;
    let failing = false;
    try {
      const s = await getStormSnapshot();
      active = !!(s && s.active);
      failing = !s || !!s.refreshFailedAt;
      if (failing) {
        // getStormSnapshot has already logged why. Say nothing about storms:
        // this is "could not check", not "all clear".
      } else if (active) {
        console.log(`[Storm] Active near basin: ${s.storm.name} ` +
          `(${s.threat.level}, ${s.threat.distanceKm} km from Quy Nhon)`);
      } else {
        console.log('[Storm] No active tropical cyclone threatening Quy Nhon.');
      }
    } catch (err) {
      failing = true;
      console.error('[Storm] Check failed:', err.message);
    }
    setTimeout(run, failing ? RETRY_INTERVAL_MS : active ? ACTIVE_INTERVAL_MS : CALM_INTERVAL_MS);
  };
  setTimeout(run, FIRST_RUN_DELAY_MS);
}

// ── Snapshot builder ──

/**
 * Tropical cyclones GDACS lists in our basin, from two lists.
 *
 * EVENTS4APP alone is not enough. It is a hard cap of the 100 most recently
 * updated events of every hazard type, and it ignores paging parameters. On
 * 2026-11-22 it reached back only about 35 hours, because 75 of the 100 rows
 * were daily wildfire batches, and a cyclone GDACS still marked as current
 * (AKVAN-26, Bay of Bengal) was already missing from it, seen from Vietnam
 * and from the production server alike. On a busy wildfire day a storm in
 * our basin could drop off between two advisories, and the tracker would
 * read that as no storm.
 *
 * The second list, MAP?eventtype=TC, is every cyclone GDACS currently lists
 * and nothing else. It answers from the server in about 2 seconds. (A third
 * candidate, eventsbyarea, took 10 to 37 seconds from the server and was
 * dropped.)
 *
 * A storm found in either list counts. An all clear needs more than that,
 * because the cyclone list can honestly be empty in a quiet season, so an
 * empty answer cannot be told from a broken one by looking at it alone:
 *   - both lists answered with a well-formed body, and
 *   - every cyclone the capped list has is also in the cyclone list. If one
 *     is missing there, the cyclone list is incomplete and proves nothing.
 * Otherwise the refresh fails and the last good reading stays up.
 */
async function listCandidates(now = Date.now()) {
  const [app, tc] = await Promise.allSettled([
    fetchJson(GDACS_EVENTLIST, LIST_TIMEOUT_MS),
    fetchJson(GDACS_TC_LIST, LIST_TIMEOUT_MS),
  ]);
  const problems = [];
  const read = (name, result, mayBeEmpty) => {
    if (result.status !== 'fulfilled') { problems.push(`${name}: ${result.reason?.message || result.reason}`); return null; }
    const list = result.value;
    // EVENTS4APP lists every active event of every hazard type (earthquakes,
    // floods, droughts), so in practice it is never empty: a body with no
    // events is a broken response.
    if (!list || !Array.isArray(list.features) || (!mayBeEmpty && list.features.length === 0)) {
      problems.push(`${name}: empty or malformed`);
      return null;
    }
    return parseEventList(list);
  };
  const fromApp = read('GDACS event list', app, false);
  const fromTc = read('GDACS cyclone list', tc, true);

  if (fromApp && fromTc) {
    const inTc = new Set(fromTc.map((e) => e.eventid));
    const missing = fromApp.filter((e) => !inTc.has(e.eventid)).map((e) => e.name);
    if (missing.length) problems.push(`GDACS cyclone list is incomplete, it lacks ${missing.join(', ')}`);
  }

  const byId = new Map();
  for (const ev of [...(fromApp || []), ...(fromTc || [])]) {
    const seen = byId.get(ev.eventid);
    // Keep the newer episode, and never lose a position the other list had.
    if (!seen) { byId.set(ev.eventid, ev); continue; }
    const newer = (ev.episodeid ?? -1) > (seen.episodeid ?? -1) ? ev : seen;
    const older = newer === ev ? seen : ev;
    byId.set(ev.eventid, { ...newer, lng: newer.lng ?? older.lng, lat: newer.lat ?? older.lat, lastUpdate: newer.lastUpdate ?? older.lastUpdate });
  }

  // A storm the lists give no point for cannot be placed yet. It is always a
  // candidate, and is taken or left once its track has been read and its
  // position is known (see buildSnapshot). Guessing from the first vertex of
  // its track would not do: a track starts where the storm formed, which can
  // be thousands of km from where it is now.
  const candidates = [...byId.values()]
    .filter((e) => e.lng == null || e.lat == null || inBasin(e.lng, e.lat))
    .map((e) => ({ ...e, quiet: isQuiet(e, now), unplaced: e.lng == null || e.lat == null }));
  if (!candidates.length && problems.length) throw new Error(problems.join('; '));
  if (problems.length) console.warn('[Storm] a storm list had a problem, carrying on with what was found:', problems.join('; '));
  return { candidates, problems };
}

// GDACS times are UTC written without a marker ("2026-11-19T18:00:00").
function gdacsTime(s) {
  if (typeof s !== 'string' || !s) return NaN;
  return Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(s) ? s : `${s}Z`);
}

// No GDACS update for two days. A storm with no usable time is not quiet:
// when in doubt, treat it as live.
function isQuiet(ev, now) {
  const at = gdacsTime(ev.lastUpdate);
  return Number.isFinite(at) && now - at > STORM_QUIET_AFTER_MS;
}

// Throws whenever the answer would be incomplete. Only two things may come
// back: "GDACS lists no tropical cyclone in our basin" (emptySnapshot), or
// every storm in the basin, loaded.
async function buildSnapshot() {
  const { candidates, problems } = await listCandidates();
  if (!candidates.length) return emptySnapshot();

  const loaded = [];
  const failed = [];
  for (const ev of candidates) {
    try {
      const storm = normalizeStorm(ev, await fetchJson(ev.geometryUrl));
      // A storm the lists gave no point for is placed from its track, and
      // left out here if that puts it in another ocean.
      if (storm && ev.unplaced && !inBasin(storm.current.lng, storm.current.lat)) continue;
      if (storm) {
        const at = gdacsTime(ev.lastUpdate);
        storm.lastUpdateAt = Number.isFinite(at) ? new Date(at).toISOString() : null;
        if (ev.quiet) storm.quiet = true;
        loaded.push(storm);
      } else failed.push(ev.name);
    } catch (err) {
      failed.push(ev.name);
      console.warn('[Storm] geometry fetch failed for', ev.name, '-', err.message);
    }
  }
  // A storm that GDACS lists in the basin but that could not be loaded must
  // not be left out: it may be the one heading here. Before this check, a
  // storm whose track failed to load was dropped, and when every track failed
  // the result was a fresh "no storms" snapshot. One storm that will not load
  // therefore holds back the refresh for all of them until it does; the old
  // reading keeps its old time, which is the honest thing to show.
  if (failed.length) {
    throw new Error(`could not load ${failed.length} of ${candidates.length} storms in the basin: ${failed.join(', ')}`);
  }

  // A storm that has gone quiet (see STORM_QUIET_AFTER_MS) stays only if it
  // was a watch or a warning and was still approaching at its last advisory.
  const storms = loaded.filter((s) => !s.quiet
    || ((s.threat.level === 'watch' || s.threat.level === 'warning') && s.threat.approaching));
  if (!storms.length) {
    // Calling it all clear still needs both lists to have answered properly.
    if (problems.length) throw new Error(problems.join('; '));
    return emptySnapshot();
  }

  // The most threatening storm is the one whose track gets closest to Quy Nhon.
  storms.sort((a, b) => (a.threat.distanceKm ?? 1e9) - (b.threat.distanceKm ?? 1e9));
  const primary = storms[0];
  // The page shows the primary storm only. The rest are listed with enough
  // for the storm history (storm-log.js) to record them too.
  const others = storms.slice(1).map((s) => ({
    eventid: s.eventid, name: s.name, alertlevel: s.alertlevel, category: s.category, windKmh: s.windKmh,
    distanceKm: s.threat.distanceKm, currentDistanceKm: s.threat.currentDistanceKm, level: s.threat.level,
  }));

  const snapshot = {
    active: true,
    updatedAt: new Date().toISOString(),
    quyNhon: QUY_NHON,
    threat: primary.threat,
    storm: primary,
    others,
  };
  // The storm on the page has gone quiet: this reading is as old as GDACS's
  // last word on it, however recently it was fetched. The pages date it from
  // here (storm-state.js) and the daily record does not count it as a check.
  if (primary.quiet && primary.lastUpdateAt) snapshot.quietSince = primary.lastUpdateAt;
  return snapshot;
}

function emptySnapshot() {
  return {
    active: false,
    updatedAt: new Date().toISOString(),
    quyNhon: QUY_NHON,
    threat: { level: 'none', distanceKm: null, etaHours: null },
    storm: null,
    others: [],
  };
}

// ── Demo / preview ──
// There is usually no live storm, so the banner and /storms page can't be seen.
// buildDemoSnapshot returns a synthetic but realistic snapshot for previewing:
// visit /?storm=warning (or watch / monitor) on the home page, or
// /storms?storm=warning. It is only ever returned for the explicit ?demo query
// param on /api/storms — it never enters the cache and the real poller never
// produces it, so ordinary visitors never see it.
const DEMO_STORMS = {
  warning: {
    name: 'Kajiki', alertlevel: 'Red', windKmh: 165, category: 'Typhoon',
    currentDistanceKm: 210, currentBearing: 115, closestKm: 90, etaHours: 30,
  },
  watch: {
    name: 'Peipah', alertlevel: 'Orange', windKmh: 110, category: 'Severe Tropical Storm',
    currentDistanceKm: 480, currentBearing: 100, closestKm: 360, etaHours: 78,
  },
  monitor: {
    name: 'Fung-wong', alertlevel: 'Green', windKmh: 75, category: 'Tropical Storm',
    currentDistanceKm: 1150, currentBearing: 95, closestKm: 720, etaHours: null,
  },
};

// `ageMin` makes the demo reading that many minutes old and marks it as one
// the tracker could not refresh, to preview how the pages treat an old
// reading (/storms?storm=warning&age=240). 'clear' is a demo all clear, which
// only makes sense together with an age.
export function buildDemoSnapshot(level, { ageMin = 0, now = Date.now() } = {}) {
  const age = Number.isFinite(ageMin) && ageMin > 0 ? Math.min(ageMin, 30 * 24 * 60) : 0;
  const stamp = age
    ? { updatedAt: new Date(now - age * 60000).toISOString(), refreshFailedAt: new Date(now).toISOString() }
    : { updatedAt: new Date(now).toISOString() };
  if (level === 'clear') return { ...emptySnapshot(), demo: true, ...stamp };
  const snapshot = demoStorm(level);
  return snapshot && { ...snapshot, ...stamp };
}

function demoStorm(level) {
  const d = DEMO_STORMS[level];
  if (!d) return null;
  const geom = synthGeometry(d.currentDistanceKm, d.currentBearing, d.closestKm);
  const threat = {
    level,
    distanceKm: d.closestKm,
    etaHours: d.etaHours,
    currentDistanceKm: d.currentDistanceKm,
    currentBearing: d.currentBearing,
    closestAt: null,
    bearing: d.currentBearing,
  };
  return {
    active: true,
    demo: true,
    updatedAt: new Date().toISOString(),
    quyNhon: QUY_NHON,
    threat,
    storm: {
      eventid: `demo-${level}`,
      name: d.name,
      alertlevel: d.alertlevel,
      windKmh: d.windKmh,
      category: d.category,
      current: geom.current,
      bbox: geom.bbox,
      pastTrack: geom.pastTrack,
      forecastTrack: geom.forecastTrack,
      cone: featureCollection([]),
      points: geom.points,
      threat,
    },
    others: [],
  };
}

// Build a simple bent track: from far out, through the current position, toward
// a closest-approach point ~closestKm off Quy Nhon. Equirectangular offsets are
// accurate enough for a visual preview and are never used for real threat math.
function synthGeometry(currentKm, bearingDeg, closestKm) {
  const offset = (distKm, brg) => {
    const br = (brg * Math.PI) / 180;
    const dLat = (distKm / 111) * Math.cos(br);
    const dLng = (distKm / (111 * Math.cos((QUY_NHON.lat * Math.PI) / 180))) * Math.sin(br);
    return [QUY_NHON.lng + dLng, QUY_NHON.lat + dLat];
  };
  const lerp = (a, b, tt) => [a[0] + (b[0] - a[0]) * tt, a[1] + (b[1] - a[1]) * tt];

  const origin = offset(currentKm + 750, bearingDeg + 8);
  const cur = offset(currentKm, bearingDeg);
  const closest = offset(closestKm, bearingDeg - 22);
  const beyond = offset(closestKm + 300, bearingDeg - 38);

  const past = [origin, lerp(origin, cur, 0.5), cur];
  const forecast = [cur, lerp(cur, closest, 0.5), closest, beyond];

  const bbox = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [lng, lat] of [...past, ...forecast]) {
    if (lng < bbox[0]) bbox[0] = lng;
    if (lat < bbox[1]) bbox[1] = lat;
    if (lng > bbox[2]) bbox[2] = lng;
    if (lat > bbox[3]) bbox[3] = lat;
  }

  const line = (coords, fc) => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: { forecast: fc } });
  const point = (coords, fc) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: coords }, properties: { forecast: fc } });

  return {
    current: { lng: cur[0], lat: cur[1] },
    bbox,
    pastTrack: featureCollection([line(past, false)]),
    forecastTrack: featureCollection([line(forecast, true)]),
    points: featureCollection([point(cur, false), point(closest, true)]),
  };
}

// ── GDACS event list parsing ──

// The event list is a FeatureCollection with one or more features per event.
// Collapse to one record per eventid, preferring the highest episode and a
// Point geometry for the current centroid position.
export function parseEventList(fc) {
  const byId = new Map();
  for (const f of (fc && fc.features) || []) {
    const p = f.properties || {};
    // EVENTS4APP carries every hazard type; keep only active tropical cyclones.
    if (p.eventtype !== 'TC') continue;
    if (String(p.iscurrent).toLowerCase() === 'false') continue;
    const id = p.eventid;
    if (id == null) continue;

    let lng = null, lat = null;
    if (f.geometry && f.geometry.type === 'Point' && Array.isArray(f.geometry.coordinates)) {
      [lng, lat] = f.geometry.coordinates;
    }

    const rec = byId.get(id) || {
      eventid: id,
      episodeid: p.episodeid ?? null,
      name: p.eventname || p.name || `TC ${id}`,
      alertlevel: p.alertlevel || 'Green',
      alertscore: p.alertscore ?? null,
      geometryUrl: (p.url && p.url.geometry) || buildGeometryUrl(id, p.episodeid),
      affectedCountries: parseCountries(p),
      // Stay null when the list sends no point for the storm (the cyclone
      // list sends each storm as many features and their mix is not stable).
      lng: null, lat: null,
      lastUpdate: null,
    };

    if (rec.lng == null && lng != null) { rec.lng = lng; rec.lat = lat; }
    // The time of the storm's last GDACS update, the latest across its features.
    if (p.todate && (!rec.lastUpdate || String(p.todate) > String(rec.lastUpdate))) rec.lastUpdate = p.todate;
    // Prefer the most recent episode's geometry link.
    if (p.episodeid != null && p.episodeid >= (rec.episodeid ?? -1)) {
      rec.episodeid = p.episodeid;
      if (p.url && p.url.geometry) rec.geometryUrl = p.url.geometry;
    }
    byId.set(id, rec);
  }
  return [...byId.values()];
}

function buildGeometryUrl(eventid, episodeid) {
  const base = `https://www.gdacs.org/gdacsapi/api/polygons/getgeometry?eventtype=TC&eventid=${eventid}`;
  return episodeid != null ? `${base}&episodeid=${episodeid}` : base;
}

// GDACS exposes affected countries as either a string or an array of objects.
// Normalize to a list of uppercase ISO codes so we can check for 'VN'.
function parseCountries(p) {
  const out = [];
  const raw = p.affectedcountries || p.iso3 || p.countryISO || null;
  if (Array.isArray(raw)) {
    for (const c of raw) {
      const code = (c && (c.iso2 || c.iso3 || c.countrycode)) || (typeof c === 'string' ? c : null);
      if (code) out.push(String(code).toUpperCase());
    }
  } else if (typeof raw === 'string') {
    for (const code of raw.split(/[,;]/)) {
      const t = code.trim();
      if (t) out.push(t.toUpperCase());
    }
  }
  return out;
}

export function inBasin(lng, lat) {
  if (lng == null || lat == null) return false;
  return lng >= BASIN.minLng && lng <= BASIN.maxLng && lat >= BASIN.minLat && lat <= BASIN.maxLat;
}

// ── GDACS geometry parsing ──

// Turn one storm's GDACS geometry into ready-to-map GeoJSON plus a threat
// assessment. Buckets: past track lines, forecast track lines, wind-buffer
// polygons (the cone), and position points.
export function normalizeStorm(ev, geom) {
  const lineFeats = [];
  const polyFeats = [];
  const pointFeats = [];
  const positions = []; // {lng,lat,date,wind,forecast} storm-centre samples for threat math
  const bbox = [Infinity, Infinity, -Infinity, -Infinity];

  const extend = (lng, lat) => {
    if (lng < bbox[0]) bbox[0] = lng;
    if (lat < bbox[1]) bbox[1] = lat;
    if (lng > bbox[2]) bbox[2] = lng;
    if (lat > bbox[3]) bbox[3] = lat;
  };
  const walk = (coords) => {
    if (!Array.isArray(coords)) return;
    if (typeof coords[0] === 'number') { extend(coords[0], coords[1]); return; }
    for (const c of coords) walk(c);
  };

  // GDACS often gives only one Point (the current centre) and carries the rest
  // of the track as LineStrings (the path) plus dated wind-buffer Polygons. So
  // gather storm-centre samples from all three: Point coords, LineString
  // vertices (dateless), and Polygon centres (dated). That yields a dense,
  // dated track for the closest-approach and ETA maths.
  for (const f of (geom && geom.features) || []) {
    const g = f.geometry;
    if (!g || !g.coordinates) continue;
    const p = f.properties || {};
    const forecast = isForecast(p);
    const date = p.polygondate || p.todate || null;

    if (g.type === 'Point') {
      const [lng, lat] = g.coordinates;
      positions.push({ lng, lat, date, wind: severity(p), forecast });
      pointFeats.push(pointFeature(g, forecast, p));
      extend(lng, lat);
    } else if (g.type === 'LineString' || g.type === 'MultiLineString') {
      lineFeats.push({ type: 'Feature', geometry: g, properties: { forecast } });
      for (const [lng, lat] of flatCoords(g)) positions.push({ lng, lat, date: null, wind: null, forecast });
      walk(g.coordinates);
    } else if (g.type === 'Polygon' || g.type === 'MultiPolygon') {
      polyFeats.push(polyFeature(g, ev.alertlevel, p));
      const c = centroid(g);
      if (c) positions.push({ lng: c.lng, lat: c.lat, date, wind: severity(p), forecast });
      walk(g.coordinates);
    }
  }

  // Current position = most recent observed (non-forecast, dated) centre.
  const observed = positions.filter((pt) => !pt.forecast && pt.date)
    .sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  const last = observed[observed.length - 1];
  const current = last
    ? { lat: last.lat, lng: last.lng }
    : (ev.lat != null ? { lat: ev.lat, lng: ev.lng } : null);
  if (!current) return null;

  const lastWithWind = [...observed].reverse().find((pt) => pt.wind != null);
  const currentWind = lastWithWind ? lastWithWind.wind : maxWind(positions);
  const threat = computeThreat(positions, current, ev);
  threat.approaching = stillApproaching(geom);

  return {
    eventid: ev.eventid,
    name: cleanName(ev.name),
    alertlevel: ev.alertlevel,
    windKmh: currentWind != null ? Math.round(currentWind) : null,
    category: classify(currentWind),
    current,
    bbox: bbox[0] === Infinity ? null : bbox,
    pastTrack: featureCollection(lineFeats.filter((f) => !f.properties.forecast)),
    forecastTrack: featureCollection(lineFeats.filter((f) => f.properties.forecast)),
    cone: featureCollection(polyFeats),
    points: featureCollection(pointFeats),
    threat,
  };
}

/**
 * Whether, at this advisory, the storm's nearest point to Quy Nhon was still
 * ahead of it: on its forecast track, not on the track it had travelled.
 *
 * Only the track lines are used. GDACS flags each one as forecast or not,
 * while its wind polygons carry no such flag and their dates say nothing
 * once an advisory is old. The forecast has to come at least 1 km nearer
 * than the storm has already been: a forecast line starts where the
 * travelled track ends, so for a storm moving away the two distances are
 * equal, and the margin keeps rounding from deciding it.
 */
export function stillApproaching(geom) {
  let travelled = Infinity;
  let forecast = Infinity;
  const isPt = (c) => Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]);
  for (const f of (geom && geom.features) || []) {
    const g = f.geometry;
    if (!g || !g.coordinates) continue;
    const ahead = f.properties && (f.properties.forecast === true || f.properties.forecast === 'true');
    let km = Infinity;
    if (g.type === 'Point' && isPt(g.coordinates)) {
      km = haversine(QUY_NHON.lat, QUY_NHON.lng, g.coordinates[1], g.coordinates[0]);
    } else if (g.type === 'LineString' || g.type === 'MultiLineString') {
      for (const line of (g.type === 'LineString' ? [g.coordinates] : g.coordinates)) {
        const pts = (line || []).filter(isPt);
        if (pts.length === 1) km = Math.min(km, segmentKm(QUY_NHON.lat, QUY_NHON.lng, pts[0], pts[0]));
        for (let i = 1; i < pts.length; i++) km = Math.min(km, segmentKm(QUY_NHON.lat, QUY_NHON.lng, pts[i - 1], pts[i]));
      }
    } else continue;
    if (ahead) forecast = Math.min(forecast, km); else travelled = Math.min(travelled, km);
  }
  return forecast < travelled - 1;
}

// Closest approach of the whole track to Quy Nhon, plus ETA from the nearest
// forecast point and the storm's current distance/bearing.
export function computeThreat(points, current, ev) {
  let closest = Infinity, closestAt = null, closestBearing = null;
  let fcClosest = Infinity, etaDate = null;

  for (const pt of points) {
    const d = haversine(QUY_NHON.lat, QUY_NHON.lng, pt.lat, pt.lng);
    if (d < closest) {
      closest = d;
      closestAt = pt.date;
      closestBearing = bearingTo(QUY_NHON.lat, QUY_NHON.lng, pt.lat, pt.lng);
    }
    if (pt.forecast && pt.date && d < fcClosest) { fcClosest = d; etaDate = pt.date; }
  }

  const currentDistance = current ? haversine(QUY_NHON.lat, QUY_NHON.lng, current.lat, current.lng) : null;
  const currentBearing = current ? bearingTo(QUY_NHON.lat, QUY_NHON.lng, current.lat, current.lng) : null;
  const distanceKm = Number.isFinite(closest)
    ? Math.round(closest)
    : (currentDistance != null ? Math.round(currentDistance) : null);

  let etaHours = null;
  if (etaDate) {
    const h = (Date.parse(etaDate) - Date.now()) / 3600000;
    if (h > 0) etaHours = Math.round(h);
  }

  return {
    level: gradeThreat({ distanceKm, etaHours, alertlevel: ev.alertlevel, countries: ev.affectedCountries }),
    distanceKm,
    etaHours,
    currentDistanceKm: currentDistance != null ? Math.round(currentDistance) : null,
    currentBearing: currentBearing != null ? Math.round(currentBearing) : null,
    closestAt,
    bearing: closestBearing != null ? Math.round(closestBearing) : null,
  };
}

// Grade combines GDACS alert level with proximity/timing to Quy Nhon.
// warning = banner red, watch = banner amber, monitor = on the page but no
// banner, none = nothing in the basin.
function gradeThreat({ distanceKm, etaHours, alertlevel, countries }) {
  if (distanceKm == null) return 'monitor';
  const hitsVN = Array.isArray(countries) && countries.includes('VN');
  const red = alertlevel === 'Red';
  const orange = alertlevel === 'Orange';
  const soon = (h) => etaHours == null || etaHours < h;

  if ((red && (hitsVN || distanceKm < 400)) || (distanceKm < 200 && soon(72))) return 'warning';
  if ((orange && (hitsVN || distanceKm < 500)) || (distanceKm < 500 && soon(120))) return 'watch';
  return 'monitor';
}

// ── small helpers ──

function isForecast(p) {
  if (typeof p.forecast === 'boolean') return p.forecast;
  if (typeof p.forecast === 'string') return p.forecast.toLowerCase() === 'true';
  const d = p.polygondate ? Date.parse(p.polygondate) : NaN;
  return Number.isFinite(d) ? d > Date.now() : false;
}

function severity(p) {
  const s = p.severitydata && p.severitydata.severity;
  return typeof s === 'number' ? s : null;
}

function maxWind(points) {
  const winds = points.map((pt) => pt.wind).filter((w) => w != null);
  return winds.length ? Math.max(...winds) : null;
}

// Western-Pacific-style intensity labels from sustained wind (km/h).
function classify(wind) {
  if (wind == null) return null;
  if (wind < 63) return 'Tropical Depression';
  if (wind < 89) return 'Tropical Storm';
  if (wind < 118) return 'Severe Tropical Storm';
  if (wind < 150) return 'Typhoon';
  if (wind < 185) return 'Severe Typhoon';
  return 'Super Typhoon';
}

// GDACS names look like "CRISTINA-26"; drop the trailing season suffix.
function cleanName(name) {
  return String(name || '').replace(/-\d{2}$/, '').trim() || 'Tropical Cyclone';
}

function sevFromClass(cls) {
  const m = /Poly_(\w+)/.exec(cls || '');
  return m ? m[1].toLowerCase() : null;
}

function pointFeature(geometry, forecast, p) {
  return {
    type: 'Feature',
    geometry,
    properties: {
      forecast,
      date: p.polygondate || null,
      label: p.polygonlabel || null,
      wind: severity(p),
    },
  };
}

function polyFeature(geometry, alertlevel, p) {
  return {
    type: 'Feature',
    geometry,
    properties: {
      sev: sevFromClass(p.Class) || (alertlevel ? alertlevel.toLowerCase() : 'green'),
      label: p.polygonlabel || null,
    },
  };
}

function featureCollection(features) {
  return { type: 'FeatureCollection', features };
}

// Yield [lng,lat] vertices of a LineString or MultiLineString.
function* flatCoords(g) {
  const lines = g.type === 'LineString' ? [g.coordinates] : g.coordinates;
  for (const line of lines) {
    for (const c of line) if (Array.isArray(c) && typeof c[0] === 'number') yield c;
  }
}

// Approximate centre of a Polygon / MultiPolygon by averaging its ring vertices.
function centroid(g) {
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
  let sx = 0, sy = 0, n = 0;
  for (const rings of polys) {
    for (const ring of rings) {
      for (const pt of ring) {
        if (Array.isArray(pt) && typeof pt[0] === 'number') { sx += pt[0]; sy += pt[1]; n++; }
      }
    }
  }
  return n ? { lng: sx / n, lat: sy / n } : null;
}

async function fetchJson(url, timeoutMs = TRACK_TIMEOUT_MS) {
  const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  // GDACS answers 204 with no body when a list has nothing in it.
  if (res.status === 204) return { type: 'FeatureCollection', features: [] };
  return res.json();
}
