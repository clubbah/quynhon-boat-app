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

  it('keeps it when it was a watch or a warning, dated from its last advisory', async () => {
    gdacsSays([quake], cyclones(quietThreat));
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));
    const s = await storms.getStormSnapshot();
    expect(s.active).toBe(true);
    expect(s.storm.name).toBe('KALMAEGI');
    expect(s.threat.level).toBe('warning');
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

  it('puts a time limit on every request to GDACS', async () => {
    gdacsSays([quake]);
    await storms.getStormSnapshot();
    expect(fetch.mock.calls).toHaveLength(2);
    for (const call of fetch.mock.calls) expect(call[1].signal).toBeInstanceOf(AbortSignal);
  });
});

describe('demo snapshots', () => {
  it('never enter the cache', async () => {
    expect(storms.buildDemoSnapshot('warning')).toMatchObject({ active: true, demo: true });
    expect(storms.peekStormSnapshot()).toBeNull();
  });
});
