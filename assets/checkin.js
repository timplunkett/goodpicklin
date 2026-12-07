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
  let state = { week: '', levels: [], players: [] };
  let filter = 'away';
  // Levels chosen from the level chips (any number); narrows the list on every
  // tab except Need level, where no one has a level.
  const levelFilter = new Set();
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

  async function apiGet() {
    const url = new URL(api, location.href);
    url.searchParams.set('key', passcode);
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
      players: (data.players || []).map(player => {
        const merged = { ...player };
        for (const field of ['here', 'level', 'notes', 'flag']) {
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
    // History lists past session dates; no dates means a first visit.
    return !/\d/.test(player.history || '');
  }

  function visits(player) {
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
    // are added at the end. No chips on Need level: no one there has a level.
    const inTab = state.players.filter(FILTERS[filter]);
    const counts = new Map();
    inTab.forEach(p => {
      if (p.level) {
        counts.set(p.level, (counts.get(p.level) || 0) + 1);
      }
    });
    const useLevels = filter !== 'unleveled';
    const chipLevels = !useLevels ? [] : [...state.levels, ...[...counts.keys()].filter(l => !state.levels.includes(l))]
      // Keep selected chips even at zero, so they can be switched off.
      .filter(level => counts.get(level) || levelFilter.has(level));
    $('checkin-levels').replaceChildren(...chipLevels.map(level => {
      const button = el('button', 'checkin-level-chip');
      button.type = 'button';
      button.dataset.level = level;
      button.setAttribute('aria-pressed', String(levelFilter.has(level)));
      button.append(el('span', 'checkin-levels-name', level), el('span', 'checkin-levels-count', String(counts.get(level) || 0)));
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
      .filter(p => !levelsOn || levelFilter.has(p.level))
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
        text = `No one at ${[...levelFilter].join(' or ')} in this view.`;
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
    if (player.notes) {
      metaBits.push(player.notes);
    }
    const meta = el('span', 'player-meta', metaBits.join(' · '));
    if (isNew(player)) {
      meta.classList.add('is-new');
    }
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
    $('checkin-player-history').textContent = isNew(player)
      ? 'First visit'
      : `Previous sessions: ${player.history}`;
    renderPicker($('checkin-player-levels'), 'player-level', player.level || '', true);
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
    const flag = $('checkin-player-flag').checked;
    if (flag !== (player.flag === true)) {
      change(player, 'flag', flag);
    }
  });

  // Cancel buttons are type="button" so Enter in a text field submits (saves).
  root.querySelectorAll('dialog [data-close]').forEach(button => {
    button.addEventListener('click', () => button.closest('dialog').close('cancel'));
  });

  // Picking a level is the common case: save it straight away.
  $('checkin-player-levels').addEventListener('change', () => {
    $('checkin-player').close('save');
  });

  function openNew() {
    $('checkin-new-name').value = query.trim();
    $('checkin-new-here').checked = true;
    renderPicker($('checkin-new-levels'), 'new-level', '');
    const dialog = $('checkin-new');
    dialog.returnValue = '';
    dialog.showModal();
    $('checkin-new-name').focus();
  }

  $('checkin-new').addEventListener('close', () => {
    const dialog = $('checkin-new');
    const name = $('checkin-new-name').value.replace(/\s+/g, ' ').trim();
    if (dialog.returnValue !== 'save' || !name) {
      return;
    }
    const existing = state.players.find(p => p.name.toLowerCase() === name.toLowerCase());
    if (existing) {
      toast(`${existing.name} is already on the list.`);
      return;
    }
    const level = pickedLevel($('checkin-new-levels')) || '';
    const here = $('checkin-new-here').checked;
    // Show them right away; the next sync fills in the row number.
    state.players.push({ row: 0, name, here, level, notes: '', history: '' });
    query = '';
    $('checkin-search').value = '';
    render();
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

  $('checkin-import-go').addEventListener('click', async () => {
    const names = $('checkin-import').value.split('\n').map(s => s.trim()).filter(Boolean);
    if (!names.length) {
      toast('Paste some names first.');
      return;
    }
    const button = $('checkin-import-go');
    button.disabled = true;
    try {
      const result = await enqueue({ body: { action: 'import', week: state.week, names } });
      $('checkin-import').value = '';
      toast(`Added ${result.added.length}. ${result.skipped.length} already on the list.`, 'ok');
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
    if (!await confirmDialog(`Start ${next}? It copies ${current} with no names and nobody checked in.`)) {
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
    const pretty = new Date(date + 'T12:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    if (!await confirmDialog(`Record ${here} players from ${state.week} as attending on ${pretty}?`)) {
      return;
    }
    try {
      const r = await enqueue({ body: { action: 'finish', week: state.week, date } });
      const parts = [`Added ${r.appearancesAdded} to Appearances`];
      if (r.alreadyRecorded) {
        parts.push(`${r.alreadyRecorded} were already there`);
      }
      parts.push(`${r.firstTimers.length} first-timers to Descriptions`);
      if (r.descriptionsUpdated) {
        parts.push(`${r.descriptionsUpdated} level/notes updates`);
      }
      toast(parts.join(', ') + '.', 'ok');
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
      const data = await apiGet();
      storageSet(KEY_STORAGE, passcode);
      lastSnapshot = JSON.stringify(data);
      applyState(data);
      $('checkin-boot').hidden = true;
      $('checkin-login').hidden = true;
      $('checkin-app').hidden = false;
      $('checkin-date').value = lastSaturday();
      setStatus('Up to date', 'ok');
      startPolling();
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
