import { describe, it, expect } from 'vitest';
import { renderPage, loadView } from '../server/render.js';
import { translations, LANG_CODES } from '../public/js/i18n-data.js';

const NOW = new Date('2026-12-03T12:00:00Z');
const trends = {
  totalUnique: 1855, newThisMonth: 42, totalArrivals: 6800, countriesSeen: 31,
  byDay: [{ day: '2026-12-02', c: 12 }],
  flags: [{ flag_country: 'VN', c: 900 }], types: [{ vessel_type_label: 'Cargo', c: 300 }],
  frequent: [{ mmsi: '1', name: 'FREQUENT ONE', flag_country: 'VN', vessel_type_label: 'Fishing', visit_count: 40 }],
  largest: [{ mmsi: '2', name: 'BIG ONE', flag_country: 'PA', vessel_type_label: 'Cargo', length: 300, width: 48 }],
};
const text = (html, id) => (new RegExp(`id="${id}"[^>]*>([^<]*)<`).exec(html) || [])[1];

describe('port in numbers redesign', () => {
  it.each(LANG_CODES)('renders the numbers in the page language (%s)', (lang) => {
    const html = renderPage('trends', lang, { trends }, { now: NOW, template: loadView('trends-next.html') }).html;
    expect(html).toContain(`<html lang="${lang}"`);
    expect(html.match(/rel="canonical"/g)).toHaveLength(1);
    expect(html).toContain(`aria-current="page">${lang.toUpperCase()}</a>`);
    expect(text(html, 's-unique')).toBe((1855).toLocaleString(lang));
    expect(html).toContain('FREQUENT ONE');
    expect(html).toContain('BIG ONE');
    expect(html).toContain('background:var(--t-cargo,#2563eb)');
    expect(html).not.toMatch(/<!--@/);
  });

  it.each(LANG_CODES)('is hidden at the test address (%s)', (lang) => {
    const html = renderPage('trends', lang, { trends }, { now: NOW, preview: 'next-trends' }).html;
    expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(html).not.toContain('googletagmanager');
    expect(html).not.toContain('rel="canonical"');
    expect(html).toContain(`href="${lang === 'en' ? '' : `/${lang}`}/next-trends" hreflang="${lang}"`);
    expect(html).toContain(`>${translations[lang].trends_chart}</h2>`);
  });
});
