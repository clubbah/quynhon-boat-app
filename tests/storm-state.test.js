import { describe, it, expect } from 'vitest';
import { stormFreshness, agoText, stormStatusView, bannerFreshness, AGING_MS, STALE_MS } from '../public/js/storm-state.js';
import { translations, translate, LANG_CODES } from '../public/js/i18n-data.js';
import { renderPage } from '../server/render.js';
import { buildDemoSnapshot } from '../server/storm-monitor.js';

const NOW = Date.parse('2026-11-22T12:00:00Z');
const MIN = 60 * 1000;
const en = (k) => translate('en', k);
const opts = (t = en) => ({ t, now: NOW, fmtClock: () => '19:00', fmtWhen: () => '22 Nov, 14:36' });

const clearAt = (ms) => ({ active: false, updatedAt: new Date(ms).toISOString(), threat: { level: 'none' }, storm: null });
const stormAt = (ms, level = 'warning') => ({
  active: true, updatedAt: new Date(ms).toISOString(),
  threat: { level, currentDistanceKm: 210, distanceKm: 90, etaHours: 30, currentBearing: 115 },
  storm: { name: 'KALMAEGI', category: 'Typhoon', windKmh: 165, alertlevel: 'Red' },
});

describe('stormFreshness', () => {
  it('grades a reading by its age', () => {
    expect(stormFreshness(clearAt(NOW - 5 * MIN), NOW).state).toBe('fresh');
    expect(stormFreshness(clearAt(NOW - AGING_MS + 1), NOW).state).toBe('fresh');
    expect(stormFreshness(clearAt(NOW - AGING_MS), NOW).state).toBe('aging');
    expect(stormFreshness(clearAt(NOW - STALE_MS + 1), NOW).state).toBe('aging');
    expect(stormFreshness(clearAt(NOW - STALE_MS), NOW).state).toBe('stale');
    expect(stormFreshness(clearAt(NOW - 3 * 24 * 60 * MIN), NOW)).toMatchObject({ state: 'stale', ageMs: 3 * 24 * 60 * MIN });
  });

  it('has no reading to grade when there is none', () => {
    for (const s of [null, undefined, {}, { error: 'Storm data unavailable' }, { updatedAt: 'not a date' }]) {
      expect(stormFreshness(s, NOW).state).toBe('missing');
    }
  });

  it('dates a quiet storm from its last GDACS advisory, not from when it was fetched', () => {
    const fetchedNow = { ...stormAt(NOW - 2 * MIN), quietSince: new Date(NOW - 50 * 60 * MIN).toISOString() };
    expect(stormFreshness(fetchedNow, NOW)).toMatchObject({ state: 'stale', ageMs: 50 * 60 * MIN });
    // A quietSince that is somehow newer than the fetch does not make a reading younger.
    const odd = { ...stormAt(NOW - 5 * 60 * MIN), quietSince: new Date(NOW - MIN).toISOString() };
    expect(stormFreshness(odd, NOW).ageMs).toBe(5 * 60 * MIN);
    expect(stormFreshness({ ...stormAt(NOW - 2 * MIN), quietSince: 'not a date' }, NOW).state).toBe('fresh');
  });

  it('does not treat a clock that is slightly behind as a negative age', () => {
    expect(stormFreshness(clearAt(NOW + 30000), NOW)).toMatchObject({ state: 'fresh', ageMs: 0 });
  });
});

describe('agoText', () => {
  it('uses minutes, then hours, then days', () => {
    expect(agoText(20 * 1000, en)).toBe('1 min ago');
    expect(agoText(59 * MIN, en)).toBe('59 min ago');
    expect(agoText(60 * MIN, en)).toBe('1 hr ago');
    expect(agoText(47 * 60 * MIN, en)).toBe('47 hr ago');
    expect(agoText(50 * 60 * MIN, en)).toBe('2 days ago');
  });
});

describe('storm page status', () => {
  it('shows a fresh reading as before', () => {
    expect(stormStatusView(clearAt(NOW - 10 * MIN), opts())).toEqual({
      cls: 'none', icon: '✅', title: 'No storms threatening Quy Nhơn',
      desc: en('storm_clear_desc'), age: '', showMeta: false, updated: 'Updated 19:00', live: true, nowLabel: 'Storm now',
    });
    const w = stormStatusView(stormAt(NOW - 10 * MIN), opts());
    expect(w).toMatchObject({ cls: 'warning', title: 'Warning: KALMAEGI approaching', showMeta: true, updated: 'Updated 19:00' });
  });

  it('dates a reading between 1 and 3 hours old but keeps its status', () => {
    const v = stormStatusView(clearAt(NOW - 125 * MIN), opts());
    expect(v).toMatchObject({ cls: 'none', title: 'No storms threatening Quy Nhơn', updated: 'Last checked 22 Nov, 14:36 (2 hr ago)' });
    // The age also sits inside the status box, next to the claim it qualifies,
    // and the page drops its "Live" label.
    expect(v).toMatchObject({ age: 'Last checked 22 Nov, 14:36 (2 hr ago)', live: false, nowLabel: 'Storm now' });
    expect(stormStatusView(stormAt(NOW - 125 * MIN), opts()).showMeta).toBe(true);
  });

  it('stops calling an all clear current once it is 3 hours old', () => {
    const v = stormStatusView(clearAt(NOW - 2 * 24 * 60 * MIN), opts());
    expect(v.cls).toBe('unknown');
    expect(v.title).toBe('Can\'t check for storms right now');
    expect(v.desc).toBe('Storm data has not refreshed since 22 Nov, 14:36 (2 days ago). The last reading then: No storms threatening Quy Nhơn. Check official forecasts for current warnings.');
    expect(v.updated).toBe('Last checked 22 Nov, 14:36 (2 days ago)');
    expect(v.icon).not.toBe('✅');
  });

  it('keeps an old warning as history and hides its "now" figures', () => {
    const v = stormStatusView(stormAt(NOW - 5 * 60 * MIN), opts());
    expect(v.cls).toBe('unknown');
    expect(v.desc).toContain('The last reading then: Warning: KALMAEGI approaching.');
    expect(v.showMeta).toBe(false);                 // distance and ETA from 5 hours ago are not "now"
    expect(v.nowLabel).toBe('Last known position'); // nor is the marker on the map
    expect(v.live).toBe(false);
    expect(v.age).toBe('');                         // the description already carries the date and age
  });

  it('says it cannot check when there is no reading at all', () => {
    expect(stormStatusView(null, opts())).toEqual({
      cls: 'unknown', icon: '❔', title: 'Can\'t check for storms right now',
      desc: en('storm_unknown_none'), age: '', showMeta: false, updated: '', live: false, nowLabel: 'Last known position',
    });
    expect(stormStatusView({ error: 'Storm data unavailable' }, opts()).cls).toBe('unknown');
  });
});

describe('home banner freshness', () => {
  it('is live with a recent reading', () => {
    expect(bannerFreshness(stormAt(NOW - 20 * 1000), opts())).toEqual({ live: true, stale: false, text: 'updated just now' });
    expect(bannerFreshness(stormAt(NOW - 12 * MIN), opts())).toEqual({ live: true, stale: false, text: 'updated 12 min ago' });
  });

  it('drops "Live" after an hour and says it cannot check after three', () => {
    expect(bannerFreshness(stormAt(NOW - 130 * MIN), opts())).toEqual({ live: false, stale: false, text: 'updated 2 hr ago' });
    expect(bannerFreshness(stormAt(NOW - 300 * MIN), opts()))
      .toEqual({ live: false, stale: true, text: 'Can\'t check right now. Last reading 22 Nov, 14:36' });
    expect(bannerFreshness(null, opts())).toEqual({ live: false, stale: true, text: '' });
  });
});

describe('the new strings in every language', () => {
  const KEYS = {
    storm_unknown_title: [],
    storm_unknown_desc: ['{when}', '{ago}', '{last}'],
    storm_unknown_none: [],
    storm_checked_ago: ['{when}', '{ago}'],
    storm_ago_min: ['{n}'],
    storm_ago_hr: ['{n}'],
    storm_ago_day: ['{n}'],
    storm_banner_stale: ['{when}'],
    storm_leg_last: [],
  };

  it('exist, are translated, and keep their placeholders', () => {
    for (const lang of LANG_CODES) {
      for (const [key, holes] of Object.entries(KEYS)) {
        const s = translations[lang][key];
        expect(s, `${lang}.${key}`).toBeTruthy();
        if (lang !== 'en') expect(s, `${lang}.${key} is still English`).not.toBe(translations.en[key]);
        for (const h of holes) expect(s, `${lang}.${key} lost ${h}`).toContain(h);
        expect(s, `${lang}.${key} has a long dash`).not.toMatch(/[\u2013\u2014]/);
      }
    }
  });

  it('leave no placeholder unfilled in any language', () => {
    for (const lang of LANG_CODES) {
      const t = (k) => translate(lang, k);
      const texts = [
        ...Object.values(stormStatusView(stormAt(NOW - 5 * 60 * MIN), opts(t))),
        ...Object.values(stormStatusView(clearAt(NOW - 90 * MIN), opts(t))),
        ...Object.values(stormStatusView(null, opts(t))),
        bannerFreshness(stormAt(NOW - 5 * 60 * MIN), opts(t)).text,
      ].filter((v) => typeof v === 'string');
      for (const text of texts) expect(text, `${lang}: ${text}`).not.toMatch(/\{\w+\}/);
    }
  });
});

describe('server render of an old reading', () => {
  const text = (html, id) => (new RegExp(`id="${id}"[^>]*>([^<]*)<`).exec(html) || [])[1];
  const weather = null;

  it('renders the storm page as "cannot check" once the reading is 3 hours old', () => {
    const { html } = renderPage('storms', 'en', { storm: clearAt(NOW - 26 * 60 * MIN), weather }, { now: new Date(NOW) });
    expect(html).toMatch(/class="storm-status unknown"/);
    expect(text(html, 'storm-status-title')).toBe('Can&#39;t check for storms right now');
    expect(text(html, 'storm-status-desc')).toContain('The last reading then: No storms threatening Quy Nhơn.');
    expect(text(html, 'storm-status-desc')).toContain('since Nov 21, 17:00 (26 hr ago)'); // date and time of the reading, Quy Nhon time
    expect(html).not.toContain('There are no tropical cyclones heading toward');
  });

  it('dates an aging reading and hides the storm facts of a stale one', () => {
    const aging = renderPage('storms', 'vi', { storm: stormAt(NOW - 100 * MIN), weather }, { now: new Date(NOW) }).html;
    expect(aging).toMatch(/class="storm-status warning"/);
    expect(text(aging, 'storm-updated')).toContain(translate('vi', 'storm_ago_hr').replace('{n}', 1));
    expect(aging).not.toMatch(/id="storm-meta"[^>]*hidden/);
    expect(text(aging, 'storm-status-age')).toBe(text(aging, 'storm-updated'));
    expect(aging).toMatch(/id="storm-live"[^>]*hidden/);
    expect(text(aging, 'storm-leg-now')).toBe(translate('vi', 'storm_leg_now'));

    const stale = renderPage('storms', 'vi', { storm: stormAt(NOW - 400 * MIN), weather }, { now: new Date(NOW) }).html;
    expect(stale).toMatch(/class="storm-status unknown"/);
    expect(text(stale, 'storm-status-title')).toBe(translate('vi', 'storm_unknown_title'));
    expect(stale).toMatch(/id="storm-meta"[^>]*hidden/);
    expect(text(stale, 'storm-leg-now')).toBe(translate('vi', 'storm_leg_last'));
    expect(text(stale, 'storm-status-age')).toBe('');

    const fresh = renderPage('storms', 'vi', { storm: stormAt(NOW - 4 * MIN), weather }, { now: new Date(NOW) }).html;
    expect(fresh).not.toMatch(/id="storm-live"[^>]*hidden/);
    expect(text(fresh, 'storm-status-age')).toBe('');
  });

  it('keeps "Checking for storms" when the server has no reading yet', () => {
    const { html } = renderPage('storms', 'en', { storm: null, weather }, { now: new Date(NOW) });
    expect(text(html, 'storm-status-title')).toBe('Checking for storms…');
  });

  it('takes "Live" off the home banner for an old reading and drops its ETA when stale', () => {
    const home = (storm) => renderPage('home', 'en', { storm }, { now: new Date(NOW) }).html;
    const fresh = home(stormAt(NOW - 5 * MIN));
    expect(fresh).toMatch(/class="storm-banner show"/);
    expect(text(fresh, 'storm-banner-detail')).toBe('ETA 30h');

    const aging = home(stormAt(NOW - 100 * MIN));
    expect(aging).toMatch(/class="storm-banner not-live show"/);
    expect(text(aging, 'storm-banner-fresh')).toBe('updated 1 hr ago');

    const stale = home(stormAt(NOW - 400 * MIN));
    expect(stale).toMatch(/class="storm-banner not-live show"/);
    expect(text(stale, 'storm-banner-fresh')).toBe('Can&#39;t check right now. Last reading Nov 22, 12:20');
    expect(text(stale, 'storm-banner-detail')).toBe('');
  });
});

describe('demo snapshots for previewing old readings', () => {
  it('can be made old, and are then marked as not refreshed', () => {
    const s = buildDemoSnapshot('warning', { ageMin: 240, now: NOW });
    expect(s).toMatchObject({ active: true, demo: true, updatedAt: new Date(NOW - 240 * MIN).toISOString(), refreshFailedAt: new Date(NOW).toISOString() });
    expect(stormFreshness(s, NOW).state).toBe('stale');
  });

  it('include an all clear, and stay fresh without an age', () => {
    expect(buildDemoSnapshot('clear', { ageMin: 90, now: NOW })).toMatchObject({ active: false, demo: true, storm: null });
    const fresh = buildDemoSnapshot('watch', { now: NOW });
    expect(fresh.updatedAt).toBe(new Date(NOW).toISOString());
    expect(fresh.refreshFailedAt).toBeUndefined();
    expect(buildDemoSnapshot('nonsense')).toBeNull();
    expect(buildDemoSnapshot('warning', { ageMin: NaN, now: NOW }).refreshFailedAt).toBeUndefined();
  });
});
