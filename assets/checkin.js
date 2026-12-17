/*
 * Host check-in (/checkin).
 *
 * The Google Sheet is the source of truth. This page reads and writes it
 * through the Apps Script web app in apps-script/Code.gs (URL in
 * site.checkin_api_url). Several hosts can use it at once: each change is
 * shown right away, saved in the background, and the list re-syncs every few
 * seconds.
 */
(() => {
  'use strict';

  const POLL_MS = 5000;
  const KEY_STORAGE = 'goodpicklin.checkin.passcode';

  const $ = (id) => document.getElementById(id);
  const root = $('checkin');
  const api = root.dataset.api;

  let passcode = storageGet(KEY_STORAGE);
  let state = { week: '', levels: [], tags: [], players: [] };
  // Everyone in Descriptions (name, level, notes, tags, signups, visits, last), for
  // looking up returning players in the Add dialog and showing no-shows. Loaded separately from the polled
  // state because it only changes when a week is finished.
  let roster = [];
  let filter = 'away';
  // Levels chosen from the level chips (any number); narrows the list on every
  // tab except Need level, where no one has a level.
  const levelFilter = new Set();
  // Key for the "No level" chip in levelFilter.
  const NO_LEVEL = '';
  let query = '';
  let editing = null;

  // Local changes not yet confirmed by the sheet, keyed "name|field". They are
  // laid over whatever the sheet returns so a slow save never flickers back.
  const pending = new Map();
  const queue = [];
  let sending = false;
  let writeGeneration = 0;
  let pollTimer = null;

  // Storage (per device; may be unavailable) ---------------------------------

  function storageGet(key) {
    try {
      return localStorage.getItem(key) || '';
    }
    catch {
      return '';
    }
  }

  function storageSet(key, value) {
    try {
      if (value) {
        localStorage.setItem(key, value);
      }
      else {
        localStorage.removeItem(key);
      }
    }
    catch {
      // Private mode and the like: the passcode just isn't remembered.
    }
  }

  // API -----------------------------------------------------------------------

  class ApiError extends Error {}

  async function parse(response) {
    let data;
    try {
      data = await response.json();
    }
    catch {
      throw new Error('Bad response from the sheet');
    }
    if (!data.ok) {
      throw new ApiError(data.error || 'Something went wrong');
    }
    return data;
  }

  async function apiGet(params = {}) {
    const url = new URL(api, location.href);
    url.searchParams.set('key', passcode);
    Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
    return parse(await fetch(url, { cache: 'no-store' }));
  }

  async function apiPost(body) {
    // text/plain keeps this a "simple" request: Apps Script can't answer the
    // CORS preflight that application/json would trigger.
    return parse(await fetch(api, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ ...body, key: passcode }),
    }));
  }

  function isAuthError(err) {
    return err instanceof ApiError && /passcode/i.test(err.message);
  }

  // Status and messages --------------------------------------------------------

  function setStatus(text, kind = '') {
    const el = $('checkin-status');
    el.textContent = text;
    el.dataset.kind = kind;
  }

  let toastTimer = null;
  function toast(text, kind = '') {
    const el = $('checkin-toast');
    el.textContent = text;
    el.dataset.kind = kind;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, kind === 'error' ? 8000 : 4000);
  }

  function showLogin(message = '') {
    stopPolling();
    $('checkin-boot').hidden = true;
    $('checkin-app').hidden = true;
    $('checkin-login').hidden = false;
    const error = $('checkin-login-error');
    error.textContent = message;
    error.hidden = !message;
    $('checkin-passcode').focus();
  }

  function signOut(message = '') {
    passcode = '';
    storageSet(KEY_STORAGE, '');
    showLogin(message);
  }

  // Sync -------------------------------------------------------------------------

  const pendingKey = (name, field) => name.trim().toLowerCase() + '|' + field;

  function applyState(data) {
    state = {
      week: data.week,
      levels: data.levels || [],
      // An older Code.gs sends no tags; then the Tags picker stays hidden.
      tags: data.tags || [],
      players: (data.players || []).map(player => {
        const merged = { ...player, tags: player.tags || [] };
        for (const field of ['here', 'level', 'notes', 'flag', 'tags']) {
          const key = pendingKey(player.name, field);
          if (pending.has(key)) {
            merged[field] = pending.get(key);
          }
        }
        return merged;
      }),
    };
    render();
  }

  let lastSnapshot = '';

  function setRoster(data) {
    // An older Code.gs ignores ?roster=1; then there's simply no lookup.
    if (Array.isArray(data.roster)) {
      roster = data.roster;
    }
  }

  async function loadRoster() {
    try {
      setRoster(await apiGet({ roster: 1 }));
    }
    catch {
      // Keep what we had; the lookup is a convenience.
    }
  }

  async function refresh() {
    const generation = writeGeneration;
    try {
      const data = await apiGet();
      // A save finished (or is still going) since this read started, so the
      // read may be stale. The next poll will catch up.
      if (generation !== writeGeneration || sending) {
        return;
      }
      const snapshot = JSON.stringify(data);
      if (snapshot !== lastSnapshot) {
        lastSnapshot = snapshot;
        applyState(data);
      }
      if (!queue.length) {
        setStatus('Up to date', 'ok');
      }
    }
    catch (err) {
      if (isAuthError(err)) {
        signOut(err.message);
        return;
      }
      setStatus('Offline, retrying…', 'error');
    }
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        refresh();
      }
    }, POLL_MS);
  }

  function stopPolling() {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && passcode && pollTimer) {
      refresh();
    }
  });

  /**
   * Saves changes one at a time, in order. Network failures are retried;
   * errors from the sheet (e.g. a player was renamed) are shown and dropped.
   */
  function enqueue(op) {
    queue.push(op);
    send();
    return new Promise((resolve, reject) => {
      op.resolve = resolve;
      op.reject = reject;
    });
  }

  async function send() {
    if (sending) {
      return;
    }
    sending = true;
    let delay = 1000;
    while (queue.length) {
      const op = queue[0];
      setStatus('Saving…', 'busy');
      try {
        const result = await apiPost(op.body);
        queue.shift();
        writeGeneration++;
        if (op.pendingKey && pending.get(op.pendingKey) === op.value) {
          pending.delete(op.pendingKey);
        }
        delay = 1000;
        op.resolve(result);
      }
      catch (err) {
        if (err instanceof ApiError) {
          queue.shift();
          writeGeneration++;
          if (op.pendingKey && pending.get(op.pendingKey) === op.value) {
            pending.delete(op.pendingKey);
          }
          op.reject(err);
          if (isAuthError(err)) {
            queue.length = 0;
            sending = false;
            signOut(err.message);
            return;
          }
          toast(err.message, 'error');
          continue;
        }
        setStatus('Offline, retrying…', 'error');
        await new Promise(r => setTimeout(r, delay));
        delay = Math.min(delay * 2, 15000);
      }
    }
    sending = false;
    setStatus('Saved', 'ok');
    // Always redraw from the sheet after saving, even if it looks unchanged.
    lastSnapshot = '';
    refresh();
  }

  function change(player, field, value) {
    const key = pendingKey(player.name, field);
    pending.set(key, value);
    player[field] = value;
    render();
    enqueue({
      body: { action: field, week: state.week, row: player.row, name: player.name, value },
      pendingKey: key,
      value,
    }).catch(() => {});
  }

  // Rendering ----------------------------------------------------------------------

  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });

  // Checked in but no level yet: they're off taking the quiz.
  function needsLevel(player) {
    return player.here && !player.level;
  }

  const FILTERS = {
    all: () => true,
    away: p => !p.here,
    here: p => p.here,
    unleveled: needsLevel,
  };

  const EMPTY_TEXT = {
    all: 'No one to show.',
    away: 'Everyone is here.',
    here: 'No one is checked in yet.',
    unleveled: 'Everyone checked in has a level.',
  };

  function isNew(player) {
    // Players just added from the roster carry a visit count until the sheet
    // fills in their History.
    if (typeof player.visits === 'number') {
      return player.visits === 0;
    }
    // History lists past session dates; no dates means a first visit.
    return !/\d/.test(player.history || '');
  }

  function visits(player) {
    if (typeof player.visits === 'number') {
      return player.visits;
    }
    return isNew(player) ? 0 : player.history.split(',').filter(s => /\d/.test(s)).length;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
      node.className = className;
    }
    if (text !== undefined) {
      node.textContent = text;
    }
    return node;
  }

  function render() {
    $('checkin-week').textContent = state.week ? `Check-in · ${state.week}` : 'Check-in';

    const here = state.players.filter(p => p.here);
    $('checkin-counts').textContent = `${here.length} here of ${state.players.length}`;

    // Chips count players per level within the current tab, and filter the
    // list when tapped. Levels typed in the sheet that aren't in the dropdown
    // are added at the end, then a "No level" chip for players without one
    // (on Not here: who'll need the quiz). No chips on Need level: no one
    // there has a level.
    const inTab = state.players.filter(FILTERS[filter]);
    const counts = new Map();
    inTab.forEach(p => {
      const level = p.level || NO_LEVEL;
      counts.set(level, (counts.get(level) || 0) + 1);
    });
    const useLevels = filter !== 'unleveled';
    const chipLevels = !useLevels ? [] : [...state.levels, ...[...counts.keys()].filter(l => l !== NO_LEVEL && !state.levels.includes(l)), NO_LEVEL]
      // Keep selected chips even at zero, so they can be switched off.
      .filter(level => counts.get(level) || levelFilter.has(level));
    $('checkin-levels').replaceChildren(...chipLevels.map(level => {
      const button = el('button', 'checkin-level-chip' + (level === NO_LEVEL ? ' checkin-level-chip--none' : ''));
      button.type = 'button';
      button.dataset.level = level;
      button.setAttribute('aria-pressed', String(levelFilter.has(level)));
      button.append(el('span', 'checkin-levels-name', level === NO_LEVEL ? 'No level' : level), el('span', 'checkin-levels-count', String(counts.get(level) || 0)));
      const item = el('li');
      item.append(button);
      return item;
    }));

    const unleveled = state.players.filter(needsLevel).length;
    const badge = $('checkin-unleveled-count');
    badge.textContent = String(unleveled);
    badge.hidden = unleveled === 0;

    const q = query.trim().toLowerCase();
    const levelsOn = useLevels && levelFilter.size > 0;
    const shown = inTab
      .filter(p => !levelsOn || levelFilter.has(p.level || NO_LEVEL))
      .filter(p => !q || p.name.toLowerCase().includes(q))
      .sort(byName);

    const list = $('checkin-list');
    list.replaceChildren(...shown.map(renderPlayer));

    const empty = $('checkin-empty');
    const emptyAdd = $('checkin-empty-add');
    empty.hidden = shown.length > 0;
    emptyAdd.hidden = true;
    if (!shown.length) {
      let text;
      if (q && !state.players.some(p => p.name.toLowerCase().includes(q))) {
        text = `No one matches “${query.trim()}”.`;
        emptyAdd.textContent = `Add “${query.trim()}”`;
        emptyAdd.hidden = false;
      }
      else if (q) {
        text = `No one matching “${query.trim()}” in this view.`;
      }
      else if (levelsOn) {
        const labels = [...levelFilter].map(l => l === NO_LEVEL ? 'no level' : l);
        text = levelFilter.size === 1 && levelFilter.has(NO_LEVEL)
          ? 'No one without a level in this view.'
          : `No one at ${labels.join(' or ')} in this view.`;
      }
      else if (!state.players.length) {
        text = 'No players yet. Paste sign-ups under Host tools.';
      }
      else {
        text = EMPTY_TEXT[filter];
      }
      $('checkin-empty-text').textContent = text;
    }
  }

  function renderPlayer(player) {
    const item = el('li', 'player' + (player.here ? ' is-here' : ''));
    item.dataset.name = player.name;

    const toggle = el('button', 'player-toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-pressed', String(player.here));
    toggle.dataset.action = 'toggle';
    const text = el('span', 'player-text');
    text.append(el('span', 'player-name', player.name));
    const metaBits = [];
    if (player.flag) {
      metaBits.push('🚩');
    }
    if (isNew(player)) {
      metaBits.push('New');
    }
    else {
      const n = visits(player);
      metaBits.push(`${n} visit${n === 1 ? '' : 's'}`);
    }
    // Notes are only shown in the player dialog; tags are short enough for the list.
    const meta = el('span', 'player-meta');
    meta.append(el('span', 'player-meta-text' + (isNew(player) ? ' is-new' : ''), metaBits.join(' · ')));
    (player.tags || []).forEach(tag => {
      const pill = el('span', 'player-tag', tag);
      pill.dataset.tag = tag;
      meta.append(pill);
    });
    text.append(meta);
    toggle.append(el('span', 'player-check'), text);

    const level = el('button', 'player-level' + (player.level ? '' : ' is-unset'), player.level || 'Set level');
    level.type = 'button';
    level.dataset.action = 'edit';
    level.setAttribute('aria-label', `${player.level || 'No level'}. Edit ${player.name}`);

    item.append(toggle, level);
    return item;
  }

  function findPlayer(name) {
    return state.players.find(p => p.name === name);
  }

  // Level pickers ----------------------------------------------------------------------

  /**
   * Radio buttons for the levels. With `withNone`, a last "No level" option
   * (value '') lets a host clear a level set by mistake.
   */
  function renderPicker(container, groupName, selected, withNone = false) {
    const options = withNone ? [...state.levels, ''] : state.levels;
    container.replaceChildren(...options.map((level, i) => {
      const id = `${groupName}-${i}`;
      const wrap = el('div', 'checkin-level-option' + (level ? '' : ' checkin-level-option--none'));
      const input = el('input');
      input.type = 'radio';
      input.name = groupName;
      input.id = id;
      input.value = level;
      input.checked = level === selected;
      const label = el('label', '', level || 'No level');
      label.htmlFor = id;
      wrap.append(input, label);
      return wrap;
    }));
  }

  /** Toggle chips for the tags: the usual ones plus any others the player has. */
  function renderTagPicker(container, groupName, selected) {
    const options = [...state.tags, ...selected.filter(t => !state.tags.includes(t))];
    container.replaceChildren(...options.map((tag, i) => {
      const id = `${groupName}-${i}`;
      const wrap = el('div', 'checkin-tag-option');
      wrap.dataset.tag = tag;
      const input = el('input');
      input.type = 'checkbox';
      input.id = id;
      input.value = tag;
      input.checked = selected.includes(tag);
      const label = el('label', '', tag);
      label.htmlFor = id;
      wrap.append(input, label);
      return wrap;
    }));
  }

  function pickedTags(container) {
    return [...container.querySelectorAll('input:checked')].map(input => input.value);
  }

  const sameTags = (a, b) => a.length === b.length && a.every((t, i) => t === b[i]);

  function pickedLevel(container) {
    const checked = container.querySelector('input:checked');
    // null: nothing picked (e.g. a level typed in the sheet that isn't an option).
    return checked ? checked.value : null;
  }

  // Dialogs ------------------------------------------------------------------------------

  function confirmDialog(text) {
    const dialog = $('checkin-confirm');
    $('checkin-confirm-text').textContent = text;
    dialog.returnValue = '';
    dialog.showModal();
    return new Promise(resolve => {
      dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true });
    });
  }

  function openPlayer(player) {
    editing = player.name;
    $('checkin-player-name').textContent = player.name;
    const history = isNew(player) ? 'First visit' : `Previous sessions: ${player.history}`;
    const entry = roster.find(e => sameName(e.name, player.name));
    const missed = entry ? noShows(entry) : 0;
    $('checkin-player-history').textContent = missed
      ? `${history} · ${missed} no-show${missed === 1 ? '' : 's'} (${entry.visits} of ${entry.signups} sign-ups)`
      : history;
    renderPicker($('checkin-player-levels'), 'player-level', player.level || '', true);
    renderTagPicker($('checkin-player-tags'), 'player-tag', player.tags || []);
    $('checkin-player-tags-set').hidden = !state.tags.length;
    $('checkin-player-notes').value = player.notes || '';
    $('checkin-player-flag').checked = player.flag === true;
    const dialog = $('checkin-player');
    dialog.returnValue = '';
    dialog.showModal();
  }

  $('checkin-player').addEventListener('close', () => {
    const dialog = $('checkin-player');
    const player = editing && findPlayer(editing);
    editing = null;
    if (dialog.returnValue !== 'save' || !player) {
      return;
    }
    const level = pickedLevel($('checkin-player-levels'));
    const notes = $('checkin-player-notes').value.trim();
    if (level !== null && level !== (player.level || '')) {
      change(player, 'level', level);
    }
    if (notes !== (player.notes || '')) {
      change(player, 'notes', notes);
    }
    if (state.tags.length) {
      const tags = pickedTags($('checkin-player-tags'));
      if (!sameTags(tags, player.tags || [])) {
        change(player, 'tags', tags);
      }
    }
    const flag = $('checkin-player-flag').checked;
    if (flag !== (player.flag === true)) {
      change(player, 'flag', flag);
    }
  });

  $('checkin-player-remove').addEventListener('click', async () => {
    const player = editing && findPlayer(editing);
    $('checkin-player').close('cancel');
    if (!player) {
      return;
    }
    if (!player.row) {
      toast('Still saving this player. Try again in a moment.');
      return;
    }
    const warning = player.here ? ` They’re checked in, so they won’t be recorded as attending.` : '';
    if (!await confirmDialog(`Remove ${player.name} from ${state.week}? Use this when someone drops; they won’t count as a no-show.${warning}`)) {
      return;
    }
    removeLocally([player.name]);
    enqueue({ body: { action: 'remove', week: state.week, row: player.row, name: player.name } })
      .then(() => toast(`Removed ${player.name}.`, 'ok'))
      .catch(() => {});
  });

  /** Drops players from the list right away; the next sync confirms. */
  function removeLocally(names) {
    state.players = state.players.filter(p => !names.some(n => sameName(n, p.name)));
    render();
  }

  // Cancel buttons are type="button" so Enter in a text field submits (saves).
  root.querySelectorAll('dialog [data-close]').forEach(button => {
    button.addEventListener('click', () => button.closest('dialog').close('cancel'));
  });

  // Picking a level is the common case: save it straight away.
  $('checkin-player-levels').addEventListener('change', () => {
    $('checkin-player').close('save');
  });

  // Add a player (with returning-player lookup) -------------------------------------------

  const fold = (text) => String(text).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
  const sameName = (a, b) => fold(a) === fold(b);

  // The roster entry picked (or typed exactly) in the Add dialog, if any.
  let newKnown = null;
  let newChangingLevel = false;

  /**
   * How well a name matches what was typed: 0 starts with it, 1 a word starts
   * with it, 2 every typed word starts a word ("jo sm" for John Smith),
   * 3 contains it, or -1 for no match.
   */
  function matchScore(name, q) {
    const n = fold(name);
    if (n.startsWith(q)) {
      return 0;
    }
    const words = n.split(/[\s'’.-]+/);
    if (words.some(w => w.startsWith(q))) {
      return 1;
    }
    const parts = q.split(/\s+/);
    if (parts.length > 1 && parts.every(part => words.some(w => w.startsWith(part)))) {
      return 2;
    }
    return n.includes(q) ? 3 : -1;
  }

  function prettyDate(ymd) {
    if (!ymd) {
      return '';
    }
    return new Date(ymd + 'T12:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: ymd.slice(0, 4) === String(new Date().getFullYear()) ? undefined : 'numeric' });
  }

  /** Sessions signed up for but not attended (0 with an older Code.gs). */
  function noShows(entry) {
    return typeof entry.signups === 'number' ? Math.max(entry.signups - entry.visits, 0) : 0;
  }

  function noShowText(entry) {
    const n = noShows(entry);
    return n ? `${n} no-show${n === 1 ? '' : 's'}` : '';
  }

  function rosterMeta(entry) {
    const bits = [entry.level || 'No level'];
    if (entry.visits) {
      bits.push(`${entry.visits} visit${entry.visits === 1 ? '' : 's'}`);
    }
    if (noShowText(entry)) {
      bits.push(noShowText(entry));
    }
    if (entry.last) {
      bits.push(`last ${prettyDate(entry.last)}`);
    }
    return bits.join(' · ');
  }

  function renderNew() {
    const typed = $('checkin-new-name').value;
    const q = fold(typed);

    newKnown = q ? roster.find(entry => sameName(entry.name, typed)) || null : null;
    const onList = q ? state.players.find(p => sameName(p.name, typed)) : null;

    // Suggestions: this week's players first (so no one is added twice), then
    // returning players. The exact match is shown below instead.
    const MAX = 6;
    let matches = [];
    if (q) {
      const scored = [];
      state.players.forEach(p => {
        const score = matchScore(p.name, q);
        if (score >= 0) {
          scored.push({ kind: 'list', player: p, name: p.name, score });
        }
      });
      roster.forEach(entry => {
        if (state.players.some(p => sameName(p.name, entry.name))) {
          return;
        }
        if (newKnown && entry === newKnown) {
          return;
        }
        const score = matchScore(entry.name, q);
        if (score >= 0) {
          scored.push({ kind: 'roster', entry, name: entry.name, score });
        }
      });
      matches = scored
        .sort((a, b) => a.score - b.score
          || (a.kind === b.kind ? 0 : a.kind === 'list' ? -1 : 1)
          || (b.entry?.visits || 0) - (a.entry?.visits || 0)
          || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
        .slice(0, MAX);
    }

    const list = $('checkin-new-matches');
    list.replaceChildren(...matches.map(m => {
      const button = el('button', 'checkin-match' + (m.kind === 'list' ? ' is-on-list' : ''));
      button.type = 'button';
      button.dataset.kind = m.kind;
      button.dataset.name = m.name;
      const meta = m.kind === 'list'
        ? `Already on ${state.week} · ${m.player.here ? 'here' : 'not here'}${m.player.level ? ' · ' + m.player.level : ''}`
        : rosterMeta(m.entry);
      button.append(el('span', 'checkin-match-name', m.name), el('span', 'checkin-match-meta', meta));
      const item = el('li');
      item.append(button);
      return item;
    }));
    list.hidden = matches.length === 0;

    const hint = $('checkin-new-hint');
    if (onList) {
      hint.textContent = `${onList.name} is already on ${state.week}. Tap them below to check in.`;
    }
    else if (newKnown) {
      hint.textContent = '';
    }
    else if (q && roster.length) {
      hint.textContent = matches.length
        ? 'Tap a returning player, or keep typing to add someone new.'
        : 'New player: not seen at a past session.';
    }
    else {
      hint.textContent = roster.length ? 'Start typing to look up returning players.' : '';
    }
    hint.hidden = !hint.textContent;

    const known = $('checkin-new-known');
    known.hidden = !newKnown || !!onList;
    if (newKnown) {
      const bits = [];
      if (newKnown.visits) {
        bits.push(`${newKnown.visits} visit${newKnown.visits === 1 ? '' : 's'}`);
      }
      if (noShowText(newKnown)) {
        bits.push(noShowText(newKnown));
      }
      if (newKnown.last) {
        bits.push(`last ${prettyDate(newKnown.last)}`);
      }
      if (newKnown.tags && newKnown.tags.length) {
        bits.push(newKnown.tags.join(', '));
      }
      if (newKnown.notes) {
        bits.push(newKnown.notes);
      }
      $('checkin-new-known-meta').textContent = bits.join(' · ');
      $('checkin-new-known-meta').hidden = !bits.length;
      $('checkin-new-known-level').textContent = newKnown.level || 'none yet';
    }
    else {
      newChangingLevel = false;
    }

    // Returning players keep their saved level unless the host asks to change it.
    const showPicker = !newKnown || newChangingLevel;
    $('checkin-new-level-set').hidden = !showPicker;
    $('checkin-new-level-note').hidden = !(newKnown && newKnown.level);
    const changeButton = $('checkin-new-change');
    changeButton.textContent = newKnown && !newKnown.level ? 'Set level' : 'Change level';
    changeButton.hidden = newChangingLevel;
    changeButton.setAttribute('aria-expanded', String(newChangingLevel));

    $('checkin-new-title').textContent = newKnown && !onList ? 'Add a returning player' : 'Add a player';
  }

  function openNew() {
    $('checkin-new-name').value = query.trim();
    $('checkin-new-here').checked = true;
    newKnown = null;
    newChangingLevel = false;
    renderPicker($('checkin-new-levels'), 'new-level', '');
    renderNew();
    const dialog = $('checkin-new');
    dialog.returnValue = '';
    dialog.showModal();
    $('checkin-new-name').focus();
    // Pick up first-timers from a week finished on another phone.
    loadRoster().then(() => {
      if (dialog.open) {
        renderNew();
      }
    });
  }

  $('checkin-new-name').addEventListener('input', () => {
    const before = newKnown;
    renderNew();
    if (newKnown !== before) {
      newChangingLevel = false;
      renderPicker($('checkin-new-levels'), 'new-level', '');
      renderNew();
    }
  });

  $('checkin-new-change').addEventListener('click', () => {
    newChangingLevel = true;
    // Start from the saved level so it's clear what's being changed.
    renderPicker($('checkin-new-levels'), 'new-level', newKnown ? newKnown.level : '');
    renderNew();
  });

  /** Checks in someone already on this week, from the Add dialog. */
  function checkInExisting(player) {
    const wantHere = $('checkin-new-here').checked;
    if (!player.row) {
      toast(`${player.name} is still being saved. Try again in a moment.`);
    }
    else if (player.here) {
      toast(`${player.name} is already checked in.`);
    }
    else if (wantHere) {
      change(player, 'here', true);
      toast(player.level
        ? `${player.name} is checked in (${player.level}).`
        : `${player.name} is checked in. Send them to the quiz, then find them under Need level.`, 'ok');
    }
    else {
      toast(`${player.name} is already on the list.`);
    }
    query = '';
    $('checkin-search').value = '';
    render();
  }

  $('checkin-new-matches').addEventListener('click', (e) => {
    const button = e.target.closest('button[data-name]');
    if (!button) {
      return;
    }
    const name = button.dataset.name;
    if (button.dataset.kind === 'list') {
      const player = findPlayer(name);
      $('checkin-new').close('cancel');
      if (player) {
        checkInExisting(player);
      }
      return;
    }
    $('checkin-new-name').value = name;
    newChangingLevel = false;
    renderPicker($('checkin-new-levels'), 'new-level', '');
    renderNew();
    // Keep the keyboard out of the way of the Add button.
    $('checkin-new-name').blur();
  });

  $('checkin-new').addEventListener('close', () => {
    const dialog = $('checkin-new');
    const typed = $('checkin-new-name').value.replace(/\s+/g, ' ').trim();
    if (dialog.returnValue !== 'save' || !typed) {
      return;
    }
    const existing = state.players.find(p => sameName(p.name, typed));
    if (existing) {
      checkInExisting(existing);
      return;
    }
    const known = roster.find(entry => sameName(entry.name, typed)) || null;
    // Use the spelling already in the sheet so lookups keep working.
    const name = known ? known.name : typed;
    let level = $('checkin-new-level-set').hidden ? '' : pickedLevel($('checkin-new-levels')) || '';
    // An unchanged level is left to the sheet's lookup, so Descriptions stays
    // the only place it's stored.
    if (known && level === known.level) {
      level = '';
    }
    const here = $('checkin-new-here').checked;
    // Show them right away; the next sync fills in the row number.
    state.players.push(known
      ? { row: 0, name, here, level: level || known.level, notes: known.notes, tags: known.tags || [], history: '', visits: known.visits }
      : { row: 0, name, here, level, notes: '', tags: [], history: '', visits: 0 });
    query = '';
    $('checkin-search').value = '';
    render();
    if (known) {
      toast(level
        ? `Added ${name} with level changed to ${level}.`
        : `Added ${name}${known.level ? ` (${known.level})` : ''}.`, 'ok');
    }
    enqueue({ body: { action: 'add', week: state.week, name, level, here } })
      .then(result => {
        if (!result.added.length) {
          toast(`${name} was already on the list.`);
        }
      })
      .catch(() => {});
  });

  // Events ---------------------------------------------------------------------------------

  $('checkin-list').addEventListener('click', (e) => {
    const button = e.target.closest('button[data-action]');
    if (!button) {
      return;
    }
    const player = findPlayer(button.closest('.player').dataset.name);
    if (!player) {
      return;
    }
    if (!player.row) {
      toast('Still saving this player. Try again in a moment.');
      return;
    }
    if (button.dataset.action === 'toggle') {
      const nowHere = !player.here;
      change(player, 'here', nowHere);
      if (nowHere) {
        toast(player.level
          ? `${player.name} is checked in (${player.level}).`
          : `${player.name} is checked in. Send them to the quiz, then find them under Need level.`, 'ok');
        // At the check-in desk you search, tap, then move to the next arrival.
        if (query) {
          query = '';
          $('checkin-search').value = '';
          render();
        }
      }
    }
    else {
      openPlayer(player);
    }
  });

  $('checkin-search').addEventListener('input', (e) => {
    query = e.target.value;
    render();
  });

  function setFilter(name) {
    filter = name;
    document.querySelectorAll('.checkin-filter button').forEach(b => {
      b.setAttribute('aria-pressed', String(b.dataset.filter === filter));
    });
    render();
  }

  document.querySelectorAll('.checkin-filter button').forEach(button => {
    button.addEventListener('click', () => setFilter(button.dataset.filter));
  });

  $('checkin-levels').addEventListener('click', (e) => {
    const chip = e.target.closest('button[data-level]');
    if (!chip) {
      return;
    }
    const level = chip.dataset.level;
    if (levelFilter.has(level)) {
      levelFilter.delete(level);
    }
    else {
      levelFilter.add(level);
    }
    render();
  });

  $('checkin-add').addEventListener('click', openNew);
  $('checkin-empty-add').addEventListener('click', openNew);

  function listNames(names) {
    const MAX = 12;
    const shown = names.slice(0, MAX).join(', ');
    return names.length > MAX ? `${shown} and ${names.length - MAX} more` : shown;
  }

  // Replace the list: paste the whole Ballers list; missing names are added,
  // names not on it removed (unless checked in). Shows the changes first.
  $('checkin-import-go').addEventListener('click', async () => {
    const pasted = $('checkin-import').value.split('\n').map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const names = pasted.filter((name, i) => pasted.findIndex(n => sameName(n, name)) === i);
    if (!names.length) {
      toast('Paste the full sign-up list first.');
      return;
    }
    const toAdd = names.filter(n => !state.players.some(p => sameName(p.name, n)));
    const notListed = state.players.filter(p => !names.some(n => sameName(n, p.name)));
    const toRemove = notListed.filter(p => !p.here).map(p => p.name).sort();
    const keep = notListed.filter(p => p.here).map(p => p.name).sort();
    if (!toAdd.length && !toRemove.length) {
      toast(`${state.week} already matches the list (${names.length} names).`, 'ok');
      $('checkin-import').value = '';
      return;
    }
    const lines = [`Update ${state.week} to match the ${names.length} pasted names?`];
    if (toAdd.length) {
      lines.push('', `Add ${toAdd.length}: ${listNames(toAdd)}`);
    }
    if (toRemove.length) {
      lines.push('', `Remove ${toRemove.length}: ${listNames(toRemove)}`);
    }
    if (keep.length) {
      lines.push('', `Keep (checked in): ${listNames(keep)}`);
    }
    // Removing more than half the list usually means a partial paste.
    if (toRemove.length && toRemove.length > state.players.length / 2) {
      lines.push('', 'That removes most of the list. Is this the whole list?');
    }
    if (!await confirmDialog(lines.join('\n'))) {
      return;
    }
    const button = $('checkin-import-go');
    button.disabled = true;
    try {
      const result = await enqueue({ body: { action: 'replace', week: state.week, names } });
      $('checkin-import').value = '';
      const parts = [`Added ${result.added.length}`, `removed ${result.removed.length}`];
      if (result.keptHere && result.keptHere.length) {
        parts.push(`kept ${result.keptHere.length} checked in`);
      }
      toast(parts.join(', ') + '.', 'ok');
    }
    catch {
      // Already shown.
    }
    finally {
      button.disabled = false;
    }
  });

  $('checkin-new-week').addEventListener('click', async () => {
    const current = state.week;
    const next = current.replace(/\d+$/, n => String(Number(n) + 1));
    if (!await confirmDialog(`Start ${next}? It copies ${current} with no names and nobody checked in, and adds a “${next} Signups” tab.`)) {
      return;
    }
    try {
      const data = await enqueue({ body: { action: 'newWeek', expectedWeek: current } });
      lastSnapshot = '';
      applyState(data);
      toast(`${data.week} is ready. Paste sign-ups to fill it.`, 'ok');
    }
    catch {
      // Already shown.
    }
  });

  /**
   * Asks for updated notes for every flagged player, saves them and clears the
   * flags. Resolves false if the host cancels.
   */
  function reviewFlagged(flagged) {
    const list = $('checkin-review-list');
    list.replaceChildren(...flagged.map((player, i) => {
      const wrap = el('div', 'checkin-review-item');
      const label = el('label');
      label.htmlFor = `checkin-review-${i}`;
      label.append(el('span', '', player.name), el('span', 'checkin-muted', player.level || 'No level'));
      const notes = el('textarea');
      notes.id = `checkin-review-${i}`;
      notes.rows = 2;
      notes.value = player.notes || '';
      notes.dataset.name = player.name;
      wrap.append(label, notes);
      return wrap;
    }));
    const dialog = $('checkin-review');
    dialog.returnValue = '';
    dialog.showModal();
    return new Promise(resolve => {
      dialog.addEventListener('close', () => {
        if (dialog.returnValue !== 'save') {
          resolve(false);
          return;
        }
        list.querySelectorAll('textarea').forEach(textarea => {
          const player = findPlayer(textarea.dataset.name);
          if (!player) {
            return;
          }
          const notes = textarea.value.trim();
          if (notes !== (player.notes || '')) {
            change(player, 'notes', notes);
          }
          change(player, 'flag', false);
        });
        resolve(true);
      }, { once: true });
    });
  }

  $('checkin-finish').addEventListener('click', async () => {
    const date = $('checkin-date').value;
    if (!date) {
      toast('Pick the session date first.');
      return;
    }
    const flagged = state.players.filter(p => p.flag).sort(byName);
    if (flagged.length && !await reviewFlagged(flagged)) {
      return;
    }
    const here = state.players.filter(p => p.here).length;
    const missed = state.players.length - here;
    const pretty = new Date(date + 'T12:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    if (!await confirmDialog(`Record ${state.week} on ${pretty}: ${here} attended, ${missed} no-show${missed === 1 ? '' : 's'}?`)) {
      return;
    }
    try {
      const r = await enqueue({ body: { action: 'finish', week: state.week, date } });
      const parts = [`Added ${r.appearancesAdded} to Appearances`];
      if (typeof r.noShows === 'number') {
        parts.push(`${r.noShows} no-show${r.noShows === 1 ? '' : 's'}`);
      }
      if (r.alreadyRecorded) {
        parts.push(`${r.alreadyRecorded} were already there`);
      }
      if (r.attendanceChanged) {
        parts.push(`${r.attendanceChanged} attendance fixes`);
      }
      parts.push(`${r.firstTimers.length} first-timers to Descriptions`);
      if (r.descriptionsUpdated) {
        parts.push(`${r.descriptionsUpdated} level/notes updates`);
      }
      toast(parts.join(', ') + '.', 'ok');
      loadRoster();
    }
    catch {
      // Already shown.
    }
  });

  $('checkin-signout').addEventListener('click', () => signOut());

  $('checkin-login').addEventListener('submit', async (e) => {
    e.preventDefault();
    passcode = $('checkin-passcode').value.trim();
    await start();
  });

  // Start --------------------------------------------------------------------------------------

  /**
   * Shows the Code.gs version (VERSION in Code.gs) and when this page was
   * published at the bottom of the page.
   */
  function showVersion(data) {
    const el = $('checkin-version');
    const bits = [];
    // An older Code.gs doesn't send one.
    if (data.version) {
      bits.push(`v${data.version}`);
    }
    if (BUILD) {
      const when = new Date(BUILD * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      bits.push(`page from ${when}`);
    }
    el.textContent = bits.join(' · ');
    el.hidden = !bits.length;
  }

  // New version banner -------------------------------------------------------------------------

  // When this copy of the page was built. A home-screen app can stay open for
  // days, so check now and then whether the site has been pushed since.
  const BUILD = Number(root.dataset.build) || 0;
  const UPDATE_CHECK_MS = 2 * 60 * 1000;
  let lastUpdateCheck = 0;

  async function checkForUpdate() {
    if (!BUILD || !$('checkin-update').hidden || Date.now() - lastUpdateCheck < 30000) {
      return;
    }
    lastUpdateCheck = Date.now();
    try {
      const response = await fetch(new URL('/checkin-build.json', location.href), { cache: 'no-store' });
      const data = await response.json();
      if (Number(data.build) > BUILD) {
        $('checkin-update').hidden = false;
      }
    }
    catch {
      // Offline or not published yet: try again later.
    }
  }

  $('checkin-update').addEventListener('click', () => {
    // Reloading now would drop changes that haven't reached the sheet.
    if (queue.length) {
      toast('Still saving. Try again in a moment.');
      return;
    }
    location.reload();
  });

  checkForUpdate();
  setInterval(() => {
    if (document.visibilityState === 'visible') {
      checkForUpdate();
    }
  }, UPDATE_CHECK_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      checkForUpdate();
    }
  });

  /** The most recent Saturday (today, if it is one), as YYYY-MM-DD. */
  function lastSaturday() {
    const d = new Date();
    d.setDate(d.getDate() - ((d.getDay() + 1) % 7));
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  async function start() {
    if (!passcode) {
      showLogin();
      return;
    }
    $('checkin-boot').hidden = false;
    $('checkin-boot').textContent = 'Loading…';
    try {
      const { roster: initialRoster, ...data } = await apiGet({ roster: 1 });
      storageSet(KEY_STORAGE, passcode);
      setRoster({ roster: initialRoster });
      lastSnapshot = JSON.stringify(data);
      applyState(data);
      $('checkin-boot').hidden = true;
      $('checkin-login').hidden = true;
      $('checkin-app').hidden = false;
      $('checkin-date').value = lastSaturday();
      setStatus('Up to date', 'ok');
      startPolling();
      showVersion(data);
    }
    catch (err) {
      if (isAuthError(err)) {
        signOut(err.message);
      }
      else {
        showLogin(`Couldn’t reach the sheet (${err.message}). Check your connection and try again.`);
      }
    }
  }

  if (!api) {
    $('checkin-boot').textContent = 'Check-in isn’t set up yet: checkin_api_url is empty in _config.yml.';
    return;
  }
  start();
})();
