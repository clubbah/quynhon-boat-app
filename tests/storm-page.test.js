import { describe, it, expect } from 'vitest';
import { renderPage, loadView } from '../server/render.js';
import { translations, translate, LANG_CODES } from '../public/js/i18n-data.js';
import { stormNums, rainTile, levelTag, compassShort } from '../public/js/storm-view.js';

const NOW = new Date('2026-11-22T12:00:00Z');
const MIN = 60 * 1000;
const tr = (lang) => ({ lang, t: (k) => translate(lang, k) });

const stormAt = (ms, level = 'warning') => ({
  active: true, updatedAt: new Date(ms).toISOString(),
  threat: { level, currentDistanceKm: 210, distanceKm: 90, etaHours: 30, currentBearing: 115 },
  storm: { name: 'KALMAEGI <b>', category: 'Typhoon', windKmh: 165, alertlevel: 'Red', current: { lat: 13, lng: 112 } },
});
const clearAt = (ms) => ({ active: false, updatedAt: new Date(ms).toISOString(), threat: { level: 'none' }, storm: null });
const weather = {
  weather: {
    current: { time: '2026-11-22T19:00', temperature_2m: 26.6, apparent_temperature: 29.1, relative_humidity_2m: 85, wind_speed_10m: 31.4, wind_direction_10m: 45, precipitation: 2.4 },
    hourly: { time: ['2026-11-22T19:00', '2026-11-22T20:00', '2026-11-22T21:00'], precipitation_probability: [80, 60, 20] },
  },
  marine: { current: { wave_height: 2.1, wave_direction: 60, wave_period: 8 } },
};
const text = (html, id) => {
  const m = new RegExp(`id="${id}"[^>]*>([^<]*)`).exec(html);
  return m ? m[1] : null;
};
const page = (lang, data, opts = {}) => renderPage('storms', lang, data, { now: NOW, template: loadView('storm-next.html'), ...opts }).html;

describe('storm tracker redesign: server render', () => {
  it('colours the page by level and fills the numbers for a current storm', () => {
    const html = page('en', { storm: stormAt(NOW - 5 * MIN), weather });
    expect(html).toMatch(/id="hero"[^>]*data-level="warning"/);
    expect(text(html, 'levelText')).toBe('Warning');
    expect(text(html, 'storm-status-title')).toBe('Warning: KALMAEGI &lt;b&gt; approaching');
    expect(html).not.toMatch(/id="storm-meta"[^>]*hidden/);
    expect(text(html, 'sm-distance')).toBe('210 km');
    expect(text(html, 'sm-dir')).toBe('SE');
    expect(text(html, 'sm-eta')).toBe('30h');
    expect(html).toMatch(/class="lv rv on" id="lv-warning"|id="lv-warning"[^>]*class="lv rv on"/);
    expect(html).toContain('<h1><span class="h1-kicker" data-i18n="storm_title">Storm Tracker</span>');
  });

  it('fills the local tiles', () => {
    const html = page('en', { storm: clearAt(NOW - 5 * MIN), weather });
    expect(text(html, 'windVal')).toBe('31');
    expect(text(html, 'windNote')).toBe('From the north-east');
    expect(text(html, 'rainVal')).toBe('2.4');
    expect(text(html, 'rainNote')).toBe('Chance of rain this hour: 80%');
    expect(html).toMatch(/id="rainBars"[^>]*><div><i style="height:56%"><\/i><span>19<\/span><\/div>/);
    expect(text(html, 'waveVal')).toBe('2.1');
    expect(text(html, 'tempVal')).toBe('27');
  });

  it('says it cannot check, and hides the numbers, once the reading is over 3 hours old', () => {
    const html = page('en', { storm: stormAt(NOW - 240 * MIN), weather });
    expect(html).toMatch(/id="hero"[^>]*data-level="unknown"/);
    expect(text(html, 'levelText')).toBe('No answer');
    expect(text(html, 'storm-status-title')).toBe('Can&#39;t check for storms right now');
    expect(html).toMatch(/id="storm-meta"[^>]*hidden/);
    expect(html).not.toContain('class="lv rv on"');
  });

  it('dates a reading between 1 and 3 hours old next to the status', () => {
    const html = page('en', { storm: stormAt(NOW - 100 * MIN), weather });
    expect(text(html, 'storm-status-age')).toMatch(/^Last checked .* \(1 hr ago\)$/);
  });

  it.each(LANG_CODES)('is the real page when not a preview (%s)', (lang) => {
    const html = page(lang, { storm: clearAt(NOW - 5 * MIN), weather });
    expect(html).toContain(`<html lang="${lang}"`);
    expect(html.match(/rel="canonical"/g)).toHaveLength(1);
    expect(html.match(/googletagmanager/g)).toHaveLength(1);
    expect(html).not.toContain('noindex');
    expect(html).toContain(`aria-current="page">${lang.toUpperCase()}</a>`);
    expect(text(html, 'levelText')).toBe(translations[lang].st_lv_none);
    expect(html).not.toMatch(/<!--@/);
  });

  it.each(LANG_CODES)('is hidden at the test address (%s)', (lang) => {
    const html = renderPage('storms', lang, { storm: clearAt(NOW - 5 * MIN), weather }, { now: NOW, preview: 'next-storms' }).html;
    expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(html).not.toContain('index, follow');
    expect(html).not.toContain('googletagmanager');
    expect(html).not.toContain('rel="canonical"');
    expect(html).toContain(`href="${lang === 'en' ? '' : `/${lang}`}/next-storms" hreflang="${lang}"`);
    expect(html).toContain(translations[lang].st_levels_title);
  });
});

describe('storm tracker redesign: helpers and dictionary', () => {
  it('formats the numbers in the page language', () => {
    const n = stormNums(stormAt(NOW), tr('vi'));
    expect(n).toMatchObject({ distance: '210 km', closest: '90 km', eta: '30h', wind: '165 km/h', alert: translations.vi.storm_alert_red });
    expect(n.dir).toBe(compassShort(115, tr('vi')));
    expect(stormNums({ active: true, storm: {}, threat: {} }, tr('en')).distance).toBe(translations.en.no_data);
    expect(levelTag('monitor', tr('ja'))).toBe(translations.ja.st_lv_monitor);
    expect(levelTag('unknown', tr('ko'))).toBe(translations.ko.st_lv_unknown);
    expect(rainTile(null, tr('en'))).toBeNull();
  });

  it('has every storm page phrase in all five languages, without dashes', () => {
    const keys = Object.keys(translations.en).filter((k) => k.startsWith('st_'));
    expect(keys.length).toBeGreaterThan(20);
    for (const lang of LANG_CODES) {
      for (const k of keys) {
        expect(translations[lang][k], `${lang}.${k}`).toBeTruthy();
        expect(translations[lang][k], `${lang}.${k}`).not.toMatch(/[–—]/);
      }
      expect(translations[lang].st_rain_chance).toContain('{n}');
      expect(translations[lang].st_radar_label).toContain('{time}');
    }
  });
});
