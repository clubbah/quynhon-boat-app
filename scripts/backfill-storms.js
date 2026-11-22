#!/usr/bin/env node
/**
 * Fill the storm history with past storms from the GDACS archive. Dry run by
 * default: it prints what it would add and writes nothing.
 *
 *   node scripts/backfill-storms.js --db vessels.db
 *   node scripts/backfill-storms.js --db vessels.db --apply --backup-dir=/opt/qnl-backups
 *
 * The app can stay running. It only writes to storm_log, in one short
 * transaction at the end, and it is safe to run again.
 *
 * What it does: reads the GDACS list of closed tropical cyclones from --from
 * (default 2016-01-01) to today, fetches the track of each one that may have
 * come near, and keeps those whose centre passed within --within km of Quy
 * Nhon (default 500), with the GDACS dates, alert level and maximum wind.
 * "May have come near" leaves out only storms that ended in another ocean
 * (see mightComeNear). --all checks the track of every storm instead, which
 * is slow and is there to verify that rule.
 *
 * It makes one request per year plus one per candidate storm, half a second
 * apart. Source: GDACS, the Global Disaster Alert and Coordination System (UN
 * and EU). Pages that show this data must name it.
 *
 * --apply takes a backup first (better-sqlite3 online backup) unless
 * --no-backup is given.
 */

import fs from 'fs';
import path from 'path';
import { createDb } from '../server/db.js';
import { archiveListUrl, mightComeNear, archiveStormRow, storeArchiveStorm } from '../server/storm-log.js';

// Accepts --key=value, --key value, and bare --flag.
const args = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  const eq = a.indexOf('=');
  if (eq > -1) args[a.slice(2, eq)] = a.slice(eq + 1);
  else if (argv[i + 1] && !argv[i + 1].startsWith('--')) args[a.slice(2)] = argv[++i];
  else args[a.slice(2)] = true;
}
const DB_FILE = args.db;
const APPLY = !!args.apply;
const FROM = String(args.from || '2016-01-01');
const WITHIN = Number(args.within || 500);
const ALL = !!args.all;
const BACKUP_DIR = args['backup-dir'] || path.dirname(path.resolve(DB_FILE || '.'));

if (!DB_FILE || !fs.existsSync(DB_FILE) || !/^\d{4}-\d{2}-\d{2}$/.test(FROM) || !(WITHIN > 0)) {
  console.error('Usage: node scripts/backfill-storms.js --db <vessels.db> [--apply] [--from YYYY-MM-DD] [--within KM] [--all] [--backup-dir DIR] [--no-backup]');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getJson(url) {
  const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(40000) });
  if (res.status === 204) return { features: [] }; // GDACS sends no body for an empty list
  if (!res.ok) throw new Error(`HTTP ${res.status} from GDACS`);
  return res.json();
}

console.log(`${APPLY ? 'APPLYING' : 'DRY RUN'} on ${DB_FILE}: storms from ${FROM} whose centre passed within ${WITHIN} km of Quy Nhon\n`);

// 1. The archive list, a year at a time (a page holds 100 at most). Each
// window runs two weeks past both ends of its year, so a storm that spans New
// Year is listed whichever of its dates GDACS filters on. Repeats are dropped.
const today = new Date().toISOString().slice(0, 10);
const firstYear = Number(FROM.slice(0, 4));
const entries = new Map();
for (let year = firstYear; year <= Number(today.slice(0, 4)); year++) {
  const from = year === firstYear ? FROM : `${year - 1}-12-15`;
  const to = `${year + 1}-01-15` < today ? `${year + 1}-01-15` : today;
  let inYear = 0;
  for (let page = 1; page <= 10; page++) {
    const features = (await getJson(archiveListUrl(from, to, page))).features || [];
    for (const f of features) {
      if (f.properties && Number.isInteger(f.properties.eventid) && f.geometry && f.geometry.type === 'Point') {
        if (!entries.has(f.properties.eventid)) inYear++;
        entries.set(f.properties.eventid, f);
      }
    }
    if (features.length < 100) break;
    await sleep(500);
  }
  console.log(`  ${year}: ${inYear} more cyclones listed worldwide`);
  await sleep(500);
}
const candidates = [...entries.values()].filter((f) => ALL || mightComeNear(f));
console.log(`\n${entries.size} cyclones in all, ${candidates.length} worth checking the track of.\n`);

// 2. Each candidate's track.
const rows = [];
let failed = 0;
for (const f of candidates) {
  const p = f.properties;
  try {
    const row = archiveStormRow(f, await getJson(p.url.geometry));
    if (row && row.nearest_km <= WITHIN) rows.push(row);
  } catch (err) {
    failed++;
    console.log(`  could not load the track of ${p.eventname} (${err.message})`);
  }
  await sleep(500);
}
rows.sort((a, b) => String(a.first_at).localeCompare(String(b.first_at)));
for (const r of rows) {
  console.log(`  ${String(r.first_at).slice(0, 10)} to ${String(r.last_at).slice(0, 10)}  ${String(r.name).padEnd(14)} `
    + `${String(r.nearest_km).padStart(4)} km  ${String(r.peak_wind_kmh ?? '?').padStart(3)} km/h  ${r.alertlevel || ''}`);
}
console.log(`\n${rows.length} storms passed within ${WITHIN} km.`
  + (failed ? ` ${failed} tracks could not be loaded: run this again later to pick them up.` : ''));

// 3. Write.
if (!APPLY) {
  console.log('\nDry run finished. Nothing was written. Add --apply to write.');
} else {
  const db = createDb(DB_FILE);
  db.pragma('busy_timeout = 10000');
  if (!args['no-backup']) {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    const file = path.join(BACKUP_DIR, `vessels-pre-storm-backfill-${stamp}.db`);
    // Copy everything after the first cycle in one go: the server keeps
    // writing, and a backup done in small steps starts over on every write.
    await db.backup(file, { progress: ({ totalPages }) => totalPages });
    console.log(`\nBackup written: ${file}`);
  }
  const counts = { added: 0, merged: 0 };
  // Writes only, with the write lock taken up front, so it waits its turn
  // behind the live server instead of failing part-way.
  db.transaction(() => { for (const r of rows) counts[storeArchiveStorm(db, r)]++; }).immediate();
  console.log(`\nDone. ${counts.added} storms added, ${counts.merged} merged into rows the live tracker already had.`);
  db.close();
}
