function readJoinedGroupsPage() {
  if (location.origin !== 'https://www.facebook.com' || !/^\/groups\/joins\/?$/.test(location.pathname)) {
    return { error: 'Open Facebook and sign in in this Chrome profile, then try Scan groups again.' };
  }
  const main = document.querySelector('main, [role="main"]');
  let expectedCount = 0;
  for (const heading of main?.querySelectorAll('h1,h2,h3,[role="heading"]') ?? []) {
    const count = /groups (?:you[’']ve joined|you manage)\s*\(([\d,]+)\)/i.exec(heading.textContent)?.[1];
    if (count) expectedCount += Number(count.replaceAll(',', ''));
  }
  const groups = [];
  const scrollAreas = new Set([document.scrollingElement]);
  for (const link of main?.querySelectorAll('a[href]') ?? []) {
    const url = new URL(link.href);
    const id = /^\/groups\/([\w.-]{1,200})\/?$/.exec(url.pathname)?.[1];
    if (url.origin !== location.origin || !id ||
        ['.', '..', 'feed', 'discover', 'create', 'joins'].includes(id.toLowerCase()) ||
        !link.getClientRects().length) continue;
    const name = (link.innerText.trim() || link.getAttribute('aria-label')?.trim() || id).slice(0, 300);
    groups.push({ id, name });
    for (let parent = link.parentElement; parent; parent = parent.parentElement) {
      if (parent.scrollHeight > parent.clientHeight && /^(auto|scroll)$/.test(getComputedStyle(parent).overflowY)) {
        scrollAreas.add(parent);
      }
    }
  }
  let atEnd = true;
  for (const area of scrollAreas) {
    if (!area || area.scrollHeight - area.clientHeight - area.scrollTop < 3) continue;
    atEnd = false;
    area.scrollTop += Math.max(240, area.clientHeight * 0.8);
  }
  return { groups, atEnd, expectedCount };
}

if (typeof module !== 'undefined') module.exports = { readJoinedGroupsPage };
