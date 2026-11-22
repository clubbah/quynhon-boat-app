import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// The storm monitor keeps its cache in module state, so every test loads a
// fresh copy and talks to a fake GDACS.
const LIST_URL = 'https://www.gdacs.org/gdacsapi/api/events/geteventlist/EVENTS4APP';
// The second list (events of the last 2 days inside our basin). Its URL carries
// the basin polygon, so the fake matches it by path.
const AREA_URL = 'AREA';
const isArea = (url) => String(url).includes('/geteventlist/eventsbyarea?geometryArea=POLYGON') && String(url).endsWith('&days=2');
const geomUrl = (id) => `https://www.gdacs.org/gdacsapi/api/polygons/getgeometry?eventtype=TC&eventid=${id}&episodeid=5`;

const T0 = Date.parse('2026-11-22T06:00:00Z');
const MIN = 60 * 1000;

// Shaped like the real EVENTS4APP response (checked 2026-11-22): one Point
// feature per event, every hazard type in one list.
const event = (type, id, name, lng, lat, extra = {}) => ({
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [lng, lat] },
  properties: {
    eventtype: type, eventid: id, episodeid: 5, eventname: name, alertlevel: 'Green', iscurrent: 'true',
    url: { geometry: type === 'TC' ? geomUrl(id) : `https://www.gdacs.org/other/${id}` },
    affectedcountries: [], ...extra,
  },
});
const quake = event('EQ', 1500001, '', 142.1, 38.2);
const kalmaegi = event('TC', 1001300, 'KALMAEGI-26', 112.5, 13.5, { alertlevel: 'Red', affectedcountries: [{ iso2: 'VN', iso3: 'VNM' }] });
const farStorm = event('TC', 1001301, 'FUNG-WONG-26', 140.0, 15.0);
const atlantic = event('TC', 1001302, 'MELISSA-26', -60.0, 20.0);
const list = (...features) => ({ type: 'FeatureCollection', features });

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

let gdacs;      // url -> body, or an Error to throw, or a number for an HTTP status
let calls;
let storms;
let quietLogs;

function fakeFetch(url) {
  if (isArea(url)) url = AREA_URL;
  calls.push(url);
  const hit = gdacs.get(url);
  if (hit instanceof Error) return Promise.reject(hit);
  if (hit === 204) return Promise.resolve({ ok: true, status: 204, json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } });
  if (typeof hit === 'number') return Promise.resolve({ ok: false, status: hit, json: async () => ({}) });
  if (hit === undefined) return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
  return Promise.resolve({ ok: true, status: 200, json: async () => hit });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  gdacs = new Map([[AREA_URL, list(quake)]]);   // the area list answers, with no cyclone in it
  calls = [];
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  quietLogs = [vi.spyOn(console, 'error').mockImplementation(() => {}), vi.spyOn(console, 'warn').mockImplementation(() => {})];
  vi.resetModules();
  storms = await import('../server/storm-monitor.js');
});

afterEach(() => {
  quietLogs.forEach((s) => s.mockRestore());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const later = (ms) => vi.setSystemTime(Date.now() + ms);

describe('storm snapshot: normal readings', () => {
  it('reports all clear when GDACS lists no tropical cyclone in the basin', async () => {
    gdacs.set(LIST_URL, list(quake, atlantic));
    const s = await storms.getStormSnapshot();
    expect(s).toMatchObject({ active: false, storm: null, threat: { level: 'none' } });
    expect(s.updatedAt).toBe(new Date(T0).toISOString());
    expect(s.refreshFailedAt).toBeUndefined();
    expect(calls.sort()).toEqual([AREA_URL, LIST_URL]); // both lists, and no track for a storm in another ocean
  });

  it('reports a storm in the basin with its threat to Quy Nhon', async () => {
    gdacs.set(LIST_URL, list(quake, kalmaegi));
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));
    const s = await storms.getStormSnapshot();
    expect(s.active).toBe(true);
    expect(s.storm.name).toBe('KALMAEGI');
    expect(s.threat.level).toBe('warning');
    expect(s.storm.windKmh).toBe(150);
    expect(storms.peekStormSnapshot()).toEqual(s);
  });

  it('serves the cached snapshot until its time is up', async () => {
    gdacs.set(LIST_URL, list(quake));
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
    gdacs.set(LIST_URL, list(quake, kalmaegi));
    gdacs.set(geomUrl(1001300), new Error('fetch failed'));
    const s = await storms.getStormSnapshot();
    expect(s).toBeNull();                        // /api/storms answers 503 "unavailable"
    expect(storms.peekStormSnapshot()).toBeNull();
  });

  it('keeps the last good reading, with its old time, when a later refresh fails', async () => {
    gdacs.set(LIST_URL, list(quake, kalmaegi));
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
    gdacs.set(LIST_URL, list(kalmaegi, farStorm));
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
    gdacs.set(LIST_URL, list(kalmaegi, farStorm));
    gdacs.set(geomUrl(1001300), new Error('fetch failed'));
    gdacs.set(geomUrl(1001301), geometry(140.0, 15.0));
    expect(await storms.getStormSnapshot()).toBeNull();
  });

  it('treats an empty or malformed event list as a failure, not a calm ocean', async () => {
    for (const body of [list(), {}, { features: null }, { error: 'Service unavailable' }]) {
      vi.resetModules();
      storms = await import('../server/storm-monitor.js');
      gdacs.set(LIST_URL, body);
      expect(await storms.getStormSnapshot()).toBeNull();
    }
  });

  it('keeps the last good reading when the event list itself cannot be fetched', async () => {
    gdacs.set(LIST_URL, list(quake));
    const good = await storms.getStormSnapshot();
    later(21 * MIN);
    gdacs.set(LIST_URL, 503);
    const s = await storms.getStormSnapshot();
    expect(s).toMatchObject({ active: false, updatedAt: good.updatedAt });
    expect(s.refreshFailedAt).toBeDefined();
  });

  it('goes back to a normal fresh reading once GDACS answers again', async () => {
    gdacs.set(LIST_URL, list(quake, kalmaegi));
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
  // hazard type. On a busy wildfire day a cyclone can fall off it.
  it('finds a storm that is missing from the capped list but in the by-area list', async () => {
    gdacs.set(LIST_URL, list(quake, atlantic));
    gdacs.set(AREA_URL, list(quake, kalmaegi));
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));
    const s = await storms.getStormSnapshot();
    expect(s.active).toBe(true);
    expect(s.storm.name).toBe('KALMAEGI');
    expect(s.threat.level).toBe('warning');
  });

  it('loads a storm once when both lists have it', async () => {
    gdacs.set(LIST_URL, list(quake, kalmaegi));
    gdacs.set(AREA_URL, list(kalmaegi));
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));
    const s = await storms.getStormSnapshot();
    expect(s.storm.name).toBe('KALMAEGI');
    expect(s.others).toEqual([]);
    expect(calls.filter((u) => u === geomUrl(1001300))).toHaveLength(1);
  });

  it('does not call it all clear when the by-area list cannot be read', async () => {
    for (const broken of [503, new Error('timeout'), {}, { features: 'nope' }]) {
      vi.resetModules();
      storms = await import('../server/storm-monitor.js');
      gdacs.set(LIST_URL, list(quake));
      gdacs.set(AREA_URL, broken);
      expect(await storms.getStormSnapshot()).toBeNull();
    }
  });

  it('does not call it all clear when only the by-area list answers', async () => {
    gdacs.set(LIST_URL, 503);
    gdacs.set(AREA_URL, list(quake));
    expect(await storms.getStormSnapshot()).toBeNull();
  });

  it('still reports a storm found in one list while the other list is down', async () => {
    gdacs.set(LIST_URL, 503);
    gdacs.set(AREA_URL, list(kalmaegi));
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));
    expect((await storms.getStormSnapshot()).storm.name).toBe('KALMAEGI');

    vi.resetModules();
    storms = await import('../server/storm-monitor.js');
    gdacs.set(LIST_URL, list(quake, kalmaegi));
    gdacs.set(AREA_URL, 503);
    expect((await storms.getStormSnapshot()).storm.name).toBe('KALMAEGI');
  });

  it('accepts an empty by-area list, which GDACS sends as 204 with no body', async () => {
    gdacs.set(LIST_URL, list(quake));
    for (const empty of [204, list()]) {
      vi.resetModules();
      storms = await import('../server/storm-monitor.js');
      gdacs.set(AREA_URL, empty);
      expect(await storms.getStormSnapshot()).toMatchObject({ active: false, threat: { level: 'none' } });
    }
  });

  it('asks for our basin and the last 2 days', async () => {
    gdacs.set(LIST_URL, list(quake));
    await storms.getStormSnapshot();
    const url = fetch.mock.calls.map((c) => c[0]).find((u) => u.includes('eventsbyarea'));
    expect(decodeURIComponent(url)).toBe('https://www.gdacs.org/gdacsapi/api/events/geteventlist/eventsbyarea'
      + '?geometryArea=POLYGON((99 -5,170 -5,170 45,99 45,99 -5))&days=2');
  });
});

describe('storm snapshot: staying light on GDACS', () => {
  it('waits two minutes after a failed refresh before asking again', async () => {
    gdacs.set(LIST_URL, 503);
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
    gdacs.set(LIST_URL, list(quake, kalmaegi));
    gdacs.set(geomUrl(1001300), geometry(112.5, 13.5));
    const [a, b, c] = await Promise.all([storms.getStormSnapshot(), storms.getStormSnapshot(), storms.getStormSnapshot()]);
    expect(calls).toHaveLength(3);               // two lists, one track
    expect(a).toEqual(b);
    expect(b).toEqual(c);
  });

  it('puts a time limit on every request to GDACS', async () => {
    gdacs.set(LIST_URL, list(quake));
    await storms.getStormSnapshot();
    expect(fetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });
});

describe('demo snapshots', () => {
  it('never enter the cache', async () => {
    expect(storms.buildDemoSnapshot('warning')).toMatchObject({ active: true, demo: true });
    expect(storms.peekStormSnapshot()).toBeNull();
  });
});
