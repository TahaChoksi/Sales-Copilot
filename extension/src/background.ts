chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id || !tab.url?.startsWith("https://meet.google.com/")) return;
  const url = chrome.runtime.getURL(`capture.html?tab=${tab.id}&meeting=${encodeURIComponent(new URL(tab.url).pathname)}`);
  const existing = (await chrome.tabs.query({url: chrome.runtime.getURL("capture.html*")})).find(page => page.url === url);
  if (existing?.id) await chrome.tabs.update(existing.id, {active: true});
  else await chrome.tabs.create({url});
});
