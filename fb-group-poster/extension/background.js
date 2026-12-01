importScripts('read-groups.js');

function handleRequest(message, sender, respond) {
  if (!['groupbook:ping', 'groupbook:prepare', 'groupbook:scan'].includes(message?.type) || !sender.url ||
      !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/$/.test(sender.url)) return;
  if (message.type === 'groupbook:ping') {
    respond({ connected: true });
    return;
  }
  const operation = message.type === 'groupbook:scan' ? scanGroups() : openDraft(message);
  operation.then(respond, () => respond({ error: 'Could not access Facebook. Check that you are signed in and try again.' }));
  return true;
}

chrome.runtime.onMessage.addListener(handleRequest);
chrome.action.onClicked.addListener(() => chrome.tabs.create({ url: chrome.runtime.getURL('scan.html') }));
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== 'groupbook:toolbar-scan' || sender.url !== chrome.runtime.getURL('scan.html')) return;
  scanGroups().then(respond, () => respond({ error: 'Could not access Facebook. Check that you are signed in and try again.' }));
  return true;
});
chrome.runtime.onMessageExternal.addListener((message, sender, respond) => {
  if (sender.frameId !== 0 ||
      !['http://127.0.0.1:3000/', 'http://localhost:3000/'].includes(sender.url)) return;
  return handleRequest(message, sender, respond);
});

async function waitForTab(tabId) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if ((await chrome.tabs.get(tabId)).status === 'complete') return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

async function scanGroups() {
  const tab = await chrome.tabs.create({ url: 'https://www.facebook.com/groups/joins/' });
  if (!await waitForTab(tab.id)) return { error: 'Facebook is still loading. Try Scan groups again once it opens.' };
  const groups = new Map();
  const deadline = Date.now() + 60000;
  const initialWait = Date.now() + 10000;
  let stable = 0;
  while (Date.now() < deadline && stable < 8) {
    const previous = groups.size;
    const [execution] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: readJoinedGroupsPage });
    const page = execution?.result;
    if (!page || page.error) {
      if (groups.size) break;
      return { error: page?.error || 'Facebook did not return a group list.' };
    }
    for (const group of page.groups) {
      const key = group.id.toLowerCase();
      if (!groups.has(key) || groups.get(key).name === group.id) groups.set(key, group);
    }
    if (!groups.size && Date.now() >= initialWait) break;
    stable = page.atEnd && previous === groups.size ? stable + 1 : 0;
    if (!groups.size) stable = 0;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (groups.size === 0) return { error: 'No group links were found. Check the joined-groups tab Facebook opened.' };
  return { groups: [...groups.values()], partial: stable < 8 };
}

async function openDraft({ group, caption, images, image }) {
  const photos = images ?? (image ? [image] : []);
  if (!/^[\w.-]+$/.test(group) || typeof caption !== 'string' || caption.length > 6000 ||
      !Array.isArray(photos) || photos.length < 1 || photos.length > 8 ||
      !photos.every((photo) => typeof photo === 'string' && photo.length <= 7_000_000 &&
        /^data:image\/(png|jpeg|webp);base64,[\w+/=]+$/.test(photo)) ||
      photos.reduce((total, photo) => total + photo.length, 0) > 28_000_000) {
    return { error: 'The group or draft could not be read.' };
  }

  const url = new URL('https://www.facebook.com/groups/' + group + '/');
  const tab = await chrome.tabs.create({ url: url.href });
  // A new tab initially has a pending navigation. Only inject after its group URL loads.
  if (await waitForTab(tab.id)) {
      try {
        const [execution] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: fillComposer,
          args: [url.pathname, caption, photos],
        });
        return execution?.result ?? { error: 'The group opened. Use Copy caption and Download image if needed.' };
      } catch {
        // Login and access checkpoints may open outside the group route.
        return { error: 'Sign in to Facebook or check group access, then retry. You can also use Copy caption and Download image.' };
      }
  }
  return { error: 'The Facebook tab opened but did not finish loading. Check it before retrying.' };
}

async function fillComposer(groupPath, caption, photos) {
  const correctGroup = () => location.origin === 'https://www.facebook.com' &&
    [groupPath, groupPath.slice(0, -1)].includes(location.pathname);
  if (!correctGroup()) return { error: 'Check Facebook sign-in and group access, then retry.' };

  async function waitFor(find) {
    const deadline = Date.now() + 4500;
    while (correctGroup() && Date.now() < deadline) {
      const match = find();
      if (match) return match;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }

  function visible(elements) {
    return Array.from(elements).filter((element) => element.getClientRects().length);
  }

  const trigger = await waitFor(() => visible(document.querySelectorAll('[role="button"], button'))
    .find((element) => /^(write something[. …]*|create post)$/i.test(
      (element.getAttribute('aria-label') || element.textContent).trim())));
  if (!trigger || !correctGroup()) return { error: 'The group opened. Open its composer and use Copy caption and Download image to finish.' };
  trigger.click();

  const composer = await waitFor(() => {
    const dialogs = visible(document.querySelectorAll('[role="dialog"]'));
    return dialogs.find((dialog) => visible(dialog.querySelectorAll('[contenteditable="true"][role="textbox"]')).length === 1);
  });
  if (!composer || !correctGroup()) return { error: 'The composer could not be found. Use Copy caption and Download image to finish.' };

  const editor = visible(composer.querySelectorAll('[contenteditable="true"][role="textbox"]'))[0];
  editor.focus();
  if (editor.textContent) {
    return { error: 'Check the composer and use Copy caption and Download image to finish.' };
  }

  // Give Facebook's editor the complete plain-text caption as one paste.
  const clipboard = new DataTransfer();
  clipboard.setData('text/plain', caption);
  const paste = new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true });
  editor.dispatchEvent(paste);
  if (!editor.textContent && paste.defaultPrevented) await new Promise((resolve) => setTimeout(resolve, 100));
  if (!editor.textContent && !document.execCommand('insertText', false, caption)) {
    return { error: 'The caption could not be entered. Use Copy caption to paste it into Facebook.' };
  }

  const photo = visible(composer.querySelectorAll('[aria-label]'))
    .find((element) => /^photo\s*\/\s*video$/i.test(element.getAttribute('aria-label')));
  if (photo && !composer.querySelector('input[type="file"]')) photo.click();
  const input = await waitFor(() => Array.from(composer.querySelectorAll('input[type="file"]'))
    .find((element) => (photos.length === 1 || element.multiple) && /image|\.jpe?g|\.png|\.webp/i.test(element.accept)));
  if (!input || !correctGroup()) return { error: 'The caption was entered. Download and attach the photos in Facebook.' };

  const transfer = new DataTransfer();
  photos.forEach((image, index) => {
    const [, mimeType, encoded] = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(image);
    const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
    transfer.items.add(new File([bytes], 'groupbook-' + (index + 1) + '.' + mimeType.split('/')[1], { type: mimeType }));
  });
  input.files = transfer.files;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return { message: 'Review the caption and photos in Facebook, then publish there.' };
}
