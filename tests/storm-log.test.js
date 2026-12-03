import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createDb } from '../server/db.js';
import { createDailyLog } from '../server/daily-log.js';
import {
  recordStorms, trackNearestKm, archiveStormRow, storeArchiveStorm, getStormLog, archiveListUrl, mightComeNear,
} from '../server/storm-log.js';

const at = (iso) => Date.parse(iso);
const T0 = at('2026-11-22T06:00:00Z');
const MIN = 60 * 1000;

let db;
beforeEach(() => { db = createDb(':memory:'); });
afterEach(() => db.close());
const row = (id) => db.prepare('SELECT * FROM storm_log WHERE eventid = ?').get(id);

const snapshot = ({ km = 420, wind = 120, level = 'watch', alert = 'Orange', others = [] } = {}) => ({
  active: true,
  updatedAt: new Date(T0).toISOString(),
  threat: { level, currentDistanceKm: km, distanceKm: 300 },
  storm: { eventid: 1001300, name: 'KALMAEGI', alertlevel: alert, windKmh: wind },
  others,
});

describe('recordStorms (live tracker)', () => {
  it('starts a row the first time a storm is seen', () => {
    expect(recordStorms(db, snapshot(), T0)).toBe(1);
    expect(row(1001300)).toMatchObject({
      name: 'KALMAEGI', first_at: new Date(T0).toISOString(), last_at: new Date(T0).toISOString(),
      nearest_km: 420, nearest_at: new Date(T0).toISOString(), peak_wind_kmh: 120,
      alertlevel: 'Orange', max_level: 'watch', readings: 1, source: 'live',
    });
  });

  it('keeps the nearest distance, the peak wind and the highest levels over the storm\'s life', () => {
    recordStorms(db, snapshot({ km: 420, wind: 120, level: 'watch', alert: 'Orange' }), T0);
    recordStorms(db, snapshot({ km: 90, wind: 165, level: 'warning', alert: 'Red' }), T0 + 600 * MIN);
    recordStorms(db, snapshot({ km: 250, wind: 70, level: 'monitor', alert: 'Green' }), T0 + 900 * MIN); // moving away, weakening
    expect(row(1001300)).toMatchObject({
      first_at: new Date(T0).toISOString(),
      last_at: new Date(T0 + 900 * MIN).toISOString(),
      nearest_km: 90, nearest_at: new Date(T0 + 600 * MIN).toISOString(),
      peak_wind_kmh: 165, alertlevel: 'Red', max_level: 'warning', readings: 3,
    });
  });

  it('records the other storms in the basin too', () => {
    const others = [{ eventid: 1001301, name: 'FUNG-WONG', alertlevel: 'Green', windKmh: 75, distanceKm: 700, currentDistanceKm: 1150, level: 'monitor' }];
    expect(recordStorms(db, snapshot({ others }), T0)).toBe(2);
    expect(row(1001301)).toMatchObject({ name: 'FUNG-WONG', nearest_km: 1150, peak_wind_kmh: 75, max_level: 'monitor' });
  });

  it('records nothing for an all clear, a missing snapshot or a demo storm', () => {
    expect(recordStorms(db, { active: false, storm: null }, T0)).toBe(0);
    expect(recordStorms(db, null, T0)).toBe(0);
    const demo = snapshot();
    demo.storm.eventid = 'demo-warning';
    expect(recordStorms(db, demo, T0)).toBe(0);
    expect(getStormLog(db)).toEqual([]);
  });

  it('is fed by the daily record tick, and only with a usable reading', async () => {
    let snap = { ...snapshot(), updatedAt: new Date(T0 - 5 * MIN).toISOString() };
    const logger = createDailyLog(db, { now: () => T0, storm: () => snap, catchUpDays: 0, log: { log() {}, error() {} } });
    await logger.tick();
    expect(row(1001300).readings).toBe(1);

    snap = { ...snap, refreshFailedAt: new Date(T0).toISOString() };   // the tracker is repeating an old reading
    await logger.tick();
    snap = { ...snapshot(), updatedAt: new Date(T0 - 5 * 60 * MIN).toISOString() }; // too old
    await logger.tick();
    snap = { ...snapshot(), demo: true };
    await logger.tick();
    expect(row(1001300).readings).toBe(1);
  });
});

// Shaped like a real GDACS geometry (KALMAEGI-25, checked 2026-11-22): track
// lines flagged forecast true or false, a centroid point, wind polygons.
const line = (coords, forecast = false) => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: { forecast } });
const kalmaegiTrack = {
  features: [
    { type: 'Feature', geometry: { type: 'Point', coordinates: [109.1, 13.6] }, properties: { Class: 'Point_Centroid' } },
    line([[110.6, 13.3], [109.1, 13.6]]),
    line([[112.4, 13.0], [110.6, 13.3]]),
    line([[137.2, 10.2], [136.4, 10.6]]),
    line([[109.1, 13.6], [109.22, 13.77]], true),               // forecast: runs on past where the storm went
    { type: 'Feature', geometry: { type: 'Polygon', coordinates: [[[109, 13], [110, 13], [110, 14], [109, 13]]] }, properties: {} },
  ],
};
const listEntry = (over = {}) => ({
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [109.1, 13.6] },
  properties: {
    eventtype: 'TC', eventid: 1001233, eventname: 'KALMAEGI-25', alertlevel: 'Red',
    fromdate: '2025-11-01T06:00:00', todate: '2025-11-06T12:00:00', country: 'Viet Nam, Cambodia, Philippines, Laos',
    severitydata: { severity: 212.9616 }, affectedcountries: [{ iso2: 'KH' }], ...over,
  },
});

describe('trackNearestKm', () => {
  it('measures to the track the storm followed, not to a forecast line', () => {
    expect(trackNearestKm(kalmaegiTrack)).toBe(21);             // its last leg passed 21 km away (its end point is 23 km away)
    expect(trackNearestKm({ features: [line([[109.1, 13.6], [109.22, 13.77]], true)] })).toBeNull();
  });

  it('finds the nearest point between two track positions, not just at them', () => {
    // A storm crossing due north to south 1 degree east of Quy Nhon, with its
    // two positions 4 degrees apart: each is about 250 km away, the line is 108.
    const km = trackNearestKm({ features: [line([[110.22, 15.77], [110.22, 11.77]])] });
    expect(km).toBeGreaterThan(100);
    expect(km).toBeLessThan(115);
  });

  it('returns null without a track', () => {
    expect(trackNearestKm(null)).toBeNull();
    expect(trackNearestKm({ features: [] })).toBeNull();
  });
});

describe('GDACS archive rows', () => {
  it('builds a row from the list entry and the track', () => {
    expect(archiveStormRow(listEntry(), kalmaegiTrack)).toEqual({
      eventid: 1001233, name: 'KALMAEGI', first_at: '2025-11-01T06:00:00Z', last_at: '2025-11-06T12:00:00Z',
      nearest_km: 21, peak_wind_kmh: 213, alertlevel: 'Red',
    });
  });

  it('marks the GDACS times as UTC, so a server in another time zone reads the right day', () => {
    const r = archiveStormRow(listEntry({ fromdate: '2025-11-01T01:00:00', todate: '2025-11-06T23:00:00' }), kalmaegiTrack);
    expect(r.first_at).toBe('2025-11-01T01:00:00Z');
    expect(new Date(r.first_at).toISOString()).toBe('2025-11-01T01:00:00.000Z');   // the same instant in any time zone
    expect(new Date(r.last_at).toISOString()).toBe('2025-11-06T23:00:00.000Z');
    // Already marked times are left alone, and a missing one stays missing.
    expect(archiveStormRow(listEntry({ fromdate: '2025-11-01T06:00:00Z', todate: null }), kalmaegiTrack))
      .toMatchObject({ first_at: '2025-11-01T06:00:00Z', last_at: null });
  });

  it('skips an entry that is not a cyclone or has no track', () => {
    expect(archiveStormRow(listEntry({ eventtype: 'EQ' }), kalmaegiTrack)).toBeNull();
    expect(archiveStormRow(listEntry(), { features: [] })).toBeNull();
    expect(archiveStormRow(listEntry({ eventid: 'x' }), kalmaegiTrack)).toBeNull();
  });

  it('adds a storm once and changes nothing on a second run', () => {
    const r = archiveStormRow(listEntry(), kalmaegiTrack);
    expect(storeArchiveStorm(db, r, T0)).toBe('added');
    const first = row(1001233);
    expect(first).toMatchObject({ name: 'KALMAEGI', nearest_km: 21, nearest_at: null, peak_wind_kmh: 213, max_level: null, readings: 0, source: 'gdacs archive' });
    expect(storeArchiveStorm(db, r, T0)).toBe('merged');
    expect(row(1001233)).toEqual(first);
  });

  it('merges into a row the live tracker made, keeping the more extreme values', () => {
    const live = snapshot({ km: 60, wind: 190, level: 'warning', alert: 'Orange' });
    live.storm.eventid = 1001233;
    recordStorms(db, live, T0);
    expect(storeArchiveStorm(db, archiveStormRow(listEntry(), kalmaegiTrack), T0 + MIN)).toBe('merged');
    expect(row(1001233)).toMatchObject({
      first_at: '2025-11-01T06:00:00Z', last_at: '2025-11-06T12:00:00Z', // the storm's own dates from GDACS
      nearest_km: 21, nearest_at: null,                                   // the archive track came nearer
      peak_wind_kmh: 213, alertlevel: 'Red',
      max_level: 'warning', readings: 1, source: 'live, gdacs archive',   // what the site showed is kept
    });
  });

  it('asks the archive for every alert level, a page at a time', () => {
    expect(archiveListUrl('2025-01-01', '2025-12-31', 2)).toBe('https://www.gdacs.org/gdacsapi/api/events/geteventlist/SEARCH'
      + '?eventlist=TC&alertlevel=Green;Orange;Red&fromDate=2025-01-01&toDate=2025-12-31&pageSize=100&pageNumber=2');
  });

  it('only fetches tracks for storms that may have come near', () => {
    expect(mightComeNear(listEntry())).toBe(true);
    const far = (coords, over) => ({ ...listEntry({ country: 'Japan', ...over }), geometry: { type: 'Point', coordinates: coords } });
    expect(mightComeNear(far([128.3, 26.3]))).toBe(true);                       // ended off Okinawa
    expect(mightComeNear(far([152, 42]))).toBe(true);                           // passed by and curved away east of Japan
    expect(mightComeNear(far([92, 14]))).toBe(true);                            // crossed Indochina into the Bay of Bengal
    expect(mightComeNear(far([-60, 20]))).toBe(false);                          // an Atlantic hurricane
    expect(mightComeNear(far([-110, 21]))).toBe(false);                         // an eastern Pacific hurricane
    expect(mightComeNear(far([60, -15]))).toBe(false);                          // a south-west Indian Ocean cyclone
    expect(mightComeNear(far([-60, 20], { country: 'Japan, Viet Nam' }))).toBe(true);
    expect(mightComeNear(far([-60, 20], { affectedcountries: [{ iso2: 'VN' }] }))).toBe(true);
    expect(mightComeNear(far([109, 13], { eventtype: 'EQ' }))).toBe(false);
  });
});

describe('getStormLog', () => {
  it('lists storms most recent first, optionally only those that came near', () => {
    storeArchiveStorm(db, { eventid: 1, name: 'MOLAVE', first_at: '2020-10-24T00:00:00', last_at: '2020-10-28T00:00:00', nearest_km: 160, peak_wind_kmh: 165, alertlevel: 'Red' }, T0);
    storeArchiveStorm(db, { eventid: 2, name: 'KALMAEGI', first_at: '2025-11-01T06:00:00', last_at: '2025-11-06T12:00:00', nearest_km: 23, peak_wind_kmh: 213, alertlevel: 'Red' }, T0);
    storeArchiveStorm(db, { eventid: 3, name: 'RAGASA', first_at: '2025-09-18T00:00:00', last_at: '2025-09-24T00:00:00', nearest_km: 480, peak_wind_kmh: 260, alertlevel: 'Red' }, T0);
    expect(getStormLog(db).map((r) => r.name)).toEqual(['KALMAEGI', 'RAGASA', 'MOLAVE']);
    expect(getStormLog(db, { withinKm: 200 }).map((r) => r.name)).toEqual(['KALMAEGI', 'MOLAVE']);
    expect(getStormLog(db, { limit: 1 }).map((r) => r.name)).toEqual(['KALMAEGI']);
  });
});
