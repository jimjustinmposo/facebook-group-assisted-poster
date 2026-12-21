'use strict';

const $ = (id) => document.getElementById(id);
const state = { db: null, drafts: [], selected: null, adDraft: null, queue: null, busy: false, groups: [], ready: false, counters: { posted: 0, skipped: 0 } };
let duplicateResult;

// ── keyboard shortcuts ──────────────────────────────────────────────
const SHORTCUT_KEYS = {
  prepare: '1',
  posted:   '2',
  skip:     '3',
  previous: '4',
  autoNext: 'r',
};
const BUTTON_ACTIONS = { prepare: 'prepare', posted: 'posted', skip: 'skip', 'previous-group': 'previous' };
const shortcuts = Object.fromEntries(
  Object.entries(SHORTCUT_KEYS).map(([action, key]) => [key, action])
);
let shortcutsSettings = (() => {
  const defaults = { ...SHORTCUT_KEYS };
  try {
    const saved = JSON.parse(localStorage.getItem('groupbook-shortcuts') || '{}');
    if (saved && typeof saved === 'object') {
      for (const action of Object.keys(defaults)) {
        if (typeof saved[action] === 'string' && saved[action]) defaults[action] = saved[action];
      }
    }
  } catch { /* keep defaults for malformed saved settings */ }
  return defaults;
})();
function saveShortcutsSettings() {
  localStorage.setItem('groupbook-shortcuts', JSON.stringify(shortcutsSettings));
}
function resolveShortcut(key) {
  const needle = String(key).toLowerCase();
  for (const [action, k] of Object.entries(shortcutsSettings)) {
    if (String(k).toLowerCase() === needle) return action;
  }
  return null;
}
function isInputInFocus() {
  const el = document.activeElement;
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  return false;
}
function triggerShortcut(action) {
  // guard: ignore if any editable input has focus
  if (isInputInFocus()) return;
  // guard: ignore if busy
  if (state.busy) return;
  if (action === 'autoNext') { autoPostNext(); return; }
  const buttonIds = { prepare: 'prepare', posted: 'posted', skip: 'skip', previous: 'previous-group' };
  const btn = $(buttonIds[action]);
  if (!btn || btn.disabled || btn.hidden) return;
  btn.click();
}
document.addEventListener('keydown', (e) => {
  // ignore modifier combos, repeats, IME
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || e.isComposing) return;
  // ignore if typing in a form field
  if (isInputInFocus()) return;
  const action = resolveShortcut(e.key);
  if (!action) return;
  e.preventDefault();
  triggerShortcut(action);
});

// reset to defaults when settings change
document.addEventListener('change', (e) => {
  if (e.target && e.target.matches('[data-shortcut-action]')) {
    const action = e.target.dataset.shortcutAction;
    const fallback = shortcutsSettings[action] || SHORTCUT_KEYS[action];
    const key = (e.target.value || '').trim().toLowerCase();
    if (!key || !/^[a-z0-9]$/.test(key)) { e.target.value = fallback; return; }
    // disallow duplicates across other actions (ignore case)
    const conflict = Object.entries(shortcutsSettings).some(([other, existing]) =>
      other !== action && String(existing).toLowerCase() === key);
    if (conflict) { e.target.value = fallback; return; }
    shortcutsSettings[action] = key;
    saveShortcutsSettings();
    e.target.value = key;
    // update button titles
    const bid = { prepare: 'prepare', posted: 'posted', skip: 'skip', previous: 'previous-group' }[action];
    const btn = bid ? $(bid) : null;
    if (btn) btn.title = `${btn.dataset.originalTitle || ''} (${key})`;
    renderShortcutSummary();
  }
}, { passive: false });
// ── shortcuts settings UI ───────────────────────────────────────────────
const shortcutActions = {
  prepare: 'prepare',
  posted:   'posted',
  skip:     'skip',
  previous: 'previous-group',
  autoNext: 'auto-next',
};
function loadShortcutInputs() {
  for (const [action, id] of Object.entries(shortcutActions)) {
    const inp = $(`shortcut-${id}`);
    if (inp) inp.value = shortcutsSettings[action] || SHORTCUT_KEYS[action];
  }
}
function saveShortcutInputs() {
  for (const [action, id] of Object.entries(shortcutActions)) {
    const inp = $(`shortcut-${id}`);
    if (inp) {
      const fallback = shortcutsSettings[action] || SHORTCUT_KEYS[action];
      const key = (inp.value || '').trim().toLowerCase();
      if (!key || !/^[a-z0-9]$/.test(key)) {
        inp.value = fallback;
      } else {
        const conflict = Object.entries(shortcutsSettings).some(([other, existing]) =>
          other !== action && String(existing).toLowerCase() === key);
        if (conflict) inp.value = fallback;
        else {
          shortcutsSettings[action] = key;
          saveShortcutsSettings();
          inp.value = key;
          const btn = $(id);
          if (btn) btn.title = `${btn.dataset.originalTitle || ''} (${key})`;
          renderShortcutSummary();
        }
      }
    }
  }
}
const resetShortcutBtn = $('shortcut-reset');
if (resetShortcutBtn) {
  resetShortcutBtn.addEventListener('click', () => {
    for (const action of Object.keys(SHORTCUT_KEYS)) shortcutsSettings[action] = SHORTCUT_KEYS[action];
    saveShortcutsSettings();
    loadShortcutInputs();
    ['prepare', 'posted', 'skip', 'previous-group'].forEach(id => {
      const btn = $(id);
      if (btn) btn.title = `${btn.dataset.originalTitle || ''} (${SHORTCUT_KEYS[BUTTON_ACTIONS[id]]})`;
    });
    renderShortcutSummary();
  });
}
window.addEventListener('DOMContentLoaded', loadShortcutInputs);
const photosFor = (draft) => draft.images ?? [draft.image];
const groupUrl = (id) => 'https://www.facebook.com/groups/' + id + '/';
const scanImport = takeScanImport();

function takeScanImport() {
  const encoded = new URLSearchParams(location.hash.slice(1)).get('import-groups');
  if (encoded === null) return null;
  history.replaceState(history.state, '', location.pathname + location.search);
  try {
    const groups = JSON.parse(encoded);
    if (!Array.isArray(groups) || groups.length === 0 || groups.length > 10000 ||
        !groups.every((group) => typeof group?.id === 'string' &&
          /^[\w.-]{1,200}$/.test(group.id) && parseGroup(groupUrl(group.id)) === group.id &&
          typeof group.name === 'string' && group.name.length <= 300)) return [];
    return groups.map(({ id, name }) => ({ id, name }));
  } catch {
    return [];
  }
}

async function workspaceRequest(operation = '', value) {
  const response = await fetch('/api/workspace' + (operation ? '/' + operation : ''), value === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
  });
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 404 && result.error === 'Not found.' &&
        ['select-draft', 'delete-draft'].includes(operation)) {
      throw new Error('Groupbook is running an older server. Restart it and reload this page.');
    }
    throw new Error(result.error || 'The local database request failed.');
  }
  return result;
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('groupbook-posts', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('drafts', { keyPath: 'id' });
      request.result.createObjectStore('queue');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function databaseAction(store, mode, action) {
  return new Promise((resolve, reject) => {
    const transaction = state.db.transaction(store, mode);
    const request = action(transaction.objectStore(store));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error);
    transaction.onerror = () => reject(transaction.error);
  });
}

function readImage(file) {
  return new Promise((resolve, reject) => {
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 5 * 1024 * 1024) {
      reject(new Error('Choose a PNG, JPEG or WebP image up to 5 MB.'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => resolve({ data: reader.result, name: file.name });
    reader.onerror = () => reject(new Error('The image could not be read.'));
    reader.readAsDataURL(file);
  });
}

function selectDraft(draft) {
  state.selected = draft;
  $('draft-form').reset();
  $('description').value = draft?.description ?? '';
  $('price').value = draft?.price ?? '';
  $('currency').value = draft?.currency ?? 'AED';
  $('image').required = !draft;
  $('draft-heading').textContent = draft ? 'Edit saved post' : 'New post';
  $('save').textContent = draft ? 'Save changes' : 'Save post';
  $('new-post').hidden = !draft;
  $('build-queue').disabled = !draft || !state.ready || state.busy;
  $('draft-status').textContent = draft ? photosFor(draft).length +
    ' saved photo(s). Select files to replace the full set.' : '';
  renderDrafts();
}

function renderDrafts() {
  const container = $('drafts');
  container.replaceChildren();
  if (!state.drafts.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = 'Your saved posts will appear here.';
    container.append(empty);
  }
  for (const draft of state.drafts) {
    const card = document.createElement('article');
    card.className = 'draft';
    const active = draft.id === state.adDraft?.id;
    card.setAttribute('aria-current', String(active));
    const image = new Image();
    image.src = photosFor(draft)[0].data;
    image.alt = '';
    const button = document.createElement('button');
    button.className = 'draft-select';
    button.type = 'button';
    button.textContent = draft.currency + ' ' + draft.price;
    button.setAttribute('aria-pressed', String(active));
    if (active) {
      const check = document.createElement('strong');
      check.className = 'post-check';
      check.textContent = '✓ Active post';
      button.append(check);
    }
    const description = document.createElement('span');
    description.textContent = draft.description;
    button.append(description);
    button.addEventListener('click', () => runQueueTask(async () => {
      await workspaceRequest('select-draft', { id: draft.id });
      state.adDraft = draft;
      selectDraft(draft);
    }, 'draft-status'));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'draft-delete';
    remove.textContent = 'Delete';
    remove.setAttribute('aria-label', 'Delete saved post: ' + draft.description.slice(0, 80));
    remove.addEventListener('click', () => {
      if (!window.confirm('Delete this saved post?')) return;
      runQueueTask(async () => {
        const { queue, activeDraftId } = await workspaceRequest('delete-draft', { id: draft.id });
        state.drafts = state.drafts.filter((item) => item.id !== draft.id);
        state.queue = queue;
        state.adDraft = state.drafts.find((item) => item.id === activeDraftId) ?? queue?.draft ?? null;
        if (state.selected?.id === draft.id) selectDraft(state.adDraft);
        else renderDrafts();
        $('draft-status').textContent = 'Post deleted.';
      }, 'draft-status');
    });
    card.append(image, button, remove);
    container.append(card);
  }
}

function parseGroup(link) {
  const url = new URL(link);
  const match = /^\/groups\/([\w.-]{1,200})\/?$/.exec(url.pathname);
  if (url.protocol !== 'https:' || !['www.facebook.com', 'facebook.com', 'm.facebook.com'].includes(url.host) ||
      url.username || url.password || !match || ['.', '..', 'feed', 'discover', 'create', 'joins'].includes(match[1].toLowerCase())) {
    throw new Error('Use a direct Facebook group link, such as https://www.facebook.com/groups/example.');
  }
  return match[1];
}

function groupsFromField() {
  const names = new Map(state.groups.map((group) => [group.id.toLowerCase(), group.name]));
  const groups = new Map();
  for (const link of $('links').value.split('\n').map((line) => line.trim()).filter(Boolean)) {
    let id;
    try { id = parseGroup(link); }
    catch { throw new Error('Use direct Facebook group links, one per line.'); }
    const key = id.toLowerCase();
    groups.set(key, { id, name: names.get(key) || id });
  }
  return [...groups.values()];
}

function showGroupLinks(groups) {
  state.groups = groups;
  $('links').value = groups.map((group) => groupUrl(group.id)).join('\n');
}

function activeGroup() {
  return state.queue?.groups.find((group) => group.status === 'Pending');
}

function previousGroup() {
  const groups = state.queue?.groups ?? [];
  const current = groups.findIndex((group) => group.status === 'Pending');
  return groups[(current === -1 ? groups.length : current) - 1];
}

function renderDuplicateCheck(group) {
  const badge = $('duplicate-check');
  if (!group) return;
  const check = duplicateResult?.groupId === group.id ? duplicateResult : null;
  const count = check?.count;
  badge.dataset.result = count === 0 ? 'safe' : 'not-safe';
  badge.textContent = count === 0 ? 'Safe' : 'Not safe';
  badge.title = check?.waiting ? 'Open Chrome workspace to check'
    : count === 0 ? 'Facebook confirms zero pending posts'
    : count > 0 ? 'Facebook reports ' + count + ' pending post(s)'
    : count === null ? 'Groupbook could not verify pending posts'
    : 'Checking pending posts…';
  if (check || !state.ready || state.busy) return;

  const job = { groupId: group.id };
  duplicateResult = job;
  workspaceRequest('pending-posts', { groupId: group.id }).then(({ count: value }) => {
    job.count = Number.isSafeInteger(value) && value >= 0 ? value : null;
  }).catch((error) => {
    job.count = null;
    job.waiting = error.message.startsWith('Open the Chrome workspace');
  }).finally(() => {
    if (duplicateResult === job && activeGroup()?.id === job.groupId) renderDuplicateCheck(group);
  });
}

let renderedQueue;
function renderCounters() {
  const node = $('posting-counter');
  if (!node) return;
  const counters = state.counters ?? { posted: 0, skipped: 0 };
  const value = $('posting-counter-value');
  if (value) value.textContent = 'PA: ' + counters.posted + ' · S: ' + counters.skipped;
  node.hidden = !state.queue;
  const reset = $('reset-counters');
  if (reset) reset.disabled = state.busy || !state.queue;
}
async function bumpCounter(field, delta) {
  const result = await workspaceRequest('counter', { field, delta });
  state.counters = result.counters ?? state.counters;
  renderCounters();
}
function renderQueue() {
  renderCounters();
  const { queue, busy } = state;
  const group = activeGroup();
  const previous = previousGroup();
  const list = $('queue-list');
  const actions = $('queue-actions');
  const status = $('queue-status');
  const counter = $('posting-counter');
  $('queue-empty').hidden = Boolean(queue);
  list.hidden = !queue;
  actions.hidden = !group && !previous;
  for (const id of ['prepare', 'open-group', 'duplicate-check', 'posted', 'skip', 'remove-group']) $(id).hidden = !group;
  $('build-queue').disabled = !state.selected || busy || !state.ready;
  $('scan-groups').disabled = $('save-links').disabled = $('links').readOnly = busy || !state.ready;
  $('refresh-groups').disabled = busy || !state.ready || !queue?.groups.length;
  $('auto-post').disabled = busy || !state.ready;
  $('previous-group').disabled = busy || !state.ready || !previous;
  $('remove-group').disabled = busy || !state.ready || !group;
  $('import-groups').disabled = busy || !state.ready;
  $('open-workspace').disabled = busy || !state.ready;
  for (const id of ['prepare', 'posted', 'skip']) $(id).disabled = busy;
  const hasDraft = Boolean(state.adDraft ?? queue?.draft);
  $('prepare').disabled = busy || !hasDraft;
  renderDuplicateCheck(group);
  if (renderedQueue === queue) return;
  renderedQueue = queue;
  list.after(actions, counter, status);
  list.replaceChildren();
  if (!queue) return;
  for (const item of queue.groups) {
    const row = document.createElement('li');
    row.textContent = item.name + ' · ' + item.status;
    if (item === group) {
      row.setAttribute('aria-current', 'step');
      row.append(actions, counter, status);
    }
    list.append(row);
  }
  if (!group) return;
  $('open-group').href = groupUrl(group.id);
}

async function saveQueue(queue) {
  const result = await workspaceRequest('queue', queue);
  state.queue = queue;
  state.counters = result.counters ?? state.counters;
  duplicateResult = undefined;
}

async function updateGroup(status) {
  const next = structuredClone(state.queue);
  next.groups.find((group) => group.id === activeGroup().id).status = status;
  await saveQueue(next);
  if (status === 'Submitted' || status === 'Skipped') {
    await bumpCounter(status === 'Submitted' ? 'posted' : 'skipped', 1);
  }
  $('queue-status').textContent = activeGroup() ? 'Ready for the next group.' : 'Queue complete.';
}

async function runQueueTask(task, status = 'queue-status') {
  if (state.busy) return;
  state.busy = true;
  renderQueue();
  try { await task(); }
  catch (error) { $(status).textContent = error.message; }
  finally {
    state.busy = false;
    renderQueue();
  }
}

$('new-post').addEventListener('click', () => selectDraft(null));
$('draft-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const selected = state.selected;
  const description = $('description').value;
  if (!description.trim()) {
    $('draft-status').textContent = 'Enter a description.';
    return;
  }
  const files = [...$('image').files];
  const price = Number($('price').value).toFixed(2);
  const currency = $('currency').value.toUpperCase();
  $('save').disabled = true;
  try {
    if (!state.ready) throw new Error('Local post storage is unavailable.');
    if (files.length > 8 || files.reduce((total, file) => total + file.size, 0) > 20 * 1024 * 1024) {
      throw new Error('Choose up to 8 photos and 20 MB total.');
    }
    const images = files.length ? await Promise.all(files.map(readImage)) : photosFor(selected);
    const draft = { id: selected?.id ?? crypto.randomUUID(), description, price, currency, images };
    await workspaceRequest('draft', draft);
    state.drafts = [draft, ...state.drafts.filter((item) => item.id !== draft.id)];
    state.adDraft = draft;
    selectDraft(draft);
    $('draft-status').textContent = 'Post saved.';
  } catch (error) {
    $('draft-status').textContent = error.message;
  } finally { $('save').disabled = false; }
});

$('queue-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!state.selected) return;
  runQueueTask(async () => {
    const groups = groupsFromField();
    if (!groups.length) throw new Error('Scan or paste at least one Facebook group.');
    if (activeGroup() && !window.confirm('Replace the current posting queue? Your saved posts will still be available.')) return;
    const draft = state.selected;
    showGroupLinks((await workspaceRequest('groups', groups)).groups);
    await saveQueue({ draft, groups: groups.map((group) => ({ ...group, status: 'Pending' })) });
    $('queue-status').textContent = 'Queue ready. Select Post ads to open the next group.';
  });
});

$('save-links').addEventListener('click', () => runQueueTask(async () => {
  showGroupLinks((await workspaceRequest('groups', groupsFromField())).groups);
  $('groups-status').textContent = state.groups.length + ' group link(s) saved locally.';
}, 'groups-status'));

$('import-groups').addEventListener('click', () => runQueueTask(async () => {
  showGroupLinks((await workspaceRequest('scan-groups', scanImport)).groups);
  $('import-groups').hidden = true;
  $('groups-status').textContent = state.groups.length + ' group link(s) saved locally.';
}, 'groups-status'));

const scanGroups = () => runQueueTask(async () => {
  $('groups-status').textContent = 'Opening Facebook in Chrome…';
  let result = await workspaceRequest('browser-scan', groupsFromField());
  while (result.state === 'running') {
    $('groups-status').textContent = result.message;
    await new Promise((resolve) => setTimeout(resolve, 700));
    result = await workspaceRequest('browser-scan');
  }
  if (result.state !== 'complete') throw new Error(result.message || 'The scan stopped. Click Scan groups to retry.');
  showGroupLinks(result.groups);
  if (duplicateResult?.count === null) duplicateResult = undefined;
  $('groups-status').textContent = 'Found ' + result.found + ' group link(s). ' +
    state.groups.length + ' saved locally.' + (result.partial ? ' Facebook may have more groups to load.' : '');
}, 'groups-status');

$('scan-groups').addEventListener('click', scanGroups);
$('refresh-groups').addEventListener('click', () => runQueueTask(async () => {
  const { queue, counters } = await workspaceRequest('reset-queue', {});
  state.queue = queue;
  if (counters) state.counters = counters;
  duplicateResult = undefined;
  $('queue-status').textContent = '';
  $('groups-status').textContent = 'All ' + queue.groups.length + ' groups are back to Pending.';
}, 'groups-status'));
$('open-workspace').addEventListener('click', () => runQueueTask(async () => {
  await workspaceRequest('browser-session', {});
  if (duplicateResult?.count === null) duplicateResult = undefined;
  $('groups-status').textContent = 'Chrome workspace opened. Click Scan groups or Post ads there.';
}, 'groups-status'));

$('auto-post').addEventListener('click', () => runQueueTask(async () => {
  $('auto-post-status').textContent = 'Checking open Facebook group tabs and submitting drafts one at a time…';
  const result = await workspaceRequest('auto-post', {});
  state.queue = result.queue;
  if (result.counters) state.counters = result.counters;
  duplicateResult = undefined;
  $('queue-status').textContent = '';
  if (result.unconfirmed?.length) {
    $('auto-post-status').textContent = 'Submitted ' + result.submitted + '. Check these tabs in Facebook before retrying: ' +
      result.unconfirmed.join(', ') + '.';
  } else {
    $('auto-post-status').textContent = result.submitted
      ? 'Submitted ' + result.submitted + ' draft(s).' + (result.skipped ? ' Skipped ' + result.skipped + ' tab(s) without a ready composer.' : '')
      : 'No open Facebook group composer had a ready Post button.';
  }
}, 'auto-post-status'));

// R shortcut: prepare the next pending group in Chrome and submit it once it is ready.
async function autoPostNext() {
  const group = activeGroup();
  const draft = state.adDraft ?? state.queue?.draft;
  if (!state.ready || !group || !draft) {
    $('queue-status').textContent = 'Select a saved post and keep a pending group in the queue first.';
    return;
  }
  await runQueueTask(async () => {
    $('queue-status').textContent = 'Preparing and posting to ' + group.name + '…';
    const result = await workspaceRequest('auto-post-next', { draftId: draft.id, groupId: group.id });
    state.queue = result.queue;
    if (result.counters) state.counters = result.counters;
    duplicateResult = undefined;
    renderQueue();
    const next = activeGroup();
    $('queue-status').textContent = 'Submitted to ' + group.name + '.' +
      (next ? ' Next pending group: ' + next.name + '.' : ' Queue complete.');
  }, 'queue-status');
}

// set original title on each button so we can restore/re-show it later
const buttonTitleMap = new Map();
['prepare', 'posted', 'skip', 'previous-group'].forEach(id => {
  const btn = $(id);
  if (btn) {
    buttonTitleMap.set(id, btn.title);
    btn.dataset.originalTitle = btn.title;
  }
});

$('prepare').addEventListener('click', () => runQueueTask(async () => {
  $('queue-status').textContent = 'Opening Facebook and adding the caption and photos…';
  const result = await workspaceRequest('post-ad', {
    draftId: (state.adDraft ?? state.queue.draft).id, groupId: activeGroup().id,
  });
  $('queue-status').textContent = result.photoCount + ' photo(s) added. ' + (result.captionMatches
    ? 'Review the draft and publish it in Facebook.'
    : 'Facebook may have changed the caption formatting. Compare it with the saved description before publishing.');
}));
$('posted').addEventListener('click', () => runQueueTask(() => updateGroup('Submitted')));
$('skip').addEventListener('click', () => runQueueTask(() => updateGroup('Skipped')));
$('previous-group').addEventListener('click', () => runQueueTask(async () => {
  const previous = previousGroup();
  if (!previous) return;
  const next = structuredClone(state.queue);
  next.groups.find((group) => group.id === previous.id).status = 'Pending';
  await saveQueue(next);
  if (previous.status === 'Submitted') await bumpCounter('posted', -1);
  else if (previous.status === 'Skipped') await bumpCounter('skipped', -1);
  $('queue-status').textContent = previous.name + ' is back to Pending.';
}));
$('remove-group').addEventListener('click', () => runQueueTask(async () => {
  const group = activeGroup();
  if (!group) return;
  $('queue-status').textContent = 'Removing ' + group.name + ' and unfollowing it on Facebook…';
  const result = await workspaceRequest('remove-group', { groupId: group.id });
  state.queue = result.queue;
  if (result.counters) state.counters = result.counters;
  showGroupLinks(result.groups);
  duplicateResult = undefined;
  renderQueue();
  const next = activeGroup();
  $('queue-status').textContent = result.warning
    ? group.name + ' was removed from Groupbook, but the unfollow was not confirmed: ' + result.warning
    : group.name + ' was removed and unfollowed.' + (next ? ' Next pending group: ' + next.name + '.' : ' Queue complete.');
}));
$('reset-counters').addEventListener('click', () => runQueueTask(async () => {
  const result = await workspaceRequest('counter', { reset: true });
  state.counters = result.counters ?? { posted: 0, skipped: 0 };
  renderCounters();
  $('queue-status').textContent = 'Posting counters reset to PA: 0 · S: 0.';
}));

async function migrateBrowserStorage() {
  if (localStorage.getItem('groupbook-server-migration')) return;
  state.db = await openDatabase();
  try {
    const [drafts, queue] = await Promise.all([
      databaseAction('drafts', 'readonly', (store) => store.getAll()),
      databaseAction('queue', 'readonly', (store) => store.get('active')),
    ]);
    for (const draft of drafts) await workspaceRequest('import', { drafts: [draft] });
    if (queue) await workspaceRequest('import', { drafts: [], queue });
    localStorage.setItem('groupbook-server-migration', '1');
  } finally {
    state.db.close();
  }
}

async function initialize() {
  $('save').disabled = true;
  renderQueue();
  let migrationFailed = false;
  try { await migrateBrowserStorage(); }
  catch { migrationFailed = true; }
  try {
    const { drafts, groups, queue, activeDraftId, counters } = await workspaceRequest();
    state.drafts = drafts;
    state.queue = queue;
    if (counters) state.counters = counters;
    state.ready = true;
    showGroupLinks(groups);
    const previous = state.drafts.find((draft) => draft.id === (activeDraftId ?? queue?.draft?.id));
    state.adDraft = previous ?? queue?.draft ?? null;
    if (previous) selectDraft(previous);
    renderDrafts();
    renderQueue();
    $('save').disabled = false;
    // set initial button titles from saved shortcuts
    ['prepare', 'posted', 'skip', 'previous-group'].forEach(id => {
      const btn = $(id);
      if (btn) {
        const action = BUTTON_ACTIONS[id];
        const key = shortcutsSettings[action] || SHORTCUT_KEYS[action];
        btn.title = `${btn.dataset.originalTitle || ''} (${key})`;
      }
    });
    renderShortcutSummary();
    if (scanImport?.length) {
      $('import-groups').hidden = false;
      $('groups-status').textContent = scanImport.length + ' scanned links are ready. Select Save scanned links to add them to your saved list.';
    } else if (scanImport) {
      $('groups-status').textContent = 'The scan could not be imported. Copy the links from the extension scanner.';
    }
    if (migrationFailed) $('draft-status').textContent = 'Older posts could not be imported. They remain in this browser.';
  } catch {
    $('draft-status').textContent = 'Could not connect to the local database. Check that Groupbook is running and refresh.';
  }
}

function renderShortcutSummary() {
  const parts = [];
  for (const [action, key] of Object.entries(shortcutsSettings)) {
    const label = { prepare: 'Post ads', posted: 'Mark as submitted', skip: 'Skip group', previous: 'Previous group', autoNext: 'Post next automatically' }[action];
    parts.push(`${label}: ${key}`);
  }
  const summary = $('shortcut-summary');
  if (summary) summary.textContent = parts.join(' · ');
}

initialize();
