/*
 * "Sync from Ballers" bookmarklet (installed from Host tools on /checkin).
 *
 * The bookmark is a tiny loader that adds this script to whatever page is open,
 * with the check-in API URL in data-api. On the Ballers program page, while
 * logged in, it:
 *   1. finds the next session and fetches its players from Ballers' own API
 *      (the same request the old console snippet made; it needs the login),
 *   2. reads the latest week from Code.gs and shows what would change,
 *   3. after you confirm, sends the whole list as "replace" (adds missing
 *      players, removes drops unless checked in, logs both to W<n> Signups).
 * The passcode is asked for once and remembered on this browser.
 */
(async () => {
  'use strict';

  const KEY_STORAGE = 'goodpicklin.checkin.passcode';
  const script = document.currentScript || document.querySelector('script[data-goodpicklin-sync]');
  const api = script && script.dataset.api;
  const signupUrl = script && script.dataset.signup;

  if (window.__goodPicklinSyncRunning) {
    return;
  }
  window.__goodPicklinSyncRunning = true;

  try {
    if (!api) {
      alert('Good Picklin’ sync: this bookmark is out of date. Drag it from Host tools on goodpicklin.com/checkin again.');
      return;
    }
    if (location.hostname !== 'book.ballers-us.com') {
      if (/goodpicklin\.com$|localhost|127\.0\.0\.1/.test(location.hostname)) {
        alert('Drag this link to your bookmarks bar, then click the bookmark on the Ballers program page while logged in.');
        return;
      }
      if (signupUrl && confirm('Open the Good Picklin’ page on Ballers? Click the bookmark again once it loads.')) {
        location.href = signupUrl;
      }
      return;
    }

    // 1. The next session and its players, from Ballers.
    const lessonEl = document.querySelector('[data-lesson]');
    if (!lessonEl) {
      alert('Couldn’t find a session on this page. Make sure you’re logged in to Ballers and on the Good Picklin’ program page.');
      return;
    }
    const lessonId = lessonEl.dataset.lesson;
    const response = await fetch(`/api/public/clinics/lesson_players?lesson_id=${encodeURIComponent(lessonId)}`, { cache: 'no-store' });
    if (response.status === 401) {
      alert('Ballers says you’re not logged in. Log in and try again.');
      return;
    }
    if (!response.ok) {
      alert(`Ballers returned an error (${response.status}). Try reloading the page.`);
      return;
    }
    const data = await response.json();
    const names = (data.users || [])
      .map(u => String(u.name || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .reverse();
    const session = sessionLabel(lessonEl, lessonId);
    if (!names.length) {
      alert(`Ballers lists no players for ${session}. Nothing was changed.`);
      return;
    }

    // 2. The latest week on the sheet.
    let passcode = storageGet();
    if (!passcode) {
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
        alert('Wrong passcode. Click the bookmark again to re-enter it.');
      }
      else {
        alert(`Couldn’t reach the sheet: ${err.message}`);
      }
      return;
    }
    storageSet(passcode);

    const fold = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
    const same = (a, b) => fold(a) === fold(b);
    const players = state.players || [];
    const toAdd = names.filter(n => !players.some(p => same(p.name, n)));
    const notListed = players.filter(p => !names.some(n => same(n, p.name)));
    const toRemove = notListed.filter(p => !p.here).map(p => p.name).sort();
    const keep = notListed.filter(p => p.here).map(p => p.name).sort();

    if (!toAdd.length && !toRemove.length) {
      alert(`${state.week} already matches Ballers (${names.length} players for ${session}).`);
      return;
    }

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
    if (toRemove.length && toRemove.length > players.length / 2) {
      lines.push('', 'That removes most of the list. Is this the right session for this week?');
    }
    if (!confirm(lines.join('\n'))) {
      return;
    }

    // 3. Replace the list.
    const result = await apiPost({ action: 'replace', week: state.week, names, key: passcode });
    const parts = [`Added ${result.added.length}`, `removed ${result.removed.length}`];
    if (result.keptHere && result.keptHere.length) {
      parts.push(`kept ${result.keptHere.length} checked in`);
    }
    alert(`${state.week}: ${parts.join(', ')}.`);
  }
  catch (err) {
    alert(`Good Picklin’ sync failed: ${err.message}`);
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
