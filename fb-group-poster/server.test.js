const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'groupbook-test-'));
process.env.GROUPBOOK_DATA_DIR = dataDirectory;
const { server, readGroups } = require('./server');

test('local group API and scan validation', async (suite) => {
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  suite.after(() => {
    server.close();
    for (const name of ['groups.json', 'workspace.json']) {
      fs.rmSync(path.join(dataDirectory, name), { force: true });
    }
    fs.rmdirSync(dataDirectory);
  });

  await suite.test('returns empty local database when none exists', async () => {
    const response = await fetch(`${base}/api/groups`);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).groups, readGroups());
  });

  await suite.test('rejects scans without a valid Facebook access token', async () => {
    const response = await fetch(`${base}/api/scan`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accessToken: '' }),
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /connect to facebook/i);
  });

  await suite.test('serves the dashboard and local configuration', async () => {
    const page = await fetch(base);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Scan groups/);
    const config = await (await fetch(`${base}/api/config`)).json();
    assert.equal(typeof config.graphVersion, 'string');
    assert.equal(typeof config.facebookAppId, 'string');
  });

  await suite.test('persists photos, group links and queue progress and merges old posts', async () => {
    const workspace = base + '/api/workspace';
    const save = async (operation, value) => {
      const response = await fetch(workspace + '/' + operation, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
      });
      assert.equal(response.status, 200, operation);
      return response.json();
    };
    const photo = { data: 'data:image/png;base64,AAAA', name: 'front.png' };
    const oldDraft = { id: 'old', description: 'Old listing', price: '1.00', currency: 'AED', image: photo };
    const draft = { id: 'new', description: '  New listing\n\n  • First photo\n  • Second photo\n', price: '2.00', currency: 'AED',
      images: [photo, { ...photo, name: 'back.png' }] };
    const group = { id: 'my-group', name: 'My group' };
    const scanned = { id: 'another-group', name: 'Another group' };
    const queue = { draft, groups: [{ ...group, status: 'Submitted' }] };

    await save('draft', draft);
    await save('groups', [group]);
    await save('queue', queue);
    await save('import', { drafts: [oldDraft], queue: { draft: oldDraft, groups: [] } });
    const { groups } = await save('scan-groups', [scanned, { ...group, id: 'My-Group' }]);
    assert.equal(groups.length, 2);
    const disk = JSON.parse(fs.readFileSync(path.join(dataDirectory, 'workspace.json'), 'utf8'));
    assert.deepEqual(disk.drafts, [oldDraft, draft]);
    assert.deepEqual(disk.queue, queue);
    assert.deepEqual((await (await fetch(workspace)).json()), disk);

    const crossOrigin = await fetch(workspace + '/groups', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://example.com' }, body: '[]',
    });
    assert.equal(crossOrigin.status, 403);

    const completed = { draft, groups: [{ ...group, status: 'Submitted' }, { ...scanned, status: 'Skipped' }] };
    await save('queue', completed);
    const { queue: reset } = await save('reset-queue', {});
    assert.deepEqual(reset, { draft, groups: [{ ...group, status: 'Pending' }, { ...scanned, status: 'Pending' }] });
    const refreshed = await (await fetch(workspace)).json();
    assert.deepEqual(refreshed.queue, reset);
    assert.deepEqual(refreshed.groups, groups);
  });

  await suite.test('browser scan saves links and Post ads prepares a draft with its photos', async () => {
    const { chromium } = require('playwright-core');
    const launch = chromium.launchPersistentContext;
    const joinedUrl = 'https://www.facebook.com/groups/joins/';
    let reads = 0;
    let openedUrl;
    let caption;
    let attachments;
    let composerOpened = false;
    let launches = 0;
    const openTabs = [];
    chromium.launchPersistentContext = async (profile, options) => {
      launches += 1;
      assert.equal(options.viewport, null);
      assert.equal(options.args, undefined);
      return {
      once() {},
      pages: () => openTabs,
      async newPage() {
        const element = {
          first() { return this; },
          last() { return this; },
          filter() { return this; },
          locator() { return this; },
          and() { return this; },
          async waitFor() {},
          async focus() {},
          async count() { return 1; },
          async textContent() { return ''; },
          async innerText() { return caption; },
          async setInputFiles(files) { attachments = files; },
        };
        return {
          async bringToFront() {},
          async goto(url) { openedUrl = url; },
          url: () => openedUrl,
          isClosed: () => false,
          keyboard: { async insertText(text) { caption = text; } },
          locator: () => element,
          getByRole(role) {
            if (role === 'button') return { ...element, async click() { composerOpened = true; } };
            assert.equal(role, 'dialog');
            return element;
          },
          async evaluate() {
            assert.equal(openedUrl, joinedUrl);
            reads += 1;
            return reads === 1
              ? { groups: [{ id: 'first-scan', name: 'First scan' }], atEnd: false, expectedCount: 2 }
              : { groups: [{ id: 'second-scan', name: 'Second scan' }], atEnd: true, expectedCount: 2 };
          },
        };
      },
      };
    };
    try {
      const url = base + '/api/workspace/browser-scan';
      const scanOptions = {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([{ id: 'manual-link', name: 'Manual link' }]),
      };
      const closed = await fetch(url, scanOptions);
      assert.equal(closed.status, 409);
      assert.equal(launches, 0);
      const session = await fetch(base + '/api/workspace/browser-session', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      assert.equal(session.status, 200);
      const response = await fetch(url, scanOptions);
      assert.equal(response.status, 202);
      let result = await response.json();
      assert.equal(result.state, 'running');
      const deadline = Date.now() + 12000;
      while (result.state === 'running' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        result = await (await fetch(url)).json();
      }
      assert.equal(result.state, 'complete', result.message);
      assert.equal(result.found, 2);
      assert.equal(result.partial, false);
      const saved = JSON.parse(fs.readFileSync(path.join(dataDirectory, 'workspace.json'), 'utf8'));
      assert.deepEqual(result.groups, saved.groups);
      assert.ok(result.groups.some(({ id }) => id === 'manual-link'));
      assert.ok(result.groups.some(({ id }) => id === 'first-scan'));
      assert.ok(result.groups.some(({ id }) => id === 'second-scan'));

      const pending = { id: 'first-scan', name: 'First scan', status: 'Pending' };
      const queue = { draft: saved.queue.draft, groups: [pending] };
      const options = (value) => ({
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
      });
      assert.equal((await fetch(base + '/api/workspace/queue', options(queue))).status, 200);
      const selectedAd = { ...queue.draft, id: 'different-ad', description: '  Selected ad\n\n  • Exact format', price: '12.00' };
      assert.equal((await fetch(base + '/api/workspace/draft', options(selectedAd))).status, 200);
      assert.equal((await fetch(base + '/api/workspace/select-draft', options({ id: queue.draft.id }))).status, 200);
      assert.equal((await fetch(base + '/api/workspace/select-draft', options({ id: selectedAd.id }))).status, 200);
      assert.equal((await (await fetch(base + '/api/workspace')).json()).activeDraftId, selectedAd.id);
      const endpoint = base + '/api/workspace/post-ad';
      assert.equal((await fetch(endpoint, options({ draftId: queue.draft.id, groupId: 'wrong' }))).status, 409);
      assert.equal((await fetch(endpoint, options({ draftId: queue.draft.id, groupId: pending.id }))).status, 409);
      const prepared = await fetch(endpoint, options({ draftId: selectedAd.id, groupId: pending.id }));
      assert.equal(prepared.status, 200);
      assert.deepEqual(await prepared.json(), { photoCount: 2, captionMatches: true });
      assert.equal(openedUrl, 'https://www.facebook.com/groups/first-scan/');
      assert.equal(composerOpened, true);
      assert.equal(caption, selectedAd.description + '\n\nPrice: AED 12.00');
      assert.equal(attachments.length, 2);
      assert.equal(attachments[0].mimeType, 'image/png');
      assert.equal(attachments[0].buffer.toString('base64'), 'AAAA');
      assert.equal(launches, 1);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDirectory, 'workspace.json'), 'utf8')).queue, queue);

      const buttonClicks = [];
      const tabVisits = [];
      const makeTab = (id, text, ready = true) => {
        const postButton = {
          async count() { return ready ? 1 : 0; },
          async isEnabled() { return true; },
          async click() { buttonClicks.push(id); },
        };
        const dialog = {
          filter() { return this; },
          async count() { return 1; },
          locator() { return { first: () => ({ async innerText() { return text; } }) }; },
          getByRole(role, options) {
            assert.equal(role, 'button');
            assert.deepEqual(options, { name: 'Post', exact: true });
            return postButton;
          },
          async elementHandle() {
            return { async waitForElementState(expected) { assert.equal(expected, 'hidden'); } };
          },
        };
        return {
          url: () => 'https://www.facebook.com/groups/' + id + '/',
          isClosed: () => false,
          async bringToFront() { tabVisits.push(id); },
          getByRole: () => dialog,
          getByText(name, options) {
            assert.equal(name, 'Create post');
            assert.equal(options.exact, true);
          },
          locator() {},
        };
      };
      queue.groups.push({ id: 'second-scan', name: 'Second scan', status: 'Pending' });
      assert.equal((await fetch(base + '/api/workspace/queue', options(queue))).status, 200);
      const workspaceBefore = await (await fetch(base + '/api/workspace')).json();
      const pendingBefore = new Set(workspaceBefore.queue.groups
        .filter(({ status }) => status === 'Pending').map(({ id }) => id));
      openTabs.push({ url: () => 'http://127.0.0.1:3000/' }, makeTab('not-in-queue', caption),
        makeTab('first-scan', 'Different draft'), makeTab('first-scan', caption),
        makeTab('second-scan', caption), makeTab('without-post-button', caption, false));
      const batch = await fetch(base + '/api/workspace/auto-post', options({}));
      assert.equal(batch.status, 200);
      const batchResult = await batch.json();
      assert.deepEqual(buttonClicks, ['not-in-queue', 'first-scan', 'first-scan', 'second-scan']);
      assert.deepEqual(tabVisits, [...buttonClicks, 'without-post-button']);
      assert.equal(batchResult.submitted, 4);
      assert.equal(batchResult.skipped, 1);
      assert.ok(batchResult.queue.groups.every(({ status }) => status === 'Submitted'));
      const confirmed = batchResult.queue.groups
        .filter(({ id, status }) => pendingBefore.has(id) && status === 'Submitted').length;
      assert.ok(confirmed > 0, 'auto post confirmed at least one new group');
      assert.equal(batchResult.counters.posted, workspaceBefore.counters.posted + confirmed,
        'every group auto-posted successfully adds 1 to PA');

      const deleteDraft = async (id) => {
        const response = await fetch(base + '/api/workspace/delete-draft', options({ id }));
        assert.equal(response.status, 200);
        return response.json();
      };
      assert.ok((await deleteDraft(selectedAd.id)).activeDraftId);
      await deleteDraft('old');
      const deleted = await deleteDraft(queue.draft.id);
      assert.equal(deleted.activeDraftId, null);
      assert.equal(deleted.queue.draft, null);
      assert.deepEqual(deleted.queue.groups, batchResult.queue.groups);
      const finalWorkspace = await (await fetch(base + '/api/workspace')).json();
      assert.deepEqual(finalWorkspace.drafts, []);
      assert.equal(finalWorkspace.groups.length, result.groups.length);
    } finally {
      chromium.launchPersistentContext = launch;
    }
  });
});
