import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { floodTestPage } from '../server/flood-test-page.js';
import { buildSitemap } from '../server/sitemap.js';
import { LANG_CODES } from '../public/js/i18n-data.js';

const PUBLIC = path.join(__dirname, '..', 'public');
const address = (lang) => (lang === 'en' ? '' : `/${lang}`) + '/next-floods';

describe('flood map test page', () => {
  it.each(LANG_CODES)('is complete, hidden and links to pages that exist (%s)', (lang) => {
    const html = fs.readFileSync(floodTestPage(address(lang)), 'utf8');
    expect(html).toContain(`<html lang="${lang}"`);
    expect(html).toContain('content="noindex, nofollow"');
    expect(html).not.toMatch(/<!--@/);
    for (const code of LANG_CODES) expect(html).toContain(`href="${address(code)}"`);
    expect(html).not.toMatch(/href="(?:\/\w\w)?\/floods"/);
    const files = [...html.matchAll(/(?:src|href)="(\/(?:flood|css)\/[^"?]+)/g)].map((m) => m[1]);
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const f of files) expect(fs.existsSync(path.join(PUBLIC, f)), f).toBe(true);
  });

  it('answers only its own addresses', () => {
    for (const p of ['/', '/floods', '/next-storms', '/fr/next-floods', '/next-floods/x', '/vi/']) expect(floodTestPage(p)).toBeNull();
  });

  it('is not in the sitemap', () => {
    expect(buildSitemap({})).not.toContain('flood');
  });
});
