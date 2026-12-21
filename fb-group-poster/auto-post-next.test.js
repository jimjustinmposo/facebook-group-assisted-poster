const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'groupbook-auto-post-next-'));
process.env.GROUPBOOK_DATA_DIR = dataDirectory;

// Mock the Chrome workspace before the server loads browser-scan.
const { chromium } = require('playwright-core');

const behavior = {
  captionMismatch: false,
  postNeverReady: false,
  postClickHangs: false,
  postReadyUntil: 0,
  pageClosed: false,
  inputCleared: false,
  previews: false,
  unfollowFails: false,
};
const counters = { launches: 0, newPages: 0, triggerClicks: 0, postClicks: 0, unfollowClicks: 0, openedUrl: '', caption: '', attachments: null, attachedCount: 0, photoCount: 0 };

function resetBehavior() {
  Object.assign(behavior, { captionMismatch: false, postNeverReady: false, postClickHangs: false, postReadyUntil: 0, pageClosed: false, inputCleared: false, previews: false, unfollowFails: false });
  Object.assign(counters, { triggerClicks: 0, postClicks: 0, unfollowClicks: 0, caption: '', attachments: null, attachedCount: 0, photoCount: 0 });
}

// The Unfollow entry of Facebook's membership menu.
function makeUnfollowItem() {
  return {
    first() { return this; },
    async count() { return behavior.unfollowFails ? 0 : 1; },
    async waitFor() {
      if (behavior.unfollowFails) throw new Error('Timed out waiting for the Unfollow option.');
    },
    async click() { counters.unfollowClicks += 1; },
  };
}

function makeLocator() {
  return {
    and() { return this; },
    first() { return this; },
    last() { return this; },
    filter() { return this; },
    async waitFor() {},
    async focus() {},
    async count() { return 1; },
    async textContent() { return ''; },
    async innerText() { return behavior.captionMismatch ? 'A different caption' : counters.caption; },
    async isVisible() { return true; },
    getByText() { return makeUnfollowItem(); },
    async click() { counters.unfollowClicks += 1; },
    async setInputFiles(files) {
      counters.attachments = files;
      counters.photoCount = files.length;
      counters.attachedCount = behavior.inputCleared ? 0 : files.length;
    },
    async evaluate() { return counters.attachedCount; },
    locator() { return makeLocator(); },
    async elementHandle() {
      return {
        async evaluate() { return behavior.inputCleared ? 0 : counters.attachedCount; },
        async waitForElementState() {
          if (behavior.postClickHangs) throw new Error('Timed out waiting for the composer to hide.');
        },
      };
    },
    getByRole() { return makePostButton(); },
  };
}

function makePostButton() {
  return {
    first() { return this; },
    nth() { return this; },
    async count() { return 1; },
    async isVisible() { return true; },
    async isEnabled() {
      if (behavior.postNeverReady) return false;
      if (behavior.postReadyUntil && Date.now() < behavior.postReadyUntil) return false;
      return true;
    },
    async click() { counters.postClicks += 1; },
  };
}

function makeDialog() {
  return {
    filter() { return this; },
    first() { return this; },
    last() { return this; },
    locator() { return makeLocator(); },
    getByRole(role, options) {
      if (role === 'button' && options?.name === 'Post') return makePostButton();
      return makeLocator();
    },
    async elementHandle() {
      return {
        async waitForElementState() {
          if (behavior.postClickHangs) throw new Error('Timed out waiting for the composer to hide.');
        },
      };
    },
  };
}

function makePage() {
  counters.newPages += 1;
  return {
    async bringToFront() {},
    async goto(url) { counters.openedUrl = url; },
    url: () => counters.openedUrl,
    isClosed: () => behavior.pageClosed,
    keyboard: { async insertText(text) { counters.caption = text; } },
    async evaluate() { return behavior.previews ? counters.photoCount : 0; },
    locator() { return makeLocator(); },
    getByText() { return makeUnfollowItem(); },
    getByRole(role) {
      if (role === 'button') {
        return { first() { return this; }, async waitFor() {}, async click() { counters.triggerClicks += 1; } };
      }
      if (role === 'dialog') return makeDialog();
      throw new Error('Unexpected role in mock: ' + role);
    },
  };
}

chromium.launchPersistentContext = async () => {
  counters.launches += 1;
  return {
    once() {},
    pages: () => [],
    async newPage() { return makePage(); },
  };
};

const { server } = require('./server');

test('automatic R shortcut posting endpoint', async (suite) => {
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  suite.after(() => {
    server.close();
    fs.rmSync(dataDirectory, { recursive: true, force: true });
  });

  const options = (value) => ({
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
  });
  const save = async (operation, value) => {
    const response = await fetch(`${base}/api/workspace/${operation}`, options(value));
    assert.equal(response.status, 200, operation);
    return response.json();
  };
  const readWorkspace = async () => (await fetch(`${base}/api/workspace`)).json();
  const pendingGroup = async (workspace = null) => {
    const current = workspace ?? await readWorkspace();
    return current.queue.groups.find((group) => group.status === 'Pending');
  };
  const autoPostNext = (draftId, groupId) =>
    fetch(`${base}/api/workspace/auto-post-next`, options({ draftId, groupId }));
  const readAttempt = () => JSON.parse(fs.readFileSync(path.join(dataDirectory, 'last-post-attempt.json'), 'utf8'));
  const countersNow = async () => (await readWorkspace()).counters;
  const counterRequest = (field, delta) =>
    fetch(`${base}/api/workspace/counter`, options({ field, delta }));
  const setQueueStatus = async (groupId, status) => {
    const queue = structuredClone((await readWorkspace()).queue);
    queue.groups.find((group) => group.id === groupId).status = status;
    await save('queue', queue);
  };

  const photo = { data: 'data:image/png;base64,AAAA', name: 'front.png' };
  const draft = { id: 'r-draft', description: 'R shortcut listing', price: '9.50', currency: 'AED', images: [photo, { ...photo, name: 'back.png' }] };
  const groups = ['group-one', 'group-two', 'group-three', 'group-four', 'group-five', 'group-six']
    .map((id) => ({ id, name: id.replace('-', ' ') }));

  await save('draft', draft);
  await save('groups', groups);
  await save('queue', { draft, groups: groups.map((group) => ({ ...group, status: 'Pending' })) });

  await suite.test('rejects posting before the Chrome workspace is open', async () => {
    const response = await autoPostNext(draft.id, groups[0].id);
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /chrome workspace/i);
    assert.equal(counters.newPages, 0);
  });

  await suite.test('rejects removing a group before the Chrome workspace is open', async () => {
    const response = await fetch(`${base}/api/workspace/remove-group`, options({ groupId: groups[0].id }));
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /chrome workspace/i);
    assert.equal(counters.newPages, 0, 'no Facebook tab is opened');
  });

  await suite.test('starts with empty counters', async () => {
    assert.deepEqual(await countersNow(), { posted: 0, skipped: 0 });
  });

  await suite.test('opens the Chrome workspace once', async () => {
    const response = await fetch(`${base}/api/workspace/browser-session`, options({}));
    assert.equal(response.status, 200);
    assert.equal(counters.launches, 1);
  });

  await suite.test('submits one pending group per keypress and confirms it', async () => {
    resetBehavior();
    const before = await readWorkspace();
    const first = await pendingGroup(before);
    const response = await autoPostNext(draft.id, first.id);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.submitted, true);
    assert.equal(result.photoCount, 2);
    assert.equal(counters.postClicks, 1);
    assert.equal(counters.triggerClicks, 1);
    assert.equal(counters.openedUrl, 'https://www.facebook.com/groups/' + first.id + '/');
    assert.equal(counters.caption, draft.description + '\n\nPrice: AED 9.50');
    assert.equal(counters.attachments.length, 2);
    assert.equal(result.queue.groups.find((group) => group.id === first.id).status, 'Submitted');
    const afterFirst = await readWorkspace();
    const nextPending = await pendingGroup(afterFirst);
    assert.ok(nextPending && nextPending.id !== first.id, 'only the triggered group is posted');

    const second = await autoPostNext(draft.id, nextPending.id);
    assert.equal(second.status, 200);
    const afterSecond = await readWorkspace();
    const remaining = afterSecond.queue.groups.filter((group) => group.status === 'Pending');
    assert.equal(remaining.length, groups.length - 2, 'each keypress posts exactly one group');
    assert.equal(counters.postClicks, 2);
    assert.deepEqual(afterSecond.counters, { posted: 2, skipped: 0 }, 'each confirmed post adds 1 to PA');
    const attempt = readAttempt();
    assert.equal(attempt.outcome, 'submitted');
    assert.equal(attempt.stage, 'confirmed');
    assert.equal(attempt.groupId, nextPending.id);
    assert.equal(attempt.attachments.confirmed, 2);
  });

  await suite.test('rejects a concurrent posting request while one is running', async () => {
    resetBehavior();
    const current = await readWorkspace();
    const target = await pendingGroup(current);
    behavior.postReadyUntil = Date.now() + 700;
    const running = autoPostNext(draft.id, target.id);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const concurrent = await autoPostNext(draft.id, target.id);
    assert.equal(concurrent.status, 409);
    assert.match((await concurrent.json()).error, /already running/i);
    const finished = await running;
    assert.equal(finished.status, 200);
    assert.equal(counters.postClicks, 1);
  });

  await suite.test('aborts before clicking Post when the caption does not match', async () => {
    resetBehavior();
    behavior.captionMismatch = true;
    const target = await pendingGroup();
    const response = await autoPostNext(draft.id, target.id);
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /caption/i);
    assert.equal(counters.postClicks, 0, 'Post is never clicked');
    const workspace = await readWorkspace();
    assert.equal(workspace.queue.groups.find((group) => group.id === target.id).status, 'Pending');
    const attempt = readAttempt();
    assert.equal(attempt.outcome, 'failed');
    assert.equal(attempt.stage, 'caption');
  });

  await suite.test('aborts without clicking when the Post button never becomes ready', async () => {
    resetBehavior();
    behavior.postNeverReady = true;
    behavior.pageClosed = true;
    const target = await pendingGroup();
    const response = await autoPostNext(draft.id, target.id);
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /post button ready/i);
    assert.equal(counters.postClicks, 0, 'Post is never clicked');
    const workspace = await readWorkspace();
    assert.equal(workspace.queue.groups.find((group) => group.id === target.id).status, 'Pending');
  });

  await suite.test('reports an unconfirmed submission without updating the queue', async () => {
    resetBehavior();
    behavior.postClickHangs = true;
    const target = await pendingGroup();
    const beforeCounters = await countersNow();
    const response = await autoPostNext(draft.id, target.id);
    assert.equal(response.status, 502);
    const result = await response.json();
    assert.equal(result.unconfirmed, true);
    assert.match(result.error, /check the open tab/i);
    assert.equal(counters.postClicks, 1, 'exactly one click, no automatic retry');
    const workspace = await readWorkspace();
    assert.equal(workspace.queue.groups.find((group) => group.id === target.id).status, 'Pending');
    assert.deepEqual(workspace.counters, beforeCounters, 'an unconfirmed post never counts');
    const attempt = readAttempt();
    assert.equal(attempt.outcome, 'unconfirmed');
    assert.equal(attempt.stage, 'confirm');
  });

  await suite.test('still posts when Facebook clears the file input but shows photo previews', async () => {
    resetBehavior();
    behavior.inputCleared = true;
    behavior.previews = true;
    const target = await pendingGroup();
    const response = await autoPostNext(draft.id, target.id);
    assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
    const result = await response.json();
    assert.equal(result.submitted, true);
    assert.equal(counters.postClicks, 1);
    assert.equal(result.attachments.confirmed, 2, 'previews confirm the attachments');
    const workspace = await readWorkspace();
    assert.equal(workspace.queue.groups.find((group) => group.id === target.id).status, 'Submitted');
    assert.equal(readAttempt().outcome, 'submitted');
  });

  await suite.test('aborts without clicking when no attachment signal can be confirmed', async () => {
    resetBehavior();
    behavior.inputCleared = true;
    behavior.pageClosed = true;
    const target = await pendingGroup();
    const response = await autoPostNext(draft.id, target.id);
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /photo\(s\) were confirmed/i);
    assert.equal(counters.postClicks, 0, 'Post is never clicked');
    const workspace = await readWorkspace();
    assert.equal(workspace.queue.groups.find((group) => group.id === target.id).status, 'Pending');
    const attempt = readAttempt();
    assert.equal(attempt.outcome, 'failed');
    assert.equal(attempt.stage, 'attachments');
    assert.equal(attempt.details.confirmed, 0);
  });

  await suite.test('refuses to submit an empty advertisement', async () => {
    resetBehavior();
    const blank = { id: 'blank-draft', description: '   ', price: '5.00', currency: 'AED', images: [photo] };
    await save('draft', blank);
    const target = await pendingGroup();
    const pagesBefore = counters.newPages;
    const response = await autoPostNext(blank.id, target.id);
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /changed/i);
    assert.equal(counters.newPages, pagesBefore, 'no Facebook tab is opened');
    assert.equal(counters.postClicks, 0);
  });

  await suite.test('rejects stale draft or group identifiers', async () => {
    resetBehavior();
    const target = await pendingGroup();
    const wrongGroup = await autoPostNext(blankDraftId(), 'not-a-queued-group');
    assert.equal(wrongGroup.status, 409);
    const wrongDraft = await autoPostNext('missing-draft', target.id);
    assert.equal(wrongDraft.status, 409);
    assert.equal(counters.postClicks, 0);
  });

  await suite.test('rejects removing a group that is not the pending one', async () => {
    resetBehavior();
    const response = await fetch(`${base}/api/workspace/remove-group`, options({ groupId: 'not-a-queued-group' }));
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /queue changed/i);
    const workspace = await readWorkspace();
    assert.equal(workspace.queue.groups.length, groups.length, 'the queue is untouched');
  });

  await suite.test('Remove and unfollow drops the group from the queue and the saved links', async () => {
    resetBehavior();
    const target = await pendingGroup();
    const response = await fetch(`${base}/api/workspace/remove-group`, options({ groupId: target.id }));
    assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
    const result = await response.json();
    assert.equal(result.unfollowed, true);
    assert.equal(result.warning, null);
    assert.equal(result.removed.id, target.id);
    assert.ok(counters.unfollowClicks >= 1, 'Unfollow was clicked in Facebook');
    const workspace = await readWorkspace();
    assert.ok(!workspace.queue.groups.some((group) => group.id === target.id), 'group left the queue');
    assert.ok(!workspace.groups.some((group) => group.id.toLowerCase() === target.id.toLowerCase()), 'group left the saved links');
    const next = await pendingGroup(workspace);
    assert.ok(next && next.id !== target.id, 'the next pending group took over');
  });

  await suite.test('still removes the group when Facebook does not offer Unfollow', async () => {
    resetBehavior();
    behavior.unfollowFails = true;
    const target = await pendingGroup();
    const response = await fetch(`${base}/api/workspace/remove-group`, options({ groupId: target.id }));
    assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
    const result = await response.json();
    assert.equal(result.unfollowed, false);
    assert.match(result.warning, /unfollow/i);
    const workspace = await readWorkspace();
    assert.ok(!workspace.queue.groups.some((group) => group.id === target.id), 'group left the queue anyway');
    assert.ok(!workspace.groups.some((group) => group.id.toLowerCase() === target.id.toLowerCase()), 'group left the saved links anyway');
  });

  await suite.test('adds PA for a marked submission and S for a skip', async () => {
    resetBehavior();
    const extra = ['counter-one', 'counter-two', 'counter-three']
      .map((id) => ({ id, name: id.replace('-', ' ') }));
    const current = await readWorkspace();
    await save('groups', [...current.groups, ...extra]);
    await save('queue', {
      ...current.queue,
      groups: [...current.queue.groups, ...extra.map((group) => ({ ...group, status: 'Pending' }))],
    });
    const before = await countersNow();
    const target = await pendingGroup();
    await setQueueStatus(target.id, 'Submitted');
    const marked = await (await counterRequest('posted', 1)).json();
    assert.deepEqual(marked.counters, { posted: before.posted + 1, skipped: before.skipped });
    const nextTarget = await pendingGroup();
    assert.ok(nextTarget && nextTarget.id !== target.id, 'a group remains to skip');
    await setQueueStatus(nextTarget.id, 'Skipped');
    const skipped = await (await counterRequest('skipped', 1)).json();
    assert.deepEqual(skipped.counters, { posted: before.posted + 1, skipped: before.skipped + 1 });
    const disk = JSON.parse(fs.readFileSync(path.join(dataDirectory, 'workspace.json'), 'utf8'));
    assert.deepEqual(disk.counters, skipped.counters, 'the counters are written to workspace.json');
  });

  await suite.test('Previous group undo takes the count back down, never below zero', async () => {
    const before = await countersNow();
    const workspace = await readWorkspace();
    const skippedGroup = workspace.queue.groups.find((group) => group.status === 'Skipped');
    assert.ok(skippedGroup, 'the previous test skipped a group');
    await setQueueStatus(skippedGroup.id, 'Pending');
    const undone = await (await counterRequest('skipped', -1)).json();
    assert.deepEqual(undone.counters, { posted: before.posted, skipped: Math.max(0, before.skipped - 1) });
    let guard = 0;
    while ((await countersNow()).skipped > 0 && guard < 50) {
      await counterRequest('skipped', -1);
      guard += 1;
    }
    const clamped = await (await counterRequest('skipped', -1)).json();
    assert.equal(clamped.counters.skipped, 0, 'the counter never goes below zero');
  });

  await suite.test('keeps the counters when the queue is reset and when a group is removed', async () => {
    const before = await countersNow();
    const reset = await (await fetch(`${base}/api/workspace/reset-queue`, options({}))).json();
    assert.deepEqual(reset.counters, before, 'Reset queue keeps the totals');
    const target = await pendingGroup();
    const response = await fetch(`${base}/api/workspace/remove-group`, options({ groupId: target.id }));
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.unfollowed, true);
    assert.deepEqual(result.counters, before, 'Remove and unfollow keeps the totals');
  });

  await suite.test('rejects invalid counter updates', async () => {
    const before = await countersNow();
    assert.equal((await counterRequest('removed', 1)).status, 400);
    assert.equal((await counterRequest('posted', 5)).status, 400);
    assert.equal((await counterRequest('posted', '1')).status, 400);
    assert.deepEqual(await countersNow(), before, 'a rejected update changes nothing');
  });

  await suite.test('resets both counters to zero and saves it', async () => {
    await counterRequest('posted', 1);
    await counterRequest('skipped', 1);
    const active = await countersNow();
    assert.ok(active.posted > 0 && active.skipped > 0, 'the counters hold values before the reset');
    const response = await fetch(`${base}/api/workspace/counter`, options({ reset: true }));
    assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
    assert.deepEqual((await response.json()).counters, { posted: 0, skipped: 0 });
    assert.deepEqual(await countersNow(), { posted: 0, skipped: 0 });
    const disk = JSON.parse(fs.readFileSync(path.join(dataDirectory, 'workspace.json'), 'utf8'));
    assert.deepEqual(disk.counters, { posted: 0, skipped: 0 }, 'the reset is written to workspace.json');
  });

  await suite.test('loads an older workspace file without counters as zeros', async () => {
    fs.writeFileSync(path.join(dataDirectory, 'workspace.json'),
      JSON.stringify({ drafts: [], groups: [], queue: null }));
    assert.deepEqual(await countersNow(), { posted: 0, skipped: 0 });
    await save('groups', [{ id: 'legacy-group', name: 'Legacy group' }]);
    const disk = JSON.parse(fs.readFileSync(path.join(dataDirectory, 'workspace.json'), 'utf8'));
    assert.deepEqual(disk.counters, { posted: 0, skipped: 0 }, 'the next save persists the counters');
  });
});

function blankDraftId() {
  return 'blank-draft';
}
