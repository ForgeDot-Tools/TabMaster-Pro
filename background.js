/**
 * ForgeTabs — Background Service Worker
 * Handles tab events, alarms, context menus, and auto-grouping.
 */

import { getSettings, getTabActivity, updateTabActivity, pruneTabActivity, popProgrammaticTab, markTabAsManuallyGrouped, forgetManuallyGroupedTab, getSnoozedTabs, removeSnoozedTab, saveSnoozedTab } from './utils/storage.js';
import { autoGroupByDomain, getDomain, collapseAllExceptActive, hibernateTabs } from './utils/tabManager.js';
import { saveCurrentSession } from './utils/sessionManager.js';

// ─── Context Menus ───────────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(async () => {
  // Create context menu items safely
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'tabmaster-group-all',
      title: 'ForgeTabs: Group all tabs by domain',
      contexts: ['action'],
    });
    chrome.contextMenus.create({
      id: 'tabmaster-save-session',
      title: 'ForgeTabs: Save current session',
      contexts: ['action'],
    });
    chrome.contextMenus.create({
      id: 'tabmaster-open-sidepanel',
      title: 'ForgeTabs: Open Side Panel',
      contexts: ['action'],
    });
    chrome.contextMenus.create({
      id: 'tabmaster-settings',
      title: 'ForgeTabs: Open settings',
      contexts: ['action'],
    });
  });

  // Set up recurring alarms
  chrome.alarms.create('tabmaster-stale-check', { periodInMinutes: 60 });
  chrome.alarms.create('tabmaster-activity-prune', { periodInMinutes: 30 });
  chrome.alarms.create('tabmaster-memory-check', { periodInMinutes: 5 });
  chrome.alarms.create('tabmaster-snooze-check', { periodInMinutes: 1 });

  console.log('[ForgeTabs] Installed & initialized.');
});

// ─── Context Menu Handler ────────────────────────────────────────────────────

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const windowId = tab?.windowId || chrome.windows.WINDOW_ID_CURRENT;
  switch (info.menuItemId) {
    case 'tabmaster-group-all':
      await autoGroupByDomain(windowId, true);
      break;
    case 'tabmaster-save-session':
      await saveCurrentSession(`Auto-save ${new Date().toLocaleString()}`, windowId);
      showNotification('Session Saved', 'Your current tabs have been saved as a session.');
      break;
    case 'tabmaster-open-sidepanel':
      if (chrome.sidePanel && windowId) {
        await chrome.sidePanel.open({ windowId });
      }
      break;
    case 'tabmaster-settings':
      chrome.runtime.openOptionsPage();
      break;
  }
});

// ─── Keyboard Shortcuts (chrome.commands) ───────────────────────────────────

chrome.commands?.onCommand.addListener(async (command) => {
  const win = await chrome.windows.getLastFocused();
  const windowId = win?.id;
  if (!windowId) return;

  const settings = await getSettings();

  switch (command) {
    case 'auto-group-tabs': {
      const results = await autoGroupByDomain(windowId, true);
      if (settings.notificationsEnabled) {
        showNotification('🗂️ Tabs Grouped', `Organized into ${results.length} group(s).`);
      }
      break;
    }
    case 'hibernate-tabs': {
      const count = await hibernateTabs(windowId);
      if (settings.notificationsEnabled) {
        showNotification('💤 Tabs Hibernated', `Hibernated ${count} inactive tab(s) to free memory.`);
      }
      break;
    }
    case 'snooze-active-tab': {
      const [activeTab] = await chrome.tabs.query({ windowId, active: true });
      if (activeTab && activeTab.url && !activeTab.url.startsWith('chrome://')) {
        const wakeupTime = Date.now() + 60 * 60 * 1000; // 1 hour default
        await saveSnoozedTab(activeTab.url, activeTab.title, wakeupTime);
        await chrome.tabs.remove(activeTab.id);
        if (settings.notificationsEnabled) {
          showNotification('⏰ Tab Snoozed (1h)', `"${activeTab.title || activeTab.url}" will reopen in 1 hour.`);
        }
      }
      break;
    }
  }
});

// ─── Tab Activity Tracking ───────────────────────────────────────────────────

// Cooldown timestamp so the tab-limit notification fires at most once per minute
let tabLimitLastWarnAt = 0;

chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  await updateTabActivity(tabId);

  // Check tab limit warning — only count UNGROUPED tabs.
  // Tabs already in a group are organized; including them creates false alarms.
  const settings = await getSettings();
  if (settings.notificationsEnabled && settings.tabLimitWarning) {
    const tabs = await chrome.tabs.query({ windowId });
    const ungroupedCount = tabs.filter((t) => t.groupId === -1 && !t.pinned).length;
    if (ungroupedCount >= settings.tabLimitWarning) {
      // Cooldown: don't fire more than once per minute to avoid spam on rapid switching
      const now = Date.now();
      if (now - tabLimitLastWarnAt >= 60_000) {
        tabLimitLastWarnAt = now;
        showNotification(
          '⚠️ Tab Limit Reached',
          `You have ${ungroupedCount} ungrouped tabs open (${tabs.length} total). Consider grouping or cleaning up!`
        );
      }
    }
  }
});

// Per-window debounce timers for auto-grouping on tab load
const autoGroupTimers = new Map();

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  // Track manual tab grouping changes (e.g. dragging a tab)
  if ('groupId' in changeInfo) {
    const isProgrammatic = await popProgrammaticTab(tabId);
    if (!isProgrammatic) {
      await markTabAsManuallyGrouped(tabId);
    }
  }

  if (changeInfo.status === 'complete') {
    await updateTabActivity(tabId);

    // Auto-group if setting enabled
    const settings = await getSettings();
    if (settings.autoGroup) {
      const targetTab = tab || await chrome.tabs.get(tabId);
      const domain = getDomain(targetTab.url);
      if (domain && !settings.excludedDomains?.includes(domain) && targetTab.groupId === -1) {
        const winId = targetTab.windowId;
        if (autoGroupTimers.has(winId)) {
          clearTimeout(autoGroupTimers.get(winId));
        }
        autoGroupTimers.set(winId, setTimeout(async () => {
          autoGroupTimers.delete(winId);
          await autoGroupByDomain(winId, false);
          await collapseAllExceptActive(winId);
        }, 1500));
      }
    }
  }
});

// Clean up manual grouping overrides when tabs are closed
chrome.tabs.onRemoved.addListener(async (tabId) => {
  await forgetManuallyGroupedTab(tabId);
});

// ─── Alarm Handler ───────────────────────────────────────────────────────────

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'tabmaster-activity-prune') {
    await pruneTabActivity();
  }

  if (alarm.name === 'tabmaster-memory-check') {
    const settings = await getSettings();
    if (settings.autoPilotMemory) {
      const memoryInfo = await chrome.system.memory.getInfo();
      const availableMB = memoryInfo.availableCapacity / 1024 / 1024;
      const thresholdMB = settings.autoPilotThreshold || 1024;
      if (availableMB < thresholdMB) {
        console.log(`[ForgeTabs] Low memory detected (${availableMB.toFixed(0)}MB < ${thresholdMB}MB). Auto-hibernating tabs...`);
        const discarded = await hibernateTabs();
        if (discarded > 0 && settings.notificationsEnabled) {
           showNotification('🧠 Memory Optimized', `Auto-Pilot detected low memory and hibernated ${discarded} inactive tabs.`);
        }
      }
    }
  }

  if (alarm.name === 'tabmaster-snooze-check') {
    const snoozedTabs = await getSnoozedTabs();
    if (snoozedTabs.length === 0) return;

    const now = Date.now();
    const dueTabs = snoozedTabs.filter((tab) => now >= tab.wakeupTime);
    if (dueTabs.length === 0) return;

    const settings = await getSettings();
    for (const tab of dueTabs) {
      await chrome.tabs.create({ url: tab.url, active: false });
      await removeSnoozedTab(tab.id);

      if (settings.notificationsEnabled) {
        showNotification('⏰ Tab Woken Up', `Your snoozed tab "${tab.title || tab.url}" has been restored!`);
      }
    }
  }

  if (alarm.name === 'tabmaster-stale-check') {
    const settings = await getSettings();
    if (settings.notificationsEnabled && settings.inactiveDays) {
      const cutoff = Date.now() - settings.inactiveDays * 24 * 60 * 60 * 1000;
      const [tabActivity, tabs] = await Promise.all([
        getTabActivity(),
        chrome.tabs.query({ active: false, pinned: false }),
      ]);
      if (!tabActivity) return;

      let staleCount = 0;
      for (const tab of tabs) {
        const lastActive = tabActivity[tab.id] || tab.lastAccessed || 0;
        if (lastActive < cutoff) staleCount++;
      }
      if (staleCount > 0) {
        showNotification(
          '🗂️ Stale Tabs Detected',
          `You have ${staleCount} tab(s) inactive for ${settings.inactiveDays}+ days. Open ForgeTabs to clean up.`
        );
      }
    }
  }
});

// ─── Message Handler (from popup/settings) ───────────────────────────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message).then(sendResponse).catch((err) => {
    sendResponse({ error: err.message });
  });
  return true; // keep channel open for async
});

async function handleMessage(message) {
  const { action, payload } = message;
  switch (action) {
    case 'auto-group': {
      const win = await chrome.windows.getLastFocused();
      const results = await autoGroupByDomain(win?.id);
      return { success: true, groups: results };
    }
    case 'get-stats': {
      const tabs = await chrome.tabs.query({ currentWindow: true });
      const groups = await chrome.tabGroups.query({ windowId: tabs[0]?.windowId });
      return { tabCount: tabs.length, groupCount: groups.length };
    }
    case 'snooze-tab': {
      const { url, title, wakeupTime } = payload;
      await saveSnoozedTab(url, title, wakeupTime);
      return { success: true };
    }
    case 'open-sidepanel': {
      const win = await chrome.windows.getLastFocused();
      if (chrome.sidePanel && win?.id) {
        await chrome.sidePanel.open({ windowId: win.id });
      }
      return { success: true };
    }
    default:
      return { error: 'Unknown action' };
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function showNotification(title, message) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: '/icons/icon48.png',
    title,
    message,
    priority: 1,
  });
}
