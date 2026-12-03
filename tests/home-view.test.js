import { describe, it, expect } from 'vitest';
import fs from 'fs';
import { translations, translate, typeFor, LOCALES } from '../public/js/i18n-data.js';
import {
  cleanName, agoText, liveLine, heroSub, weatherTiles, sunsetView, sunCountdown,
  biggestShips, fleetRowsHtml, tickerHtml, trackedText, stormCard, compassWord,
} from '../public/js/home-view.js';

const LANGS = ['en', 'vi', 'ko', 'zh', 'ja'];
const trFor = (lang) => ({ lang, locale: LOCALES[lang], t: (k) => translate(lang, k), tType: (l) => typeFor(lang, l) });

// Every key the home page uses, read from its three files.
function homeKeys() {
  const src = ['server/views/home.html', 'public/js/home.js', 'public/js/home-view.js']
    .map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const keys = new Set();
  for (const m of src.matchAll(/data-i18n(?:-html|-alt|-aria|-title|-placeholder)?="([a-z0-9_]+)"/g)) keys.add(m[1]);
  for (const m of src.matchAll(/\bt\('([a-z0-9_]+)'\)/g)) keys.add(m[1]);
  for (const m of src.matchAll(/'(h_[a-z0-9_]+)'/g)) keys.add(m[1]);
  for (const l of ['ordinary', 'nice', 'vivid', 'spectacular']) keys.add('sunset_' + l), keys.add('sunset_desc_' + l);
  for (const k of ['clouds', 'overcast', 'haze', 'clear', 'humidity']) keys.add('sunset_f_' + k);
  return [...keys];
}

describe('home page dictionary', () => {
  const keys = homeKeys();

  it('finds the keys', () => {
    expect(keys.length).toBeGreaterThan(100);
  });

  it.each(LANGS)('has every home page key in %s', (lang) => {
    const missing = keys.filter((k) => !(k in translations[lang]));
    expect(missing).toEqual([]);
  });

  it.each(LANGS)('keeps the same {placeholders} as English in %s', (lang) => {
    const ph = (s) => (typeof s === 'string' ? (s.match(/\{\w+\}/g) || []).sort().join() : '');
    const wrong = keys.filter((k) => ph(translations[lang][k]) !== ph(translations.en[k]));
    expect(wrong).toEqual([]);
  });

  it.each(LANGS)('has eight compass words in %s', (lang) => {
    expect(translations[lang].h_compass_words).toHaveLength(8);
  });

  it('uses no em or en dashes in the new texts', () => {
    for (const lang of LANGS) {
      for (const k of keys.filter((x) => x.startsWith('h_'))) {
        expect(String(translations[lang][k])).not.toMatch(/[–—]/);
      }
    }
  });
});

describe('home-view helpers', () => {
  const en = trFor('en');
  const now = Date.parse('2026-12-03T07:00:00Z'); // 14:00 in Quy Nhon

  it('strips the battery suffix from ship names', () => {
    expect(cleanName('NHAT LINH45%')).toBe('NHAT LINH');
    expect(cleanName('  BAO  LONG 01 ')).toBe('BAO LONG 01');
  });

  it('says how long ago, in each language', () => {
    expect(agoText(new Date(now - 20e3).toISOString(), en, now)).toBe('just now');
    expect(agoText(new Date(now - 12 * 60e3).toISOString(), en, now)).toBe('12 min ago');
    expect(agoText(new Date(now - 3 * 3600e3).toISOString(), trFor('vi'), now)).toBe('3 giờ trước');
  });

  it('marks the live line stale after 5 minutes without data', () => {
    expect(liveLine(new Date(now - 60e3).toISOString(), en, now)).toMatchObject({ stale: false });
    expect(liveLine(new Date(now - 60e3).toISOString(), en, now).text).toMatch(/^Live 14:00 · /);
    const old = liveLine(new Date(now - 20 * 60e3).toISOString(), en, now);
    expect(old.stale).toBe(true);
    expect(old.text).toMatch(/^Last update 20 min ago/);
  });

  const weather = {
    weather: { current: { temperature_2m: 27.4, apparent_temperature: 30.2, wind_speed_10m: 14, wind_direction_10m: 45, relative_humidity_2m: 82 } },
    marine: { current: { wave_height: 0.8, wave_direction: 90, wave_period: 6.4 } },
  };

  it('writes the hero line', () => {
    expect(heroSub({ moving: 3, anchored: 40 }, weather, en)).toBe('3 moving · 40 at anchor · 27° · wind 14 km/h NE · waves 0.8 m');
    expect(heroSub({ moving: 3, anchored: 40 }, weather, trFor('zh'))).toContain('东北风 14 km/h');
  });

  it('fills the weather tiles', () => {
    const w = weatherTiles(weather, en);
    expect(w).toMatchObject({ temp: 27, tempNote: 'Feels like 30°', wind: 14, windNote: 'From the north-east', hum: 82, humNote: 'Humid', wave: 0.8 });
    expect(w.waveNote).toBe('From the east, every 6 s');
    expect(weatherTiles(null, en)).toBeNull();
    expect(compassWord(-45, en)).toBe('north-west');
  });

  it('describes the sunset', () => {
    const v = sunsetView({ level: 'vivid', when: 'tomorrow', time: '17:21', factors: [{ key: 'clouds', status: 'good' }] }, null, trFor('ja'));
    expect(v).toMatchObject({ index: 2, kicker: '明日の夕日', time: '17:21', word: translations.ja.sunset_vivid });
    expect(v.factorsHtml).toBe('<span>+ ' + translations.ja.sunset_f_clouds + '</span>');
    expect(sunsetView(null, '2026-12-03T17:20', en)).toMatchObject({ level: 'ordinary', time: '17:20' });
    expect(sunCountdown(95, en)).toBe('In 1 h 35 min');
    expect(sunCountdown(0, en)).toBe('Happening now');
  });

  it('lists only ships whose size can be believed', () => {
    const ships = [
      { mmsi: 1, name: 'BIG', imo: '9123456', length: 200, lat: 13.7, lng: 109.2, vessel_type_label: 'Cargo' },
      { mmsi: 2, name: 'FAKE', imo: '', length: 340, lat: 13.7, lng: 109.2, vessel_type_label: 'Fishing' },
      { mmsi: 3, name: 'GEAR', imo: '9123457', length: 300, lat: 13.7, lng: 109.2, is_gear: true },
      { mmsi: 4, name: 'SMALL', imo: '9123458', length: 90, lat: 13.7, lng: 109.2, vessel_type_label: 'Tanker' },
    ];
    expect(biggestShips(ships).map((v) => v.mmsi)).toEqual([1, 4]);
    const html = fleetRowsHtml(biggestShips(ships), en);
    expect(html).toContain('data-mmsi="1"');
    expect(html).toContain('<b>BIG</b>');
    expect(fleetRowsHtml([{ mmsi: 9, name: '<x>', imo: '9123456', length: 50 }], en)).toContain('&lt;x&gt;');
  });

  it('builds the ticker twice over, the copy hidden from screen readers', () => {
    const pulse = [{ event: 'arrival', name: 'A', timestamp: new Date(now - 60e3).toISOString(), vessel_type_label: 'Cargo' }];
    const { html, count } = tickerHtml(pulse, trFor('ko'), now);
    expect(count).toBe(1);
    expect(html.match(/<span/g)).toHaveLength(2);
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain(translations.ko.pulse_arrival);
  });

  it('words the archive link and the storm card', () => {
    expect(trackedText({ totalUnique: 6800 }, en)).toBe('6,800 ships tracked so far');
    expect(trackedText(null, en)).toBe(translations.en.nav_trends);
    expect(stormCard({ active: false, threat: { level: 'none' } }, en).head).toBe(translations.en.storm_clear_title);
    expect(stormCard({ active: true, threat: { level: 'watch' } }, en).head).toBe('A storm is being tracked near Quy Nhon');
    expect(stormCard(null, en).head).toBe(translations.en.storm_nav);
  });
});

describe('home page render', async () => {
  const { renderPage } = await import('../server/render.js');
  const data = {
    stats: { total: 46, moving: 6, anchored: 40 },
    fleet: [{ mmsi: 1, name: 'BIG <SHIP>', imo: '9123456', length: 200, lat: 13.7, lng: 109.2, vessel_type_label: 'Cargo', flag_country: 'PA' }],
    pulse: [{ event: 'arrival', name: 'A', timestamp: new Date().toISOString(), vessel_type_label: 'Tanker' }],
    storm: { active: false, updatedAt: new Date().toISOString(), threat: { level: 'none' } },
  };

  it.each(LANGS)('is indexed, with analytics, canonical and hreflang (%s)', (lang) => {
    const { html } = renderPage('home', lang, data);
    expect(html).toContain('<meta name="robots" content="index, follow">');
    expect(html).not.toContain('noindex');
    expect(html.match(/googletagmanager/g)).toHaveLength(1);
    expect(html.match(/rel="canonical"/g)).toHaveLength(1);
    expect(html.match(/rel="alternate" hreflang=/g)).toHaveLength(6);
    expect(html).not.toContain('next-home');
    expect(html).toContain(`<html lang="${lang}"`);
    expect(html).toContain(`alt="${translations[lang].h_photo_1}"`);
    expect(html).toContain(`placeholder="${translations[lang].h_search_ph}"`);
  });

  it('fills live values and escapes ship names', () => {
    const { html } = renderPage('home', 'vi', data);
    expect(html).toMatch(/id="count"[^>]*>46</);
    expect(html).toContain('BIG &lt;SHIP&gt;');
    expect(html).toContain(translations.vi.storm_clear_title);
    expect(html).toContain('href="/vi/storms"');
    expect(html).toContain('<a href="/ko/" hreflang="ko"');
  });

  it('does not claim "no storms" from a reading over 3 hours old', () => {
    const old = { ...data, storm: { ...data.storm, updatedAt: new Date(Date.now() - 4 * 3600e3).toISOString() } };
    const { html } = renderPage('home', 'en', old);
    expect(html).toContain(translations.en.storm_unknown_title.replace("'", '&#39;'));
    expect(html).not.toContain(translations.en.storm_clear_title);
  });
});
