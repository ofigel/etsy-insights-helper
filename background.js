// background.js — service worker for toolbar button toggle
chrome.action.onClicked.addListener((tab) => {
  if (!tab.id) return;
  chrome.tabs.sendMessage(tab.id, { action: 'togglePanel' });
});
