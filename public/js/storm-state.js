/**
 * How old a storm reading is, and what a page may claim from it.
 *
 * Pure functions with no DOM and no imports, shared by the server render
 * (server/render.js), the storm page (storm.js) and the home banner (app.js),
 * so all three agree.
 *
 * The storm tracker keeps serving its last good reading while GDACS cannot
 * be reached. A reading is shown as current only while it is recent:
 *
 *   fresh    under 1 hour old     shown as before ("Updated 20:36")
 *   aging    1 to 3 hours old     same status, but with the date and the age
 *                                 ("Last checked 22 Nov, 14:36 (2 hr ago)")
 *   stale    3 hours or older     the page says it cannot check, and gives
 *                                 the old reading as history, not as now
 *
 * A reading's age normally counts from when the tracker last fetched it
 * (updatedAt). When the storm on the page has gone quiet, with no GDACS
 * advisory for two days, the snapshot carries quietSince and the age counts
 * from that advisory instead, so a storm that was a threat stays visible as
 * an old reading rather than vanishing or being shown as current.
 *   missing  no reading at all    the page says it cannot check
 *
 * Every function takes `t`, a (key) => string lookup in the page language.
 */

export const AGING_MS = 60 * 60 * 1000;
export const STALE_MS = 3 * 60 * 60 * 1000;

/** { state: 'fresh' | 'aging' | 'stale' | 'missing', ageMs, at } */
export function stormFreshness(snapshot, now = Date.now()) {
  let at = snapshot && snapshot.updatedAt ? Date.parse(snapshot.updatedAt) : NaN;
  if (!Number.isFinite(at)) return { state: 'missing', ageMs: null, at: null };
  // A storm GDACS has stopped updating: the reading is as old as its last
  // advisory, however recently the tracker fetched it.
  const quiet = snapshot.quietSince ? Date.parse(snapshot.quietSince) : NaN;
  if (Number.isFinite(quiet) && quiet < at) at = quiet;
  const ageMs = Math.max(0, now - at);
  const state = ageMs >= STALE_MS ? 'stale' : ageMs >= AGING_MS ? 'aging' : 'fresh';
  return { state, ageMs, at };
}

/** "25 min ago", "2 hr ago", "3 days ago" in the page language. */
export function agoText(ageMs, t) {
  const min = Math.floor(ageMs / 60000);
  if (min < 60) return t('storm_ago_min').replace('{n}', Math.max(1, min));
  const hr = Math.floor(min / 60);
  if (hr < 48) return t('storm_ago_hr').replace('{n}', hr);
  return t('storm_ago_day').replace('{n}', Math.floor(hr / 24));
}

export function stormLevel(snapshot) {
  return snapshot && snapshot.active ? ((snapshot.threat && snapshot.threat.level) || 'monitor') : 'none';
}

const STATUS = {
  warning: ['⚠️', 'storm_warning_title', 'storm_warning_desc'],
  watch: ['⚠️', 'storm_watch_title', 'storm_watch_desc'],
  monitor: ['🌀', 'storm_region_title', 'storm_region_desc'],
  none: ['✅', 'storm_clear_title', 'storm_clear_desc'],
};

/**
 * Everything the status box on the storm page shows.
 *
 * opts: { t, now, fmtClock(ms) -> "20:36", fmtWhen(ms) -> "22 Nov, 14:36" }
 * Returns { cls, icon, title, desc, age, showMeta, updated, live, nowLabel }:
 *   cls       the level ('none', 'monitor', 'watch', 'warning'), or 'unknown'
 *             when the page cannot vouch for the reading
 *   age       a line for inside the status box while the reading is aging
 *             (a warning that is two hours old has to say so next to itself)
 *   live      whether the page may still carry its "Live" label
 *   nowLabel  the map legend text for the storm marker: "Storm now", or
 *             "Last known position" once the reading is stale
 */
export function stormStatusView(snapshot, { t, now = Date.now(), fmtClock, fmtWhen }) {
  const fresh = stormFreshness(snapshot, now);
  if (fresh.state === 'missing') {
    return {
      cls: 'unknown', icon: '❔', title: t('storm_unknown_title'), desc: t('storm_unknown_none'),
      age: '', showMeta: false, updated: '', live: false, nowLabel: t('storm_leg_last'),
    };
  }

  const level = stormLevel(snapshot);
  const name = (snapshot.storm && snapshot.storm.name) || '';
  const [icon, titleKey, descKey] = STATUS[level] || STATUS.none;
  const title = t(titleKey).replace('{name}', name);
  const when = fmtWhen(fresh.at);
  const ago = agoText(fresh.ageMs, t);
  const checked = t('storm_checked_ago').replace('{when}', when).replace('{ago}', ago);

  if (fresh.state === 'stale') {
    return {
      cls: 'unknown',
      icon: '❔',
      title: t('storm_unknown_title'),
      // The old reading is given as what was true then, never as the status now.
      desc: t('storm_unknown_desc').replace('{when}', when).replace('{ago}', ago).replace('{last}', title),
      age: '',
      showMeta: false,
      updated: checked,
      live: false,
      nowLabel: t('storm_leg_last'),
    };
  }

  return {
    cls: level,
    icon,
    title,
    desc: t(descKey).replace('{name}', name),
    age: fresh.state === 'aging' ? checked : '',
    showMeta: !!(snapshot.active && snapshot.storm),
    updated: fresh.state === 'aging' ? checked : `${t('storm_updated')} ${fmtClock(fresh.at)}`,
    live: fresh.state === 'fresh',
    nowLabel: t('storm_leg_now'),
  };
}

/**
 * The freshness line of the home banner, and whether the banner may still
 * call itself live. opts: { t, now, fmtWhen }
 * Returns { live, stale, text }. When stale, the banner's "now" details (ETA,
 * "not heading here") must not be shown either.
 */
export function bannerFreshness(snapshot, { t, now = Date.now(), fmtWhen }) {
  const fresh = stormFreshness(snapshot, now);
  if (fresh.state === 'missing') return { live: false, stale: true, text: '' };
  if (fresh.state === 'stale') {
    return { live: false, stale: true, text: t('storm_banner_stale').replace('{when}', fmtWhen(fresh.at)) };
  }
  const min = Math.floor(fresh.ageMs / 60000);
  const text = min < 1 ? t('storm_banner_updated_now')
    : min < 60 ? t('storm_banner_updated').replace('{n}', min)
      : t('storm_banner_updated_hr').replace('{n}', Math.floor(min / 60));
  return { live: fresh.state === 'fresh', stale: false, text };
}
