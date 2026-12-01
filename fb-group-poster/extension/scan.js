const scan = document.getElementById('scan');
const status = document.getElementById('status');

scan.addEventListener('click', async () => {
  scan.disabled = true;
  status.textContent = 'Scanning your joined groups in Facebook…';
  try {
    const result = await chrome.runtime.sendMessage({ type: 'groupbook:toolbar-scan' });
    if (!result?.groups?.length) throw new Error(result?.error || 'No group links were returned.');
    document.getElementById('links').value = result.groups
      .map(({ id }) => 'https://www.facebook.com/groups/' + id + '/').join('\n');
    document.getElementById('results').hidden = false;
    status.textContent = 'Found ' + result.groups.length + ' links. Opening Groupbook to save them.' +
      (result.partial ? ' Facebook was still loading when the scan ended.' : '');
    const target = new URL('http://127.0.0.1:3000/');
    target.hash = new URLSearchParams({ 'import-groups': JSON.stringify(result.groups) }).toString();
    await chrome.tabs.create({ url: target.href });
  } catch (error) {
    status.textContent = error.message;
  } finally {
    scan.disabled = false;
  }
});
