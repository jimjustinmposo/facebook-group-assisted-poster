const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { scanFacebookGroups, prepareFacebookAd, submitOpenAds, checkPendingPosts, unfollowGroup, openBrowserWorkspace, isBrowserOpen } = require('./browser-scan');

const ROOT = __dirname;
const DATA_DIR = process.env.GROUPBOOK_DATA_DIR || path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'groups.json');
const WORKSPACE_FILE = path.join(DATA_DIR, 'workspace.json');
const PORT = Number(process.env.PORT || 3000);
const GRAPH_VERSION = process.env.FACEBOOK_GRAPH_VERSION || 'v27.0';
const APP_ID = process.env.FACEBOOK_APP_ID || '';
const MAX_BODY = 1024 * 1024;
const scanProfile = path.join(process.env.LOCALAPPDATA || os.homedir(), 'Groupbook',
  createHash('sha256').update(DATA_DIR).digest('hex').slice(0, 16));
let browserScan = { state: 'idle' };
let adInProgress = false;
const pendingChecks = new Map();

function readGroups() {
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return Array.isArray(parsed.groups) ? parsed.groups : [];
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    return [];
  }
}

function saveGroups(groups) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temporary = `${DATA_FILE}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ updatedAt: new Date().toISOString(), groups }, null, 2));
  fs.renameSync(temporary, DATA_FILE);
}

function sendJson(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

function parseBody(request, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      if (body === null) return;
      body += chunk;
      if (body.length > limit) {
        reject(Object.assign(new Error('Request body is too large.'), { status: 413 }));
        body = null;
      }
    });
    request.on('end', () => {
      if (body === null) return;
      try { resolve(JSON.parse(body || '{}')); }
      catch { reject(Object.assign(new Error('Invalid JSON.'), { status: 400 })); }
    });
    request.on('error', reject);
  });
}

// Lifetime totals of confirmed posts (PA) and skipped groups (S), stored in workspace.json.
function countersOf(workspace) {
  const stored = workspace?.counters ?? {};
  const read = (field) => (Number.isInteger(stored[field]) && stored[field] > 0 ? stored[field] : 0);
  return { posted: read('posted'), skipped: read('skipped') };
}

function bumpCounters(workspace, field, delta) {
  const counters = countersOf(workspace);
  counters[field] = Math.max(0, counters[field] + delta);
  workspace.counters = counters;
  return counters;
}

function readWorkspace() {
  try {
    const workspace = JSON.parse(fs.readFileSync(WORKSPACE_FILE, 'utf8'));
    workspace.counters = countersOf(workspace);
    return workspace;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { drafts: [], groups: readGroups(), queue: null, counters: { posted: 0, skipped: 0 } };
  }
}

function validDraft(draft) {
  const images = draft?.images ?? (draft?.image ? [draft.image] : []);
  return typeof draft?.id === 'string' && /^[\w-]{1,80}$/.test(draft.id) &&
    typeof draft.description === 'string' && draft.description.length <= 5000 &&
    typeof draft.price === 'string' && /^\d{1,9}\.\d{2}$/.test(draft.price) &&
    /^[A-Z]{3}$/.test(draft.currency) && Array.isArray(images) &&
    images.length >= 1 && images.length <= 8 && images.every((photo) =>
      typeof photo?.name === 'string' && typeof photo.data === 'string' &&
      photo.data.length <= 7_000_000 && /^data:image\/(png|jpeg|webp);base64,[\w+/=]+$/.test(photo.data)) &&
    images.reduce((total, photo) => total + photo.data.length, 0) <= 28_000_000;
}

function validGroup(group) {
  return typeof group?.id === 'string' && /^[\w.-]{1,200}$/.test(group.id) &&
    !['.', '..', 'feed', 'discover', 'create', 'joins'].includes(group.id.toLowerCase()) &&
    typeof group.name === 'string' && group.name.length <= 300;
}

function validQueue(queue) {
  return Boolean(queue) && (queue.draft === null || validDraft(queue.draft)) &&
    Array.isArray(queue.groups) && queue.groups.length <= 10000 &&
    queue.groups.every((group) => validGroup(group) && ['Pending', 'Skipped', 'Submitted'].includes(group.status));
}

function activeAd(workspace) {
  return workspace.drafts.find((draft) => draft.id === workspace.activeDraftId) ?? workspace.queue?.draft;
}

function mergeById(existing, incoming) {
  const merged = new Map(existing.map((item) => [item.id.toLowerCase(), item]));
  for (const item of incoming) merged.set(item.id.toLowerCase(), item);
  return [...merged.values()];
}

function writeWorkspace(workspace) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  workspace.counters = countersOf(workspace);
  const temporary = WORKSPACE_FILE + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(workspace));
  fs.renameSync(temporary, WORKSPACE_FILE);
}

const ATTEMPT_FILE = path.join(DATA_DIR, 'last-post-attempt.json');
function writeAttempt(record) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(ATTEMPT_FILE, JSON.stringify({ at: new Date().toISOString(), ...record }, null, 2));
  } catch { /* diagnostics only */ }
}

function startBrowserScan(manualGroups) {
  if (browserScan.state === 'running') return;
  const job = { state: 'running', message: 'Opening Facebook in Chrome…' };
  browserScan = job;
  scanFacebookGroups((message) => { job.message = message; })
    .then(({ groups, partial }) => {
      const workspace = readWorkspace();
      const found = groups.filter(validGroup);
      if (!found.length) throw new Error('Facebook did not return any valid group links.');
      workspace.groups = mergeById(mergeById(workspace.groups, manualGroups), found);
      writeWorkspace(workspace);
      Object.assign(job, { state: 'complete', found: found.length, partial });
    }).catch((error) => {
      Object.assign(job, {
        state: 'failed',
        message: /^(page|browserType)\./.test(error.message)
          ? 'The Facebook tab closed or did not load. Click Scan groups to try again.'
          : error.message,
      });
    });
}

async function updateWorkspace(request, response, operation) {
  const value = await parseBody(request, ['groups', 'scan-groups'].includes(operation) ? 6_000_000 : 60_000_000);
  if (adInProgress && ['queue', 'delete-draft'].includes(operation)) {
    return sendJson(response, 409, { error: 'Wait for the current Facebook action to finish before changing the queue or deleting a post.' });
  }
  const workspace = readWorkspace();
  if (operation === 'draft' && validDraft(value)) {
    workspace.drafts = mergeById(workspace.drafts, [value]);
    workspace.activeDraftId = value.id;
  } else if (operation === 'select-draft' && workspace.drafts.some((draft) => draft.id === value?.id)) {
    workspace.activeDraftId = value.id;
  } else if (operation === 'delete-draft') {
    if (!workspace.drafts.some((draft) => draft.id === value?.id)) {
      return sendJson(response, 404, { error: 'That saved post no longer exists.' });
    }
    const activeId = activeAd(workspace)?.id;
    workspace.drafts = workspace.drafts.filter((draft) => draft.id !== value.id);
    const replacement = workspace.drafts.find((draft) => draft.id === activeId) ?? workspace.drafts[0];
    if (activeId === value.id) workspace.activeDraftId = replacement?.id ?? null;
    if (workspace.queue?.draft?.id === value.id) workspace.queue.draft = replacement ?? null;
    writeWorkspace(workspace);
    return sendJson(response, 200, { queue: workspace.queue, activeDraftId: activeAd(workspace)?.id ?? null });
  } else if (operation === 'queue' && validQueue(value)) {
    workspace.queue = value;
  } else if (['groups', 'scan-groups'].includes(operation) &&
      Array.isArray(value) && value.length <= 10000 && value.every(validGroup)) {
    workspace.groups = mergeById(operation === 'groups' ? [] : workspace.groups, value);
  } else if (operation === 'import' && Array.isArray(value?.drafts) && value.drafts.every(validDraft) &&
      (!value.queue || validQueue(value.queue))) {
    workspace.drafts = mergeById(value.drafts, workspace.drafts);
    workspace.queue ??= value.queue ?? null;
  } else {
    return sendJson(response, 400, { error: 'The local database could not save this data.' });
  }
  writeWorkspace(workspace);
  return sendJson(response, 200, ['groups', 'scan-groups'].includes(operation)
    ? { groups: workspace.groups }
    : { saved: true, counters: workspace.counters });
}

async function fetchFacebookGroups(accessToken) {
  let url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/me/groups`);
  url.searchParams.set('fields', 'id,name,member_count,privacy,updated_time');
  url.searchParams.set('limit', '100');
  url.searchParams.set('access_token', accessToken);
  const groups = [];
  while (url) {
    const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
    const result = await response.json();
    if (!response.ok || result.error) {
      const message = result.error?.message || 'Facebook could not return your groups.';
      const error = new Error(message);
      error.status = response.status === 401 ? 401 : 400;
      error.facebookCode = result.error?.code;
      throw error;
    }
    groups.push(...(result.data || []));
    url = result.paging?.next ? new URL(result.paging.next) : null;
    if (groups.length > 10000) throw new Error('The group list exceeded the safety limit.');
  }
  return groups;
}

function publicConfig() {
  return { facebookAppId: APP_ID, graphVersion: GRAPH_VERSION };
}

const server = http.createServer(async (request, response) => {
  const pathname = new URL(request.url, `http://${request.headers.host || 'localhost'}`).pathname;
  try {
    if (pathname.startsWith('/api/workspace')) {
      const host = request.headers.host || '';
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host) ||
          (request.headers.origin && request.headers.origin !== `http://${host}`)) {
        return sendJson(response, 403, { error: 'Open Groupbook through its local address.' });
      }
      if (request.method === 'GET' && pathname === '/api/workspace') {
        return sendJson(response, 200, readWorkspace());
      }
      if (pathname === '/api/workspace/browser-session') {
        if (request.method === 'GET') return sendJson(response, 200, { open: isBrowserOpen() });
        if (request.method === 'POST' && request.headers['content-type']?.split(';')[0] === 'application/json') {
          await parseBody(request);
          await openBrowserWorkspace(scanProfile, 'http://' + host + '/');
          return sendJson(response, 200, { open: true });
        }
      }
      if (pathname === '/api/workspace/browser-scan') {
        if (request.method === 'GET') {
          return sendJson(response, 200, browserScan.state === 'complete'
            ? { ...browserScan, groups: readWorkspace().groups } : browserScan);
        }
        if (request.method === 'POST' && request.headers['content-type']?.split(';')[0] === 'application/json') {
          const manualGroups = await parseBody(request, 6_000_000);
          if (!isBrowserOpen()) return sendJson(response, 409, { error: 'Open the Chrome workspace first, then click Scan groups.' });
          if (!Array.isArray(manualGroups) || manualGroups.length > 10000 || !manualGroups.every(validGroup)) {
            return sendJson(response, 400, { error: 'The group links could not be read.' });
          }
          startBrowserScan(manualGroups);
          return sendJson(response, 202, browserScan);
        }
      }
      if (pathname === '/api/workspace/counter' && request.method === 'POST' &&
          request.headers['content-type']?.split(';')[0] === 'application/json') {
        const { field, delta, reset } = (await parseBody(request)) ?? {};
        if (adInProgress && reset === true) {
          return sendJson(response, 409, { error: 'Wait for the current Facebook action to finish before resetting the counters.' });
        }
        const workspace = readWorkspace();
        let counters;
        if (reset === true) {
          counters = { posted: 0, skipped: 0 };
          workspace.counters = counters;
        } else if (['posted', 'skipped'].includes(field) && Number.isInteger(delta) && Math.abs(delta) <= 1) {
          counters = bumpCounters(workspace, field, delta);
        } else {
          return sendJson(response, 400, { error: 'The posting counters could not be updated.' });
        }
        writeWorkspace(workspace);
        return sendJson(response, 200, { counters });
      }
      if (pathname === '/api/workspace/reset-queue' && request.method === 'POST' &&
          request.headers['content-type']?.split(';')[0] === 'application/json') {
        await parseBody(request);
        if (adInProgress) return sendJson(response, 409, { error: 'Wait for the current Facebook action to finish before resetting the queue.' });
        const workspace = readWorkspace();
        if (!workspace.queue) return sendJson(response, 409, { error: 'Create a posting queue before resetting its groups.' });
        workspace.queue.groups = workspace.queue.groups.map((group) => ({ ...group, status: 'Pending' }));
        writeWorkspace(workspace);
        return sendJson(response, 200, { queue: workspace.queue, counters: workspace.counters });
      }
      if (pathname === '/api/workspace/auto-post' && request.method === 'POST' &&
          request.headers['content-type']?.split(';')[0] === 'application/json') {
        await parseBody(request);
        const workspace = readWorkspace();
        const { queue } = workspace;
        if (adInProgress) return sendJson(response, 409, { error: 'A Facebook action is already running.' });
        adInProgress = true;
        try {
          const draft = activeAd(workspace);
          const postingQueue = validQueue(queue) && validDraft(draft) ? { ...queue, draft } : null;
          const result = await submitOpenAds(postingQueue, (groupId) => {
            const workspace = readWorkspace();
            workspace.queue.groups.find((group) => group.id === groupId).status = 'Submitted';
            bumpCounters(workspace, 'posted', 1);
            writeWorkspace(workspace);
          });
          const latest = readWorkspace();
          return sendJson(response, 200, { ...result, queue: latest.queue, counters: latest.counters });
        } finally {
          adInProgress = false;
        }
      }
      if (pathname === '/api/workspace/auto-post-next' && request.method === 'POST' &&
          request.headers['content-type']?.split(';')[0] === 'application/json') {
        const { draftId, groupId } = (await parseBody(request)) ?? {};
        if (adInProgress) return sendJson(response, 409, { error: 'A Facebook action is already running.' });
        if (!isBrowserOpen()) return sendJson(response, 409, { error: 'Open the Chrome workspace first, then press Post ads or R to post.' });
        const workspace = readWorkspace();
        const { queue } = workspace;
        const draft = activeAd(workspace);
        const group = queue?.groups.find((item) => item.status === 'Pending');
        const photos = draft ? (draft.images ?? [draft.image]) : [];
        if (!group || group.id !== groupId || draft?.id !== draftId ||
            !validGroup(group) || !validDraft(draft) || !draft.description.trim() || !photos.length) {
          return sendJson(response, 409, { error: 'The queue or selected post changed. Reload Groupbook before posting again.' });
        }
        const attempt = { groupId: group.id, groupName: group.name, draftId: draft.id, photoCount: photos.length };
        adInProgress = true;
        writeAttempt({ ...attempt, outcome: 'running', stage: 'prepare' });
        try {
          const result = await prepareFacebookAd(group, draft, { submit: true });
          if (!result.submitted) throw new Error('Facebook did not confirm the post. Check the open tab before retrying.');
          const updated = readWorkspace();
          const item = updated.queue?.groups.find((entry) => entry.id === group.id);
          if (item && item.status === 'Pending') {
            item.status = 'Submitted';
            bumpCounters(updated, 'posted', 1);
            writeWorkspace(updated);
          }
          writeAttempt({ ...attempt, outcome: 'submitted', stage: 'confirmed', captionMatches: result.captionMatches, attachments: result.attachments });
          const latest = readWorkspace();
          return sendJson(response, 200, { ...result, queue: latest.queue, counters: latest.counters });
        } catch (error) {
          writeAttempt({ ...attempt, outcome: error.unconfirmed ? 'unconfirmed' : 'failed',
            stage: error.stage || 'unknown', message: error.message, details: error.details ?? null });
          const latest = readWorkspace();
          if (error.unconfirmed) {
            return sendJson(response, 502, { error: error.message, stage: error.stage, unconfirmed: true, queue: latest.queue, counters: latest.counters });
          }
          return sendJson(response, 502, { error: /^(page|locator|browserContext)\./.test(error.message)
            ? 'Groupbook could not finish posting to Facebook. Check the Facebook tab before retrying.'
            : error.message, stage: error.stage, queue: latest.queue, counters: latest.counters });
        } finally {
          adInProgress = false;
        }
      }
      if (pathname === '/api/workspace/remove-group' && request.method === 'POST' &&
          request.headers['content-type']?.split(';')[0] === 'application/json') {
        const { groupId } = (await parseBody(request)) ?? {};
        if (adInProgress) return sendJson(response, 409, { error: 'A Facebook action is already running.' });
        if (!isBrowserOpen()) return sendJson(response, 409, { error: 'Open the Chrome workspace first, then use Remove & unfollow.' });
        const workspace = readWorkspace();
        const group = workspace.queue?.groups.find((item) => item.status === 'Pending');
        if (!group || group.id !== groupId || !validGroup(group)) {
          return sendJson(response, 409, { error: 'The queue changed. Reload Groupbook before removing a group.' });
        }
        adInProgress = true;
        try {
          let unfollowed = false;
          let warning = null;
          try {
            await unfollowGroup(group);
            unfollowed = true;
          } catch (error) {
            warning = error.message;
          }
          const updated = readWorkspace();
          updated.queue.groups = updated.queue.groups.filter((item) => item.id !== group.id);
          if (!updated.queue.groups.length) updated.queue = null;
          updated.groups = (updated.groups ?? []).filter((item) => item.id.toLowerCase() !== group.id.toLowerCase());
          writeWorkspace(updated);
          return sendJson(response, 200, {
            queue: updated.queue, groups: updated.groups, unfollowed, warning, counters: updated.counters,
            removed: { id: group.id, name: group.name },
          });
        } finally {
          adInProgress = false;
        }
      }
      if (pathname === '/api/workspace/pending-posts' && request.method === 'POST' &&
          request.headers['content-type']?.split(';')[0] === 'application/json') {
        const { groupId } = (await parseBody(request)) ?? {};
        const group = readWorkspace().queue?.groups.find((item) => item.id === groupId && item.status === 'Pending');
        if (!validGroup(group)) return sendJson(response, 409, { error: 'Select a pending queue group before checking its Facebook posts.' });
        if (!pendingChecks.has(groupId)) {
          pendingChecks.set(groupId, checkPendingPosts(group).finally(() => pendingChecks.delete(groupId)));
        }
        return sendJson(response, 200, await pendingChecks.get(groupId));
      }
      if (pathname === '/api/workspace/post-ad' && request.method === 'POST' &&
          request.headers['content-type']?.split(';')[0] === 'application/json') {
        const { draftId, groupId } = (await parseBody(request)) ?? {};
        const workspace = readWorkspace();
        const { queue } = workspace;
        const draft = activeAd(workspace);
        const group = queue?.groups.find((item) => item.status === 'Pending');
        if (!group || group.id !== groupId || draft?.id !== draftId ||
            !validGroup(group) || !validDraft(draft)) {
          return sendJson(response, 409, { error: 'The queue or selected post changed. Reload Groupbook before opening the next ad.' });
        }
        if (adInProgress) return sendJson(response, 409, { error: 'An ad is already being prepared in Chrome.' });
        adInProgress = true;
        try {
          return sendJson(response, 200, await prepareFacebookAd(group, draft));
        } catch (error) {
          return sendJson(response, 502, { error: /^(page|locator|browserContext)\./.test(error.message)
            ? 'Groupbook could not finish preparing the draft. Check the Facebook tab before retrying.'
            : error.message });
        } finally {
          adInProgress = false;
        }
      }
      const operation = /^\/api\/workspace\/(draft|select-draft|delete-draft|queue|groups|scan-groups|import)$/.exec(pathname)?.[1];
      if (request.method === 'POST' && operation &&
          request.headers['content-type']?.split(';')[0] === 'application/json') {
        return await updateWorkspace(request, response, operation);
      }
    }
    if (request.method === 'GET' && pathname === '/api/config') return sendJson(response, 200, publicConfig());
    if (request.method === 'GET' && pathname === '/api/groups') {
      return sendJson(response, 200, { groups: readGroups() });
    }
    if (request.method === 'POST' && pathname === '/api/scan') {
      const { accessToken } = await parseBody(request);
      if (typeof accessToken !== 'string' || accessToken.length < 20 || accessToken.length > 10000) {
        return sendJson(response, 400, { error: 'Connect to Facebook first, then try scanning again.' });
      }
      try {
        const groups = await fetchFacebookGroups(accessToken);
        const saved = groups.map((group) => ({
          id: String(group.id),
          name: String(group.name || 'Unnamed group'),
          memberCount: Number.isFinite(Number(group.member_count)) ? Number(group.member_count) : null,
          privacy: String(group.privacy || 'Unknown'),
          updatedAt: group.updated_time || null,
          scannedAt: new Date().toISOString(),
        }));
        saveGroups(saved);
        return sendJson(response, 200, { groups: saved, scannedAt: saved[0]?.scannedAt || new Date().toISOString() });
      } catch (error) {
        return sendJson(response, error.status || 502, {
          error: error.facebookCode === 10 || error.facebookCode === 200
            ? 'Facebook did not grant access to these groups. Check that your app has the required user_groups permission and that Meta has approved it for your account.'
            : error.message,
        });
      }
    }
    if (request.method === 'GET' && ['/', '/groups'].includes(pathname)) {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return response.end(fs.readFileSync(path.join(ROOT, pathname === '/' ? 'index.html' : 'groups.html')));
    }
    if (request.method === 'GET' && pathname === '/posting.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      return response.end(fs.readFileSync(path.join(ROOT, 'posting.js')));
    }
    sendJson(response, 404, { error: 'Not found.' });
  } catch (error) {
    if (!response.headersSent) sendJson(response, error.status || 500, { error: error.message || 'Something went wrong.' });
  }
});

if (require.main === module) {
  server.listen(PORT, '127.0.0.1', () => console.log(`Group dashboard is running at http://127.0.0.1:${PORT}`));
}

module.exports = { server, readGroups, saveGroups, fetchFacebookGroups };
