import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { stormFreshness, stormStatusView } from '../public/js/storm-state.js';
import { translate } from '../public/js/i18n-data.js';

// The storm monitor keeps its cache in module state, so every test loads a
// fresh copy and talks to a fake GDACS.
const LIST_URL = 'https://www.gdacs.org/gdacsapi/api/events/geteventlist/EVENTS4APP';   // capped at 100 events
const TC_URL = 'https://www.gdacs.org/gdacsapi/api/events/geteventlist/MAP?eventtype=TC'; // every current cyclone
const geomUrl = (id) => `https://www.gdacs.org/gdacsapi/api/polygons/getgeometry?eventtype=TC&eventid=${id}&episodeid=5`;

const T0 = Date.parse('2026-11-22T06:00:00Z');
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
// GDACS writes times as UTC with no marker.
const gdacsTime = (ms) => new Date(ms).toISOString().slice(0, 19);

// Shaped like the real EVENTS4APP response (checked 2026-11-22): one Point
// feature per event, every hazard type in one list.
const event = (type, id, name, lng, lat, extra = {}) => ({
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [lng, lat] },
  properties: {
    eventtype: type, eventid: id, episodeid: 5, eventname: name, alertlevel: 'Green', iscurrent: 'true',
    todate: gdacsTime(T0 - 2 * HOUR),
    url: { geometry: type === 'TC' ? geomUrl(id) : `https://www.gdacs.org/other/${id}` },
    affectedcountries: [], ...extra,
  },
});
const quake = event('EQ', 1500001, '', 142.1, 38.2);
const kalmaegi = event('TC', 1001300, 'KALMAEGI-26', 112.5, 13.5, { alertlevel: 'Red', affectedcountries: [{ iso2: 'VN', iso3: 'VNM' }] });
const farStorm = event('TC', 1001301, 'FUNG-WONG-26', 140.0, 15.0);
const atlantic = event('TC', 1001302, 'MELISSA-26', -60.0, 20.0);
const list = (...features) => ({ type: 'FeatureCollection', features });

// The cyclone-only list sends each storm as several features: its point, its
// track and its wind areas, all with the same properties.
const asCycloneList = (ev, { point = true } = {}) => {
  const [lng, lat] = ev.geometry.coordinates;
  const out = [
    { type: 'Feature', geometry: { type: 'LineString', coordinates: [[lng + 1.5, lat - 0.3], [lng, lat]] }, properties: ev.properties },
    { type: 'Feature', geometry: { type: 'Polygon', coordinates: [[[lng, lat], [lng + 1, lat], [lng, lat + 1], [lng, lat]]] }, properties: ev.properties },
  ];
  if (point) out.unshift(ev);
  return out;
};
const cyclones = (...events) => list(...events.flatMap((ev) => asCycloneList(ev)));

// A storm 350 km east of Quy Nhon, observed an hour ago, forecast to pass close.
const geometry = (lng, lat) => ({
  type: 'FeatureCollection',
  features: [
    { type: 'Feature', geometry: { type: 'Point', coordinates: [lng, lat] },
      properties: { polygondate: new Date(T0 - 60 * MIN).toISOString(), severitydata: { severity: 150 } } },
    { type: 'Feature', geometry: { type: 'LineString', coordinates: [[lng, lat], [lng - 2, lat], [lng - 3, lat + 0.2]] },
      properties: { forecast: true } },
  ],
});

// A storm that has already been and gone: it crossed the coast about 10 km
// from Quy Nhon, is now inland to the west, and its forecast leads further away.
const passedGeometry = () => ({
  type: 'FeatureCollection',
  features: [
    { type: 'Feature', geometry: { type: 'Point', coordinates: [108.0, 14.5] },
      properties: { polygondate: new Date(T0 - 60 * MIN).toISOString(), severitydata: { severity: 150 } } },
    { type: 'Feature', geometry: { type: 'LineString', coordinates: [[112.5, 13.5], [109.3, 13.7], [108.0, 14.5]] },
      properties: { forecast: false } },
    { type: 'Feature', geometry: { type: 'LineString', coordinates: [[108.0, 14.5], [106.0, 15.5]] },
      properties: { forecast: true } },
  ],
});

let gdacs;      // url -> body, an Error to throw, 204 for "no content", or another number for an HTTP error
let calls;
let storms;
let quietLogs;

function fakeFetch(url) {
  calls.push(url);
  const hit = gdacs.get(url);
  if (hit instanceof Error) return Promise.reject(hit);
  if (hit === 204) return Promise.resolve({ ok: true, status: 204, json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } });
  if (typeof hit === 'number') return Promise.resolve({ ok: false, status: hit, json: async () => ({}) });
  if (hit === undefined) return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
  return Promise.resolve({ ok: true, status: 200, json: async () => hit });
}

// What GDACS says: the capped list holds everything given, the cyclone list
// holds the cyclones among them unless told otherwise.
function gdacsSays(events, cycloneList) {
  gdacs.set(LIST_URL, list(...events));
  gdacs.set(TC_URL, cycloneList ?? cyclones(...events.filter((e) => e.properties.eventtype === 'TC')));
}

async function freshModule() {
  vi.resetModules();
  storms = await import('../server/storm-monitor.js');
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  gdacs = new Map();
  calls = [];
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  quietLogs = [vi.spyOn(console, 'error').mockImplementation(() => {}), vi.spyOn(console, 'warn').mockImplementation(() => {})];
  await freshModule();
});

afterEach(() => {
  quietLogs.forEach((s) => s.mockRestore());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const later = (ms) => vi.setSystemTime(Date.now() + ms);

describe('storm snapshot: normal readings', () => {
  it('reports all clear when both lists answer and no cyclone is in the basin', async () => {
    gdacsSays([quake, atlantic]);
    const s = await storms.getStormSnapshot();
    expect(s).toMatchObject({ active: false, storm: null, threat: { level: 'none' } });
    expect(s.updatedAt).toBe(new Date(T0).toISOString());
    expect(s.refreshFailedAt).toBeUndefined();
    expect(calls.sort()).toEqual([LIST_URL, TC_URL].sort()); // both lists, and no track for a storm in another ocean
  });

  it('reports a storm in the basin with its threat to Quy Nhon', async () => {
    gdacsSays([quake, kalmaegi]);
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));
    const s = await storms.getStormSnapshot();
    expect(s.active).toBe(true);
    expect(s.storm.name).toBe('KALMAEGI');
    expect(s.storm.eventid).toBe(1001300);
    expect(s.threat.level).toBe('warning');
    expect(s.storm.windKmh).toBe(150);
    expect(storms.peekStormSnapshot()).toEqual(s);
  });

  it('lists the other storms in the basin with what the storm history needs', async () => {
    gdacsSays([kalmaegi, farStorm]);
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));
    gdacs.set(geomUrl(1001301), geometry(140.0, 15.0));
    const s = await storms.getStormSnapshot();
    expect(s.storm.name).toBe('KALMAEGI');
    expect(s.others).toHaveLength(1);
    expect(s.others[0]).toMatchObject({ eventid: 1001301, name: 'FUNG-WONG', windKmh: 150, level: expect.any(String) });
    expect(s.others[0].currentDistanceKm).toBeGreaterThan(3000);
  });

  it('serves the cached snapshot until its time is up', async () => {
    gdacsSays([quake]);
    await storms.getStormSnapshot();
    later(10 * MIN);
    await storms.getStormSnapshot();
    expect(calls).toHaveLength(2);               // the two lists, once
    later(11 * MIN);                             // past the 20-minute calm TTL
    await storms.getStormSnapshot();
    expect(calls).toHaveLength(4);
  });
});

describe('storm snapshot: a failed fetch must never read as "no storms"', () => {
  it('gives no answer at all when the storm track cannot be loaded and there is no earlier reading', async () => {
    gdacsSays([quake, kalmaegi]);
    gdacs.set(geomUrl(1001300), new Error('fetch failed'));
    const s = await storms.getStormSnapshot();
    expect(s).toBeNull();                        // /api/storms answers 503 "unavailable"
    expect(storms.peekStormSnapshot()).toBeNull();
  });

  it('keeps the last good reading, with its old time, when a later refresh fails', async () => {
    gdacsSays([quake, kalmaegi]);
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));
    const good = await storms.getStormSnapshot();

    later(9 * MIN);                              // past the 8-minute TTL of an active storm
    gdacs.set(geomUrl(1001300), 502);
    const stale = await storms.getStormSnapshot();
    expect(stale.active).toBe(true);
    expect(stale.storm.name).toBe('KALMAEGI');
    expect(stale.threat).toEqual(good.threat);
    expect(stale.updatedAt).toBe(good.updatedAt);            // not re-stamped as fresh
    expect(stale.refreshFailedAt).toBe(new Date(T0 + 9 * MIN).toISOString());
    expect(storms.peekStormSnapshot()).toEqual(stale);
  });

  it('does not turn a tracked storm into all clear when every track fetch fails', async () => {
    gdacsSays([kalmaegi, farStorm]);
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));
    gdacs.set(geomUrl(1001301), geometry(140.0, 15.0));
    await storms.getStormSnapshot();
    later(9 * MIN);
    gdacs.set(geomUrl(1001300), new Error('timeout'));
    gdacs.set(geomUrl(1001301), new Error('timeout'));
    const s = await storms.getStormSnapshot();
    expect(s.active).toBe(true);
    expect(s.threat.level).toBe('warning');
  });

  it('does not drop the one storm whose track failed and report on the others', async () => {
    // Before the fix the nearer storm vanished and the far one became "the" storm.
    gdacsSays([kalmaegi, farStorm]);
    gdacs.set(geomUrl(1001300), new Error('fetch failed'));
    gdacs.set(geomUrl(1001301), geometry(140.0, 15.0));
    expect(await storms.getStormSnapshot()).toBeNull();
  });

  it('treats an empty or malformed event list as a failure, not a calm ocean', async () => {
    for (const body of [list(), {}, { features: null }, { error: 'Service unavailable' }, 204]) {
      await freshModule();
      gdacs.set(LIST_URL, body);
      gdacs.set(TC_URL, list());
      expect(await storms.getStormSnapshot()).toBeNull();
    }
  });

  it('keeps the last good reading when the event list itself cannot be fetched', async () => {
    gdacsSays([quake]);
    const good = await storms.getStormSnapshot();
    later(21 * MIN);
    gdacs.set(LIST_URL, 503);
    const s = await storms.getStormSnapshot();
    expect(s).toMatchObject({ active: false, updatedAt: good.updatedAt });
    expect(s.refreshFailedAt).toBeDefined();
  });

  it('goes back to a normal fresh reading once GDACS answers again', async () => {
    gdacsSays([quake, kalmaegi]);
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));
    await storms.getStormSnapshot();
    later(9 * MIN);
    gdacs.set(geomUrl(1001300), 502);
    await storms.getStormSnapshot();
    later(3 * MIN);
    gdacs.set(geomUrl(1001300), geometry(111.0, 13.6));
    const s = await storms.getStormSnapshot();
    expect(s.refreshFailedAt).toBeUndefined();
    expect(s.updatedAt).toBe(new Date(T0 + 12 * MIN).toISOString());
    expect(s.storm.current.lng).toBe(111.0);
  });
});

describe('storm snapshot: the 100-event cap on the main list', () => {
  // EVENTS4APP returns only the 100 most recently updated events of every
  // hazard type. On a busy wildfire day a cyclone can fall off it. The
  // cyclone-only list is read as well.
  it('finds a storm that is missing from the capped list but in the cyclone list', async () => {
    gdacsSays([quake, atlantic], cyclones(atlantic, kalmaegi));
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));
    const s = await storms.getStormSnapshot();
    expect(s.active).toBe(true);
    expect(s.storm.name).toBe('KALMAEGI');
    expect(s.threat.level).toBe('warning');
  });

  it('loads a storm once when both lists have it', async () => {
    gdacsSays([quake, kalmaegi]);
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));
    const s = await storms.getStormSnapshot();
    expect(s.storm.name).toBe('KALMAEGI');
    expect(s.others).toEqual([]);
    expect(calls.filter((u) => u === geomUrl(1001300))).toHaveLength(1);
  });

  it('does not call it all clear when the cyclone list cannot be read', async () => {
    for (const broken of [503, new Error('timeout'), {}, { features: 'nope' }, undefined]) {
      await freshModule();
      gdacs.set(LIST_URL, list(quake));
      if (broken === undefined) gdacs.delete(TC_URL); else gdacs.set(TC_URL, broken);
      expect(await storms.getStormSnapshot()).toBeNull();
    }
  });

  it('does not call it all clear when only the cyclone list answers', async () => {
    gdacs.set(LIST_URL, 503);
    gdacs.set(TC_URL, cyclones(atlantic));
    expect(await storms.getStormSnapshot()).toBeNull();
  });

  it('accepts an empty cyclone list as a quiet season when the capped list has no cyclone either', async () => {
    for (const empty of [list(), 204]) {
      await freshModule();
      gdacs.set(LIST_URL, list(quake));
      gdacs.set(TC_URL, empty);
      expect(await storms.getStormSnapshot()).toMatchObject({ active: false, threat: { level: 'none' } });
    }
  });

  it('does not trust a cyclone list that lacks a storm the capped list has', async () => {
    // An empty or cut-short cyclone list while a cyclone is plainly active
    // somewhere proves nothing about our basin.
    gdacsSays([quake, atlantic], list());
    expect(await storms.getStormSnapshot()).toBeNull();
    expect(console.error.mock.calls.flat().join(' ')).toMatch(/incomplete, it lacks MELISSA-26/);
  });

  it('still reports a storm found in one list while the other list is down or incomplete', async () => {
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));

    gdacs.set(LIST_URL, 503);
    gdacs.set(TC_URL, cyclones(kalmaegi));
    expect((await storms.getStormSnapshot()).storm.name).toBe('KALMAEGI');

    await freshModule();
    gdacs.set(LIST_URL, list(quake, kalmaegi));
    gdacs.set(TC_URL, 503);
    expect((await storms.getStormSnapshot()).storm.name).toBe('KALMAEGI');

    await freshModule();
    gdacsSays([quake, kalmaegi], list());
    expect((await storms.getStormSnapshot()).storm.name).toBe('KALMAEGI');
  });

  it('places a storm from its track when the cyclone list sends no point for it', async () => {
    gdacs.set(LIST_URL, list(quake));
    gdacs.set(TC_URL, list(...asCycloneList(kalmaegi, { point: false })));
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));
    const s = await storms.getStormSnapshot();
    expect(s.active).toBe(true);
    expect(s.storm.name).toBe('KALMAEGI');
  });

  it('tracks a storm with no point whose track starts outside the basin but which is now inside it', async () => {
    // A track starts where the storm formed. This one formed east of the
    // basin (175 E) and has since moved to 350 km off Quy Nhon. Judging it by
    // the first vertex of its track would have dropped it before its
    // position was ever read.
    const props = kalmaegi.properties;
    gdacs.set(LIST_URL, list(quake));
    gdacs.set(TC_URL, list(
      { type: 'Feature', geometry: { type: 'LineString', coordinates: [[175.0, 12.0], [160.0, 12.5], [112.5, 13.5]] }, properties: props },
      { type: 'Feature', geometry: { type: 'Polygon', coordinates: [[[176, 11], [177, 11], [176, 12], [176, 11]]] }, properties: props },
    ));
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));
    const s = await storms.getStormSnapshot();
    expect(s.active).toBe(true);
    expect(s.storm.name).toBe('KALMAEGI');
    expect(s.storm.current).toEqual({ lat: 13.5, lng: 112.5 });
    expect(s.threat.level).toBe('warning');
  });

  it('reads the track of a storm with no point and leaves it out when that puts it in another ocean', async () => {
    gdacs.set(LIST_URL, list(quake));
    gdacs.set(TC_URL, list(...asCycloneList(atlantic, { point: false })));
    gdacs.set(geomUrl(1001302), geometry(-60.0, 20.0));
    const s = await storms.getStormSnapshot();
    expect(s).toMatchObject({ active: false, threat: { level: 'none' } });
    expect(calls).toContain(geomUrl(1001302));     // it had to be read to be placed
  });

  it('does not call it all clear when a storm with no point cannot be read', async () => {
    gdacs.set(LIST_URL, list(quake));
    gdacs.set(TC_URL, list(...asCycloneList(atlantic, { point: false })));
    gdacs.set(geomUrl(1001302), new Error('timeout'));
    expect(await storms.getStormSnapshot()).toBeNull();
  });

});

describe('storm snapshot: a storm GDACS has gone quiet on', () => {
  // GDACS keeps a storm listed as current for days after its last advisory,
  // and a real storm near Vietnam gets one every 6 hours. After 48 hours of
  // silence the storm has dissipated or GDACS has stopped updating it, and the
  // data cannot tell which.
  const QUIET = gdacsTime(T0 - 49 * HOUR);
  const quietSince = new Date(T0 - 49 * HOUR).toISOString();
  const quietThreat = event('TC', 1001300, 'KALMAEGI-26', 112.5, 13.5, { alertlevel: 'Red', todate: QUIET, affectedcountries: [{ iso2: 'VN' }] });
  const quietNoThreat = event('TC', 1001301, 'FUNG-WONG-26', 140.0, 15.0, { todate: QUIET });

  it('treats it as over when it was no threat to Quy Nhon', async () => {
    gdacsSays([quake], cyclones(quietNoThreat));
    gdacs.set(geomUrl(1001301), geometry(140.0, 15.0));
    const s = await storms.getStormSnapshot();
    expect(s).toMatchObject({ active: false, threat: { level: 'none' } });
    expect(s.quietSince).toBeUndefined();
    expect(calls).toContain(geomUrl(1001301));     // its track is read to know what it was
  });

  it('keeps it when it was a watch or a warning and still approaching, dated from its last advisory', async () => {
    gdacsSays([quake], cyclones(quietThreat));
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));    // 350 km out, forecast to pass close
    const s = await storms.getStormSnapshot();
    expect(s.active).toBe(true);
    expect(s.storm.name).toBe('KALMAEGI');
    expect(s.threat.level).toBe('warning');
    expect(s.threat.approaching).toBe(true);
    expect(s.storm).toMatchObject({ quiet: true, lastUpdateAt: quietSince });
    expect(s.quietSince).toBe(quietSince);
    expect(s.updatedAt).toBe(new Date(T0).toISOString()); // fetched just now, and that is not what the page dates it by

    // What a visitor sees: not an all clear, not a live warning, but an old
    // reading the page cannot vouch for, with the storm named.
    const en = (k) => translate('en', k);
    expect(stormFreshness(s, T0).state).toBe('stale');
    const view = stormStatusView(s, { t: en, now: T0, fmtClock: () => '13:00', fmtWhen: () => 'Nov 20, 12:00' });
    expect(view.cls).toBe('unknown');
    expect(view.title).toBe('Can\'t check for storms right now');
    expect(view.desc).toContain('has not refreshed since Nov 20, 12:00 (2 days ago)');
    expect(view.desc).toContain('The last reading then: Warning: KALMAEGI approaching.');
    expect(view.showMeta).toBe(false);
  });

  it('keeps it through later refreshes, for as long as GDACS lists it and says nothing new', async () => {
    gdacsSays([quake], cyclones(quietThreat));
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));
    await storms.getStormSnapshot();
    later(5 * 24 * HOUR);
    const s = await storms.getStormSnapshot();
    expect(s.active).toBe(true);
    expect(s.quietSince).toBe(quietSince);
  });

  it('treats it as over when it had already passed, even though its track grades as a warning', async () => {
    // Without this, every storm that passes nearby would leave the page
    // saying it cannot check for as long as GDACS keeps the storm listed.
    gdacsSays([quake], cyclones(quietThreat));
    gdacs.set(geomUrl(1001300), passedGeometry());
    const s = await storms.getStormSnapshot();
    expect(s).toMatchObject({ active: false, storm: null, threat: { level: 'none' } });
    expect(s.quietSince).toBeUndefined();
  });

  it('does not use that rule on a storm GDACS is still updating', async () => {
    // Same track, but the last advisory is 2 hours old: it is shown as it is.
    const live = event('TC', 1001300, 'KALMAEGI-26', 108.0, 14.5, { alertlevel: 'Red', affectedcountries: [{ iso2: 'VN' }] });
    gdacsSays([quake, live]);
    gdacs.set(geomUrl(1001300), passedGeometry());
    const s = await storms.getStormSnapshot();
    expect(s.active).toBe(true);
    expect(s.threat).toMatchObject({ level: 'warning', approaching: false });
    expect(s.quietSince).toBeUndefined();
  });

  it('does not call it all clear after dropping a passed storm if a list had a problem', async () => {
    gdacs.set(LIST_URL, 503);
    gdacs.set(TC_URL, cyclones(quietThreat));
    gdacs.set(geomUrl(1001300), passedGeometry());
    expect(await storms.getStormSnapshot()).toBeNull();
  });

  it('lets it go when GDACS marks it not current, drops it from both lists, or grades it lower in a new advisory', async () => {
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));

    const notCurrent = event('TC', 1001300, 'KALMAEGI-26', 112.5, 13.5, { alertlevel: 'Red', todate: QUIET, iscurrent: 'false' });
    gdacsSays([quake], cyclones(notCurrent));
    expect(await storms.getStormSnapshot()).toMatchObject({ active: false });

    await freshModule();
    gdacsSays([quake], list());
    expect(await storms.getStormSnapshot()).toMatchObject({ active: false });

    // A new advisory: the storm is far out to sea again and no longer a threat.
    await freshModule();
    const fresh = event('TC', 1001300, 'KALMAEGI-26', 140.0, 15.0, { todate: gdacsTime(T0 - 2 * HOUR) });
    gdacsSays([quake, fresh]);
    gdacs.set(geomUrl(1001300), geometry(140.0, 15.0));
    const s = await storms.getStormSnapshot();
    expect(s).toMatchObject({ active: true, threat: { level: 'monitor' } });
    expect(s.quietSince).toBeUndefined();
    expect(s.storm.quiet).toBeUndefined();
  });

  it('does not call it all clear after dropping a quiet storm if a list had a problem', async () => {
    gdacs.set(LIST_URL, 503);
    gdacs.set(TC_URL, cyclones(quietNoThreat));
    gdacs.set(geomUrl(1001301), geometry(140.0, 15.0));
    expect(await storms.getStormSnapshot()).toBeNull();
  });

  it('does not treat a storm as quiet when it was updated within two days or its update time is unknown', async () => {
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));
    for (const todate of [gdacsTime(T0 - 47 * HOUR), null, 'not a date']) {
      await freshModule();
      gdacsSays([quake], cyclones(event('TC', 1001300, 'KALMAEGI-26', 112.5, 13.5, { todate })));
      const s = await storms.getStormSnapshot();
      expect(s.active).toBe(true);
      expect(s.quietSince).toBeUndefined();
    }
  });
});

describe('storm snapshot: staying light on GDACS', () => {
  it('waits two minutes after a failed refresh before asking again', async () => {
    gdacs.set(LIST_URL, 503);
    gdacs.set(TC_URL, list());
    await storms.getStormSnapshot();
    await storms.getStormSnapshot();
    later(1 * MIN);
    await storms.getStormSnapshot();
    expect(calls).toHaveLength(2);               // one attempt: the two lists
    later(1.5 * MIN);
    await storms.getStormSnapshot();
    expect(calls).toHaveLength(4);
  });

  it('shares one refresh between callers that ask at the same moment', async () => {
    gdacsSays([quake, kalmaegi]);
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));
    const [a, b, c] = await Promise.all([storms.getStormSnapshot(), storms.getStormSnapshot(), storms.getStormSnapshot()]);
    expect(calls).toHaveLength(3);               // two lists, one track
    expect(a).toEqual(b);
    expect(b).toEqual(c);
  });

  it('puts a time limit on every request to GDACS: 45 seconds for a list, 20 for a storm track', async () => {
    // The lists were timing out at 20 s in production for hours at a time.
    const limits = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => { limits.push(ms); return realTimeout(ms); });
    try {
      gdacsSays([quake, kalmaegi]);
      gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));
      await storms.getStormSnapshot();
    } finally {
      spy.mockRestore();
    }
    expect(fetch.mock.calls).toHaveLength(3);
    for (const call of fetch.mock.calls) expect(call[1].signal).toBeInstanceOf(AbortSignal);
    // One limit is made per request, in the order the requests go out.
    const byUrl = Object.fromEntries(fetch.mock.calls.map((call, i) => [call[0], limits[i]]));
    expect(byUrl).toEqual({ [LIST_URL]: 45000, [TC_URL]: 45000, [geomUrl(1001300)]: 20000 });
  });

  it('never starts a second refresh while a slow one is still waiting on GDACS', async () => {
    // Both lists hang. Time passes well beyond every retry and cache limit.
    const release = [];
    fetch.mockImplementation((url) => new Promise((resolve) => {
      calls.push(url);
      release.push(() => resolve({ ok: true, status: 200, json: async () => (url === LIST_URL ? list(quake) : list()) }));
    }));
    const first = storms.getStormSnapshot();
    later(10 * MIN);
    const second = storms.getStormSnapshot();
    later(3 * HOUR);
    const third = storms.getStormSnapshot();
    await Promise.resolve();
    expect(calls).toHaveLength(2);               // still only the two lists of the one refresh
    release.forEach((go) => go());
    const [a, b, c] = await Promise.all([first, second, third]);
    expect(a).toMatchObject({ active: false });
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    expect(calls).toHaveLength(2);
  });
});

describe('what /api/storms answers: at once, from the cached snapshot', () => {
  // Makes every GDACS request hang until released.
  function hangGdacs() {
    const release = [];
    fetch.mockImplementation((url) => new Promise((resolve) => {
      calls.push(url);
      release.push(() => resolve({ ok: true, status: 200, json: async () => gdacs.get(url) }));
    }));
    return () => release.splice(0).forEach((go) => go());
  }
  // Lets a finished refresh settle.
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

  it('returns the cached snapshot immediately when it has expired, while the refresh behind it hangs', async () => {
    gdacsSays([quake]);
    const first = await storms.getStormSnapshot();
    later(21 * MIN);                              // past the 20-minute TTL
    gdacsSays([quake, kalmaegi]);                 // GDACS now has a storm, but is not answering
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));
    const release = hangGdacs();

    const answer = storms.stormSnapshotNow();     // not a promise: there is nothing to wait for
    expect(answer).toEqual(first);                // the old reading, with its old time
    expect(answer.updatedAt).toBe(new Date(T0).toISOString());
    expect(answer.refreshFailedAt).toBeUndefined();
    expect(calls).toHaveLength(4);                // the first two lists, and the two of the refresh it started

    // More requests while it hangs get the same answer and start nothing.
    later(10 * MIN);
    expect(storms.stormSnapshotNow()).toEqual(first);
    expect(storms.stormSnapshotNow()).toEqual(first);
    expect(calls).toHaveLength(4);

    // Once GDACS answers, the next request has the new reading.
    release();
    await settle();
    release();                                    // the storm's track
    await settle();
    expect(storms.stormSnapshotNow()).toMatchObject({ active: true, storm: { name: 'KALMAEGI' } });
  });

  it('answers with nothing on a cold start instead of waiting, and has the reading for the next request', async () => {
    gdacsSays([quake]);
    const release = hangGdacs();
    expect(storms.stormSnapshotNow()).toBeNull(); // the route turns this into a 503
    expect(calls).toHaveLength(2);                // but the first refresh is under way
    expect(storms.stormSnapshotNow()).toBeNull();
    expect(calls).toHaveLength(2);
    release();
    await settle();
    expect(storms.stormSnapshotNow()).toMatchObject({ active: false, threat: { level: 'none' } });
  });

  it('serves a fresh snapshot without asking GDACS at all', async () => {
    gdacsSays([quake]);
    const first = await storms.getStormSnapshot();
    later(5 * MIN);
    expect(storms.stormSnapshotNow()).toEqual(first);
    expect(calls).toHaveLength(2);
  });

  it('carries the old time and refreshFailedAt when the refresh behind it has failed', async () => {
    gdacsSays([quake]);
    const first = await storms.getStormSnapshot();
    later(21 * MIN);
    gdacs.set(LIST_URL, 503);
    expect(storms.stormSnapshotNow()).toEqual(first);   // answered before the failure is known
    await settle();
    const after = storms.stormSnapshotNow();
    expect(after).toMatchObject({ active: false, updatedAt: first.updatedAt, refreshFailedAt: new Date(T0 + 21 * MIN).toISOString() });
    expect(calls).toHaveLength(4);
    later(1 * MIN);
    storms.stormSnapshotNow();
    expect(calls).toHaveLength(4);                // no new attempt within 2 minutes of a failure
    later(2 * MIN);
    storms.stormSnapshotNow();
    expect(calls).toHaveLength(6);
    await settle();                               // let that last attempt finish before the test ends
  });

  it('never throws or rejects, even when GDACS fails outright', async () => {
    gdacs.set(LIST_URL, new Error('socket hang up'));
    gdacs.set(TC_URL, new Error('socket hang up'));
    expect(() => storms.stormSnapshotNow()).not.toThrow();
    await settle();
    expect(storms.stormSnapshotNow()).toBeNull();
  });
});

describe('the scheduled storm check', () => {
  it('waits for a slow refresh to finish before scheduling the next one', async () => {
    vi.useRealTimers();
    vi.useFakeTimers();                          // timers too this time, not only the clock
    vi.setSystemTime(T0);
    const quietLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await freshModule();
      const release = [];
      let hang = true;
      fetch.mockImplementation((url) => {
        calls.push(url);
        const answer = { ok: true, status: 200, json: async () => (url === LIST_URL ? list(quake) : list()) };
        return hang ? new Promise((resolve) => { release.push(() => resolve(answer)); }) : Promise.resolve(answer);
      });

      storms.startStormMonitor();
      await vi.advanceTimersByTimeAsync(15 * 1000);            // first run, shortly after boot
      expect(calls).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(2 * HOUR);             // GDACS hangs for two hours
      expect(calls).toHaveLength(2);                           // no second refresh piled on top
      expect(vi.getTimerCount()).toBe(0);                      // and no next run is even scheduled yet

      hang = false;
      release.forEach((go) => go());
      await vi.advanceTimersByTimeAsync(0);                    // the slow refresh finishes
      expect(storms.peekStormSnapshot()).toMatchObject({ active: false });
      expect(vi.getTimerCount()).toBe(1);                      // exactly one next run, scheduled now
      await vi.advanceTimersByTimeAsync(29 * MIN);
      expect(calls).toHaveLength(2);                           // the calm interval is counted from when it finished
      await vi.advanceTimersByTimeAsync(2 * MIN);
      expect(calls).toHaveLength(4);
    } finally {
      quietLog.mockRestore();
    }
  });
});

describe('stillApproaching', () => {
  const line = (coords, forecast) => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: { forecast } });
  const point = (coords) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: coords }, properties: {} });

  it('is true when the forecast track comes nearer than the storm has been', () => {
    expect(storms.stillApproaching(geometry(112.5, 13.5))).toBe(true);
    // No travelled track yet, only a forecast: a storm that has just formed.
    expect(storms.stillApproaching({ features: [line([[120, 13], [110, 13.7]], true)] })).toBe(true);
  });

  it('is false when the storm has passed its nearest point and is moving away', () => {
    expect(storms.stillApproaching(passedGeometry())).toBe(false);
    // The forecast starts exactly where the travelled track ends: equal
    // distances must not count as approaching.
    expect(storms.stillApproaching({ features: [
      point([111.0, 13.77]), line([[115.0, 13.77], [111.0, 13.77]], false), line([[111.0, 13.77], [111.0, 20.0]], true),
    ] })).toBe(false);
  });

  it('is false with no forecast at all, and with nothing to go on', () => {
    expect(storms.stillApproaching({ features: [point([112.5, 13.5]), line([[115, 13], [112.5, 13.5]], false)] })).toBe(false);
    expect(storms.stillApproaching({ features: [] })).toBe(false);
    expect(storms.stillApproaching(null)).toBe(false);
  });

  it('reads the forecast flag GDACS sends as text too, and ignores wind polygons', () => {
    expect(storms.stillApproaching({ features: [
      point([112.5, 13.5]), line([[112.5, 13.5], [109.5, 13.7]], 'true'),
      { type: 'Feature', geometry: { type: 'Polygon', coordinates: [[[109, 13], [110, 13], [110, 14], [109, 13]]] }, properties: {} },
    ] })).toBe(true);
    expect(storms.stillApproaching({ features: [
      point([112.5, 13.5]),
      { type: 'Feature', geometry: { type: 'Polygon', coordinates: [[[109, 13], [110, 13], [110, 14], [109, 13]]] }, properties: { forecast: true } },
    ] })).toBe(false);
  });
});

describe('demo snapshots', () => {
  it('never enter the cache', async () => {
    expect(storms.buildDemoSnapshot('warning')).toMatchObject({ active: true, demo: true });
    expect(storms.peekStormSnapshot()).toBeNull();
  });
});
