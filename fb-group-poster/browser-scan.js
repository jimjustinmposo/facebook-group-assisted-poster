const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require('playwright-core');
const { readJoinedGroupsPage } = require('./extension/read-groups');

const joinedUrl = 'https://www.facebook.com/groups/joins/';
const isJoined = (value) => /^https:\/\/www\.facebook\.com\/groups\/joins\/?(?:[?#].*)?$/.test(value);
const needsLogin = (value) => /^https:\/\/www\.facebook\.com\/(?:login(?:\.php)?|checkpoint|two_step_verification)(?:[/?#]|$)/.test(value);
let browserPromise;

async function getBrowser(profile) {
  if (!browserPromise) {
    browserPromise = chromium.launchPersistentContext(profile, {
      channel: process.env.GROUPBOOK_BROWSER || 'chrome',
      headless: false,
      viewport: null,
      timeout: 20000,
    }).then((context) => {
      context.once('close', () => { browserPromise = undefined; });
      return context;
    }).catch(() => {
      browserPromise = undefined;
      throw new Error('Groupbook could not open its Chrome workspace. Check that Chrome is installed, then retry.');
    });
  }
  return browserPromise;
}

function isBrowserOpen() {
  return Boolean(browserPromise);
}

async function openBrowserWorkspace(profile, localUrl) {
  const context = await getBrowser(profile);
  const pages = context.pages();
  const page = pages.find((item) => item.url() === localUrl) ??
    pages.find((item) => item.url() === 'about:blank') ?? await context.newPage();
  if (page.url() !== localUrl) await page.goto(localUrl, { waitUntil: 'domcontentloaded', timeout: 10000 });
  await page.bringToFront();
}

function currentBrowser() {
  if (!browserPromise) {
    throw new Error('Open the Chrome workspace first and keep it open. Groupbook will add Facebook tabs to that window.');
  }
  return browserPromise;
}

async function collectGroups(page, progress, { pause = delay, time = Date.now } = {}) {
  const groups = new Map();
  const deadline = time() + 180000;
  const initialWait = time() + 20000;
  let stable = 0;
  while (!page.isClosed() && time() < deadline) {
    if (!isJoined(page.url())) break;
    const batch = await page.evaluate(readJoinedGroupsPage);
    if (batch.error) break;
    const previous = groups.size;
    for (const group of batch.groups) {
      const key = group.id.toLowerCase();
      if (!groups.has(key) || groups.get(key).name === groups.get(key).id) groups.set(key, group);
    }
    if (groups.size !== previous) progress('Scanning Facebook… ' + groups.size + ' links found.');
    if (!groups.size && time() >= initialWait) break;
    const countReached = !batch.expectedCount || groups.size >= batch.expectedCount;
    if (batch.atEnd && groups.size && previous === groups.size) stable += 1;
    else stable = 0;
    if (stable >= (countReached ? 10 : 25)) return { groups: [...groups.values()], partial: !countReached };
    await pause(600);
  }
  if (!groups.size) throw new Error('No group links were found. Check that the Facebook tab shows your joined groups.');
  return { groups: [...groups.values()], partial: true };
}

async function scanFacebookGroups(progress) {
  const context = await currentBrowser();
  const page = await context.newPage();
  await page.bringToFront();
  await page.goto(joinedUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  if (!isJoined(page.url())) {
    progress('Sign in to Facebook in the Chrome tab that opened. Groupbook will continue automatically.');
    let attemptedReturn = false;
    const deadline = Date.now() + 300000;
    while (!isJoined(page.url()) && Date.now() < deadline && !page.isClosed()) {
      const current = new URL(page.url());
      if (!attemptedReturn && current.origin === 'https://www.facebook.com' && !needsLogin(current.href)) {
        const loginForm = await page.locator('input[type="password"]').first().isVisible();
        if (!loginForm) {
          attemptedReturn = true;
          await page.goto(joinedUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        }
      }
      if (!isJoined(page.url())) await delay(1000);
    }
  }
  if (page.isClosed()) throw new Error('The Facebook tab was closed. Click Scan groups to open it again.');
  if (!isJoined(page.url())) throw new Error('Facebook sign-in did not finish. Sign in and click Scan groups again.');
  progress('Scanning the joined-groups list…');
  return collectGroups(page, progress);
}

async function prepareFacebookAd(group, draft, options = {}) {
  const context = await currentBrowser();
  const caption = draft.description + '\n\nPrice: ' + draft.currency + ' ' + draft.price;
  const photos = draft.images ?? [draft.image];
  const files = photos.map(({ data }, index) => {
    const [, mimeType, encoded] = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(data);
    return {
      name: 'groupbook-' + (index + 1) + '.' + mimeType.split('/')[1],
      mimeType,
      buffer: Buffer.from(encoded, 'base64'),
    };
  });

  const page = await context.newPage();
  const destination = new URL('https://www.facebook.com/groups/' + group.id + '/');
  await page.bringToFront();
  await page.goto(destination.href, { waitUntil: 'domcontentloaded', timeout: 30000 });

  function verifyDestination() {
    const current = new URL(page.url());
    if (current.origin !== destination.origin ||
        current.pathname.replace(/\/$/, '').toLowerCase() !== destination.pathname.slice(0, -1).toLowerCase()) {
      throw new Error('Facebook opened a different page. Sign in if prompted, or check the saved group link, then try Post ads again.');
    }
  }

  verifyDestination();
  const trigger = page.getByRole('button', { name: /^(write something[. …]*|create post)$/i }).first();
  await trigger.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {
    throw new Error('Facebook opened the group, but Groupbook could not find its post composer. Check whether you can post in that group.');
  });
  verifyDestination();
  await trigger.click({ timeout: 5000 });
  const editable = page.locator('[contenteditable="true"][role="textbox"]:visible');
  const composer = page.getByRole('dialog').filter({ has: editable }).last();
  const editor = composer.locator('[contenteditable="true"][role="textbox"]:visible');
  await editor.waitFor({ state: 'visible', timeout: 10000 });
  verifyDestination();
  if (await editor.textContent({ timeout: 5000 })) {
    throw new Error('The Facebook composer already contains text. Check the draft before making changes.');
  }
  await editor.focus({ timeout: 5000 });
  await page.keyboard.insertText(caption);
  const renderedCaption = await editor.innerText({ timeout: 5000 });

  const input = composer.locator('input[type="file"]')
    .and(composer.locator('input[accept*="image"], input[accept*=".jpg"], input[accept*=".png"], input[accept*=".jpeg"], input:not([accept])'))
    .and(composer.locator(files.length > 1 ? 'input[multiple]' : 'input')).first();
  if (!await input.count()) {
    const photoButton = composer.getByRole('button', { name: /^(add )?photo\s*\/\s*video$/i }).first();
    if (await photoButton.isVisible()) await photoButton.click({ timeout: 5000 });
  }
  await input.waitFor({ state: 'attached', timeout: 7000 }).catch(() => {
    throw new Error('The Facebook composer opened, but Groupbook could not find its photo picker. Use Facebook’s photo button to attach your photos.');
  });
  verifyDestination();
  // In submit mode, capture the input node before the files are set: if Facebook re-renders
  // the composer afterwards, this handle still reports the files that were handed to it.
  const inputHandle = options.submit ? await input.elementHandle({ timeout: 5000 }).catch(() => null) : null;
  await input.setInputFiles(files, { timeout: 10000 });
  const prepared = {
    photoCount: files.length,
    captionMatches: renderedCaption.replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ') === caption,
  };
  if (!options.submit) return prepared;
  return await submitPreparedAd(page, composer, input, inputHandle, destination, verifyDestination, prepared, files.length);
}

function attemptError(stage, message, details) {
  const error = new Error(message);
  error.stage = stage;
  error.details = details;
  return error;
}

// Facebook may keep the picked files on the input, clear the input after reading it,
// or detach the input after a re-render. Confirm the photos through whichever signal is present.
async function readAttachmentState(page, inputHandle, input) {
  const inputFiles = await inputHandle?.evaluate((node) => (node.files ? node.files.length : 0)).catch(() => null) ?? null;
  const liveFiles = await input.evaluate((node) => (node.files ? node.files.length : 0)).catch(() => null);
  const previews = await page.evaluate(() => {
    const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter((node) => node.getClientRects().length);
    const roots = dialogs.length ? dialogs : [document];
    let count = 0;
    for (const root of roots) {
      for (const image of root.querySelectorAll('img')) {
        const src = image.getAttribute('src') || '';
        if (src.startsWith('blob:') || src.startsWith('data:image')) count += 1;
      }
      for (const node of root.querySelectorAll('[style*="background-image"]')) {
        if (/url\(["']?blob:/.test(node.style.backgroundImage || '')) count += 1;
      }
    }
    return count;
  }).catch(() => null);
  return { inputFiles, liveFiles, previews, confirmed: Math.max(inputFiles ?? 0, liveFiles ?? 0, previews ?? 0) };
}

async function submitPreparedAd(page, composer, input, inputHandle, destination, verifyDestination, prepared, photoCount) {
  verifyDestination();
  if (!prepared.captionMatches) {
    throw attemptError('caption', 'Facebook changed the caption text. Review the open draft before posting it manually.', prepared);
  }
  const attachmentDeadline = Date.now() + 30000;
  let attachments = await readAttachmentState(page, inputHandle, input);
  while (attachments.confirmed < photoCount && Date.now() < attachmentDeadline && !page.isClosed()) {
    await delay(300);
    attachments = await readAttachmentState(page, inputHandle, input);
  }
  if (attachments.confirmed < photoCount) {
    throw attemptError('attachments',
      'Not all ' + photoCount + ' photo(s) were confirmed in Facebook (' + attachments.confirmed +
      ' detected). Check the open draft before posting it manually.', attachments);
  }
  const post = composer.getByRole('button', { name: 'Post', exact: true });
  const readyDeadline = Date.now() + 30000;
  let count = 0;
  let target = null;
  while (Date.now() < readyDeadline && !page.isClosed()) {
    count = await post.count().catch(() => 0);
    for (let index = 0; index < count && !target; index += 1) {
      const candidate = post.nth(index);
      const visible = await candidate.isVisible().catch(() => false);
      if (visible && await candidate.isEnabled({ timeout: 2000 }).catch(() => false)) target = candidate;
    }
    if (target) break;
    await delay(250);
  }
  if (!target) {
    throw attemptError('post-button',
      'Facebook did not make the Post button ready (' + count + ' matching button(s) found). Check the open tab before trying again.',
      { postButtonCount: count });
  }
  verifyDestination();
  let clicked = false;
  try {
    await target.click({ timeout: 5000 });
    clicked = true;
    const composerHandle = await composer.elementHandle({ timeout: 2000 });
    await composerHandle.waitForElementState('hidden', { timeout: 30000 });
    verifyDestination();
  } catch (error) {
    if (clicked) {
      const unconfirmed = attemptError('confirm',
        'Facebook may not have accepted the post. Check the open tab before retrying; the queue was not updated.',
        { cause: error.message });
      unconfirmed.unconfirmed = true;
      throw unconfirmed;
    }
    throw attemptError('post-click', error.message, { cause: error.message });
  }
  return { ...prepared, photoCount, submitted: true, attachments };
}

async function submitOpenAds(queue, recordSubmission) {
  const context = await currentBrowser();
  const caption = queue && queue.draft.description + '\n\nPrice: ' + queue.draft.currency + ' ' + queue.draft.price;
  const groups = new Map((queue?.groups ?? []).filter((group) => group.status === 'Pending')
    .map((group) => [group.id.toLowerCase(), group]));
  const result = { submitted: 0, skipped: 0, unconfirmed: [] };
  for (const page of context.pages()) {
    const destination = new URL(page.url());
    const id = /^\/groups\/([\w.-]+)(?:\/|$)/i.exec(destination.pathname)?.[1].toLowerCase();
    if (!id || ['feed', 'discover', 'joins', 'create'].includes(id) ||
        destination.origin !== 'https://www.facebook.com' || page.isClosed()) continue;
    const group = groups.get(id);

    const editorSelector = '[contenteditable="true"]:visible';
    const dialogs = page.getByRole('dialog').filter({ has: page.getByText('Create post', { exact: true }) });
    let clicked = false;
    try {
      await page.bringToFront();
      if (await dialogs.count() !== 1) { result.skipped += 1; continue; }
      const post = dialogs.getByRole('button', { name: 'Post', exact: true });
      if (await post.count() !== 1 || !await post.isEnabled({ timeout: 2000 })) {
        result.skipped += 1;
        continue;
      }
      const visibleCaption = group
        ? await dialogs.locator(editorSelector).first().innerText({ timeout: 2000 }).catch(() => '')
        : '';
      const composer = await dialogs.elementHandle({ timeout: 2000 });
      if (page.url() !== destination.href) { result.skipped += 1; continue; }
      clicked = true;
      await post.click({ timeout: 5000 });
      await composer.waitForElementState('hidden', { timeout: 15000 });
      if (new URL(page.url()).origin !== destination.origin) throw new Error('Facebook changed pages.');
      result.submitted += 1;
      if (group && visibleCaption.replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ') === caption) {
        recordSubmission(group.id);
        groups.delete(id);
      }
    } catch {
      if (clicked) {
        result.unconfirmed.push(group?.name ?? destination.pathname);
        continue;
      }
      result.skipped += 1;
    }
  }
  return result;
}

async function checkPendingPosts(group) {
  const context = await currentBrowser();
  const page = await context.newPage();
  try {
    const target = new URL('https://www.facebook.com/groups/' + group.id + '/my_pending_content/');
    await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: 20000 });
    const deadline = Date.now() + 9000;
    while (!page.isClosed() && Date.now() < deadline) {
      const current = new URL(page.url());
      if (current.origin !== target.origin ||
          current.pathname.replace(/\/$/, '').toLowerCase() !== target.pathname.slice(0, -1).toLowerCase()) break;
      const empty = page.getByText(/^No posts to show[.!]?$/i);
      if (await empty.filter({ visible: true }).count()) return { count: 0 };
      const count = await page.evaluate(readPendingPostCount);
      if (count !== null) return { count };
      await delay(400);
    }
    return { count: null };
  } catch {
    return { count: null };
  } finally {
    await page.close().catch(() => {});
  }
}

async function unfollowGroup(group) {
  const context = await currentBrowser();
  const page = await context.newPage();
  const destination = new URL('https://www.facebook.com/groups/' + group.id + '/');
  await page.bringToFront();
  await page.goto(destination.href, { waitUntil: 'domcontentloaded', timeout: 30000 });

  function verifyDestination() {
    const current = new URL(page.url());
    if (current.origin !== destination.origin ||
        current.pathname.replace(/\/$/, '').toLowerCase() !== destination.pathname.slice(0, -1).toLowerCase()) {
      throw attemptError('unfollow', 'Facebook opened a different page. Sign in if prompted, then try Remove & unfollow again.');
    }
  }

  verifyDestination();
  const joined = page.getByRole('button', { name: /^joined/i }).first();
  await joined.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {
    throw attemptError('unfollow', 'Groupbook could not find the Joined button on that group page.');
  });
  verifyDestination();
  await joined.click({ timeout: 5000 }).catch(() => {
    throw attemptError('unfollow', 'Groupbook could not open the membership menu on that group page.');
  });
  const menu = page.locator('[role="menu"]');
  let unfollow = menu.getByText('Unfollow', { exact: true }).first();
  if (!await unfollow.count().catch(() => 0)) {
    const direct = page.getByText('Unfollow', { exact: true }).first();
    if (await direct.count().catch(() => 0)) unfollow = direct;
  }
  await unfollow.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {
    throw attemptError('unfollow', 'Facebook did not offer an Unfollow option for that group.');
  });
  verifyDestination();
  await unfollow.click({ timeout: 5000 }).catch(() => {
    throw attemptError('unfollow', 'Groupbook could not click Unfollow on that group page.');
  });
  await unfollow.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});
  return { unfollowed: true };
}

function readPendingPostCount() {
  const main = document.querySelector('main, [role="main"]');
  if (!main) return null;
  const visible = (element) => element.getClientRects().length > 0;
  const labels = [...main.querySelectorAll('h1, h2, h3, [role="heading"], [role="tab"], button, [role="button"]')]
    .filter(visible).map((element) => (element.getAttribute('aria-label') || element.innerText || '').trim());
  for (const label of labels) {
    const match = /^(?:pending(?: posts?)?\s*[:(]?\s*([\d,]+)\)?|(?:you have\s+)?([\d,]+)\s+pending posts?)$/i.exec(label);
    if (match) return Number((match[1] ?? match[2]).replaceAll(',', ''));
  }
  const pendingList = main.querySelector('[role="feed"][aria-label*="pending" i], [role="list"][aria-label*="pending" i]');
  const sizes = new Set([...pendingList?.querySelectorAll('[aria-setsize]') ?? []]
    .filter(visible).map((item) => Number(item.getAttribute('aria-setsize'))).filter((size) => size > 0));
  if (sizes.size === 1) return sizes.values().next().value;
  const text = main.innerText;
  if (/^\s*(?:you have no pending posts|you don[’']t have any pending posts|no (?:pending posts(?: to show)?|posts to show))[.!]?\s*$/im.test(text)) return 0;
  return null;
}

module.exports = { scanFacebookGroups, collectGroups, prepareFacebookAd, submitOpenAds, checkPendingPosts, unfollowGroup, openBrowserWorkspace, isBrowserOpen };
