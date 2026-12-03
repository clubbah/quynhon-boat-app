import { describe, it, expect } from 'vitest';
import { renderPage, loadView } from '../server/render.js';
import { translations, LANG_CODES } from '../public/js/i18n-data.js';

const NOW = new Date('2026-12-03T12:00:00Z');
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

describe("what's that boat redesign", () => {
  it.each(LANG_CODES)('renders in the page language as the real page (%s)', (lang) => {
    const html = renderPage('spot', lang, {}, { now: NOW, template: loadView('spot-next.html') }).html;
    expect(html).toContain(`<html lang="${lang}"`);
    expect(html.match(/rel="canonical"/g)).toHaveLength(1);
    expect(html.match(/googletagmanager/g)).toHaveLength(1);
    expect(html).not.toContain('noindex');
    expect(html).toContain(`aria-current="page">${lang.toUpperCase()}</a>`);
    expect(html).toContain(`>${esc(translations[lang].sv_h1)}</h1>`);
    expect(html).toContain(esc(translations[lang].sv_step3_p));
    expect(html).not.toMatch(/<!--@/);
  });

  it.each(LANG_CODES)('is hidden at the test address (%s)', (lang) => {
    const html = renderPage('spot', lang, {}, { now: NOW, preview: 'next-spot' }).html;
    expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(html).not.toContain('index, follow');
    expect(html).not.toContain('googletagmanager');
    expect(html).not.toContain('rel="canonical"');
    expect(html).toContain(`href="${lang === 'en' ? '' : `/${lang}`}/next-spot" hreflang="${lang}"`);
    expect(html).toContain(esc(translations[lang].sv_how_title));
  });

  it('has every phrase in all five languages, without dashes, with its placeholders', () => {
    const keys = Object.keys(translations.en).filter((k) => k.startsWith('sv_'));
    expect(keys.length).toBe(60);
    for (const lang of LANG_CODES) {
      for (const k of keys) {
        expect(translations[lang][k], `${lang}.${k}`).toBeTruthy();
        expect(translations[lang][k], `${lang}.${k}`).not.toMatch(/[–—]/);
        for (const p of translations.en[k].match(/\{\w+\}/g) || []) expect(translations[lang][k], `${lang}.${k}`).toContain(p);
      }
    }
  });
});
