import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { renderPage } from '../server/render.js';
import { resolvePath, pathFor, urlFor, LANGS } from '../server/routes.js';
import { buildSitemap } from '../server/sitemap.js';
import { translate } from '../public/js/i18n-data.js';

const PUBLIC = path.join(__dirname, '..', 'public');

describe('flood map page', () => {
  it.each(LANGS)('is complete, indexable and links to pages that exist (%s)', (lang) => {
    expect(resolvePath(pathFor('floods', lang))).toEqual({ page: 'floods', lang });
    const { html, complete } = renderPage('floods', lang);
    expect(complete).toBe(true);
    expect(html).toContain(`<html lang="${lang}"`);
    expect(html).toContain('content="index, follow"');
    expect(html).not.toMatch(/noindex|next-floods|<!--@|data-i18n/);
    expect(html.match(/<title>/g)).toHaveLength(1);
    expect(html.match(/googletagmanager/g)).toHaveLength(1);
    expect(html).toContain(`<link rel="canonical" href="${urlFor('floods', lang)}">`);
    for (const l of LANGS) expect(html).toContain(`<a href="${pathFor('floods', l)}" hreflang="${l}"`);
    for (const p of ['home', 'storms', 'trends', 'spot']) expect(html).toContain(`href="${pathFor(p, lang)}"`);
    expect(html).toMatch(new RegExp(`href="${pathFor('floods', lang)}" class="on"`));
    const files = [...html.matchAll(/(?:src|href)="(\/(?:flood|css)\/[^"?]+)/g)].map((m) => m[1]);
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const f of files) expect(fs.existsSync(path.join(PUBLIC, f)), f).toBe(true);
  });

  it.each(LANGS)('is in the menu of every page (%s)', (lang) => {
    for (const page of ['home', 'storms', 'floods', 'trends', 'spot']) {
      const nav = /<nav[\s\S]*?<\/nav>/.exec(renderPage(page, lang).html)[0];
      expect(nav, page).toContain(`href="${pathFor('floods', lang)}"`);
      expect(nav, page).toContain(translate(lang, 'h_nav_floods'));
    }
  });

  it('is in the sitemap in every language', () => {
    const xml = buildSitemap({});
    for (const lang of LANGS) expect(xml).toContain(`<loc>${urlFor('floods', lang)}</loc>`);
  });
});
