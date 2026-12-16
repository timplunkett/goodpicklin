/*
 * "Sync from Ballers" (installed from Host tools on /checkin as a bookmark, and
 * run on a schedule by scripts/ballers-sync.sh).
 *
 * A tiny loader adds this script to the open page, with the check-in API URL in
 * data-api. On the Ballers program page, while logged in, it:
 *   1. finds the next session and fetches its players from Ballers' own API
 *      (the same request the old console snippet made; it needs the login),
 *   2. reads the latest week from Code.gs and works out what would change,
 *   3. sends the whole list as "replace" (adds missing players, removes drops
 *      unless checked in, logs both to W<n> Signups).
 *
 * By hand (bookmark) it shows the changes and asks first. With data-auto="1"
 * (the scheduled script) it never asks: it skips anything that looks wrong and
 * writes the outcome to <html data-gp-sync-result>, where the script reads it,
 * as fields separated by \u001f: kind (changed, same, skipped or error), message,
 * and the time (ms) and summary of the week's last Signups entry, if known.
 * The passcode is asked for once by hand and remembered on this browser; the
 * automatic mode uses the remembered one.
 */
(async () => {
  'use strict';

  const KEY_STORAGE = 'goodpicklin.checkin.passcode';
  const script = document.currentScript || document.querySelector('script[data-goodpicklin-sync]');
  const api = script && script.dataset.api;
  const signupUrl = script && script.dataset.signup;
  const auto = !!(script && script.dataset.auto === '1');

  // Outcome for the scheduled script (DOM, so any script world can read it).
  const root = document.documentElement;
  delete root.dataset.gpSyncResult;
  // The week's last Signups entry, from Code.gs (1.5.0 and later).
  let lastSignup = null;
  let week = '';
  const done = (message) => {
    if (!auto) {
      alert(message);
      return;
    }
    const kind = /^Error:/.test(message) ? 'error'
      : /^Skipped:/.test(message) ? 'skipped'
        : /^No changes:/.test(message) ? 'same'
          : 'changed';
    let sheet = '';
    if (lastSignup) {
      sheet = lastSignup.total === null || lastSignup.total === undefined
        ? `${week}: someone dropped, ${lastSignup.active} on the list`
        : `${week}: ${lastSignup.total} signed up, ${lastSignup.active} on the list`;
    }
    root.dataset.gpSyncResult = [kind, message.split('\u001f').join(' '), lastSignup ? lastSignup.time : '', sheet].join('\u001f');
  };

  if (window.__goodPicklinSyncRunning) {
    if (auto) {
      root.dataset.gpSyncResult = 'Skipped: a sync is already running.';
    }
    return;
  }
  window.__goodPicklinSyncRunning = true;

  try {
    if (!api) {
      done('Error: this bookmark is out of date. Drag it from Host tools on goodpicklin.com/checkin again.');
      return;
    }
    if (location.hostname !== 'book.ballers-us.com') {
      if (auto) {
        done('Error: not on the Ballers page.');
      }
      else if (/goodpicklin\.com$|localhost|127\.0\.0\.1/.test(location.hostname)) {
        alert('Drag this link to your bookmarks bar, then click the bookmark on the Ballers program page while logged in.');
      }
      else if (signupUrl && confirm('Open the Good Picklin’ page on Ballers? Click the bookmark again once it loads.')) {
        location.href = signupUrl;
      }
      return;
    }

    // 1. The next session and its players, from Ballers.
    const lessonEl = document.querySelector('[data-lesson]');
    if (!lessonEl) {
      done('Error: no session found on the Ballers page. Are you logged in to Ballers?');
      return;
    }
    const lessonId = lessonEl.dataset.lesson;
    const session = sessionLabel(lessonEl, lessonId);
    if (auto && sessionIsOver(session)) {
      done(`Skipped: the next Ballers session (${session}) looks like it has already happened.`);
      return;
    }
    const response = await fetch(`/api/public/clinics/lesson_players?lesson_id=${encodeURIComponent(lessonId)}`, { cache: 'no-store' });
    if (response.status === 401) {
      done('Error: Ballers says you’re not logged in. Log in to Ballers in this browser.');
      return;
    }
    if (!response.ok) {
      done(`Error: Ballers returned ${response.status}.`);
      return;
    }
    const data = await response.json();
    const names = (data.users || [])
      .map(u => String(u.name || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .reverse();
    if (!names.length) {
      done(`Skipped: Ballers lists no players for ${session}.`);
      return;
    }

    // 2. The latest week on the sheet.
    let passcode = storageGet();
    if (!passcode) {
      if (auto) {
        done('Error: no saved passcode. Click the GP sync bookmark on the Ballers page once to enter it.');
        return;
      }
      passcode = (prompt('Good Picklin’ check-in passcode (remembered on this browser):') || '').trim();
      if (!passcode) {
        return;
      }
    }
    let state;
    try {
      state = await apiGet(passcode);
    }
    catch (err) {
      if (/passcode/i.test(err.message)) {
        storageSet('');
        done(auto
          ? 'Error: wrong passcode. Click the GP sync bookmark on the Ballers page to enter it again.'
          : 'Wrong passcode. Click the bookmark again to re-enter it.');
      }
      else {
        done(`Error: couldn’t reach the sheet: ${err.message}`);
      }
      return;
    }
    storageSet(passcode);
    week = state.week;
    lastSignup = state.lastSignup || null;

    const fold = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
    const same = (a, b) => fold(a) === fold(b);
    const players = state.players || [];
    const toAdd = names.filter(n => !players.some(p => same(p.name, n)));
    const notListed = players.filter(p => !names.some(n => same(n, p.name)));
    const toRemove = notListed.filter(p => !p.here).map(p => p.name).sort();
    const keep = notListed.filter(p => p.here).map(p => p.name).sort();
    const removesMost = toRemove.length > 0 && toRemove.length > players.length / 2;

    if (!toAdd.length && !toRemove.length) {
      done(`No changes: ${state.week} already matches Ballers (${names.length} players for ${session}).`);
      return;
    }
    if (auto) {
      // Once check-in has started, the week's list is the hosts' to manage:
      // after the session Ballers moves on to next week's players, and those
      // must not replace this week's before Finish week records no-shows.
      if (players.some(p => p.here)) {
        done(`Skipped: players are checked in on ${state.week}. Sync resumes after Start new week.`);
        return;
      }
      if (removesMost) {
        done(`Skipped: syncing ${session} would remove ${toRemove.length} of ${players.length} on ${state.week}. Check it by hand with the bookmark.`);
        return;
      }
    }
    else {
      const lines = [`Ballers ${session}: ${names.length} players`, `→ update ${state.week} on the sheet?`];
      if (toAdd.length) {
        lines.push('', `Add ${toAdd.length}: ${list(toAdd)}`);
      }
      if (toRemove.length) {
        lines.push('', `Remove ${toRemove.length}: ${list(toRemove)}`);
      }
      if (keep.length) {
        lines.push('', `Keep (checked in): ${list(keep)}`);
      }
      if (removesMost) {
        lines.push('', 'That removes most of the list. Is this the right session for this week?');
      }
      if (!confirm(lines.join('\n'))) {
        return;
      }
    }

    // 3. Replace the list.
    const result = await apiPost({ action: 'replace', week: state.week, names, key: passcode });
    const parts = [];
    if (result.added.length) {
      parts.push(`added ${result.added.join(', ')}`);
    }
    if (result.removed.length) {
      parts.push(`removed ${result.removed.join(', ')}`);
    }
    if (result.keptHere && result.keptHere.length) {
      parts.push(`kept ${result.keptHere.length} checked in`);
    }
    // Everyone on Ballers is now on the list, plus anyone kept for being checked in.
    const total = names.length + ((result.keptHere && result.keptHere.length) || 0);
    done(`${state.week} (${session}): ${parts.join('; ') || 'no changes'}. Now ${total} players.`);
  }
  catch (err) {
    done(`Error: sync failed: ${err.message}`);
  }
  finally {
    window.__goodPicklinSyncRunning = false;
    if (script && script.parentNode) {
      script.parentNode.removeChild(script);
    }
  }

  // Helpers --------------------------------------------------------------------

  function sessionLabel(el, id) {
    // The session's date, from the element or the nearest row around it.
    const pattern = /\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,? [A-Z][a-z]{2,8} \d{1,2}\b/;
    for (let node = el; node && node !== document.body; node = node.parentElement) {
      const match = (node.innerText || '').match(pattern);
      if (match) {
        return match[0];
      }
    }
    return `session ${id}`;
  }

  /**
   * True when a label like "Sat, Dec 19" is before today. No year is shown, so
   * it's taken to be the year that puts the date closest to today.
   */
  function sessionIsOver(label) {
    const match = label.match(/([A-Z][a-z]{2})[a-z]* (\d{1,2})$/);
    if (!match) {
      return false;
    }
    const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(match[1]);
    if (month < 0) {
      return false;
    }
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const year = today.getFullYear();
    const date = [year - 1, year, year + 1]
      .map(y => new Date(y, month, Number(match[2])))
      .sort((a, b) => Math.abs(a - today) - Math.abs(b - today))[0];
    return date < today;
  }

  function list(items) {
    const MAX = 15;
    const shown = items.slice(0, MAX).join(', ');
    return items.length > MAX ? `${shown} and ${items.length - MAX} more` : shown;
  }

  function storageGet() {
    try {
      return localStorage.getItem(KEY_STORAGE) || '';
    }
    catch {
      return '';
    }
  }

  function storageSet(value) {
    try {
      if (value) {
        localStorage.setItem(KEY_STORAGE, value);
      }
      else {
        localStorage.removeItem(KEY_STORAGE);
      }
    }
    catch {
      // Not remembered; it'll ask again next time.
    }
  }

  async function parse(res) {
    const body = await res.json();
    if (!body.ok) {
      throw new Error(body.error || 'Something went wrong');
    }
    return body;
  }

  async function apiGet(key) {
    const url = new URL(api);
    url.searchParams.set('key', key);
    url.searchParams.set('signups', '1');
    return parse(await fetch(url, { cache: 'no-store' }));
  }

  async function apiPost(body) {
    // text/plain avoids a CORS preflight, which Apps Script can't answer.
    return parse(await fetch(api, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
    }));
  }
})();
