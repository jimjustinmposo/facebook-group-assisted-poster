document.addEventListener('groupbook:request', async (event) => {
  if (location.pathname !== '/' || window.top !== window) return;
  const message = event.detail;
  if (!['groupbook:ping', 'groupbook:prepare', 'groupbook:scan'].includes(message?.type)) return;

  const reply = (result) => document.dispatchEvent(new CustomEvent('groupbook:response', {
    detail: { requestId: message.requestId, ...result },
  }));

  let result;
  try {
    const pending = chrome.runtime.sendMessage(message);
    reply({ accepted: true });
    result = await pending;
  } catch {
    result = { error: 'The extension connection was interrupted. Reload Groupbook Draft Assistant in Chrome Extensions, then refresh this page.' };
  }
  reply(result ?? { error: 'The extension did not return a result. Reload it in Chrome Extensions, then refresh Groupbook.' });
});
