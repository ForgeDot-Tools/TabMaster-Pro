/**
 * ForgeTabs — Session Manager
 * Save and restore named tab sessions.
 */

import {
  saveSession, getSessions, deleteSession,
  getWorkspaces, saveWorkspace, deleteWorkspace,
  getSettings, saveSettings,
  markProgrammaticTabs, incrementStat
} from './storage.js';

/**
 * Save all current tabs in the window as a named session.
 */
export async function saveCurrentSession(name, windowId) {
  const [tabs, groups] = await Promise.all([
    chrome.tabs.query({ windowId }),
    chrome.tabGroups.query({ windowId }),
  ]);

  const groupMap = {};
  for (const g of groups) {
    groupMap[g.id] = { title: g.title, color: g.color };
  }

  const sessionTabs = tabs.map((tab) => ({
    url: tab.url,
    title: tab.title,
    favIconUrl: tab.favIconUrl,
    pinned: tab.pinned,
    groupId: tab.groupId,
    groupTitle: tab.groupId !== -1
      ? (groupMap[tab.groupId]?.title || '')
      : null,
    groupColor: tab.groupId !== -1
      ? (groupMap[tab.groupId]?.color || 'grey')
      : null,
  }));

  const session = {
    id: `session_${Date.now()}`,
    name: name || `Session ${new Date().toLocaleString()}`,
    createdAt: Date.now(),
    tabCount: sessionTabs.length,
    tabs: sessionTabs,
  };

  await saveSession(session);
  await incrementStat('sessionsSaved', 1);
  return session;
}

/**
 * Restore a session by opening all its tabs.
 * Opens in a new window or the current window.
 */
export async function restoreSession(sessionId, inNewWindow = true) {
  const sessions = await getSessions();
  const session = sessions.find((s) => s.id === sessionId);
  if (!session) throw new Error('Session not found');

  let windowId;
  if (inNewWindow) {
    const win = await chrome.windows.create({ focused: true });
    windowId = win.id;
    // Close the default blank tab created with new window
    const blankTabs = await chrome.tabs.query({ windowId, url: 'chrome://newtab/' });
    if (blankTabs.length > 0) {
      await chrome.tabs.remove(blankTabs.map((t) => t.id));
    }
  } else {
    const currentWindow = await chrome.windows.getCurrent();
    windowId = currentWindow.id;
  }

  // Create all tabs in parallel (Promise.all preserves array order)
  const createdTabs = await Promise.all(
    session.tabs.map(async (tabData) => {
      const tab = await chrome.tabs.create({
        url: tabData.url,
        windowId,
        pinned: tabData.pinned,
        active: false,
      });
      return { tab, tabData };
    })
  );

  // Re-create groups
  const groupBuckets = {};
  for (const { tab, tabData } of createdTabs) {
    if (tabData.groupTitle) {
      const key = `${tabData.groupTitle}::${tabData.groupColor}`;
      if (!groupBuckets[key]) groupBuckets[key] = { tabIds: [], title: tabData.groupTitle, color: tabData.groupColor };
      groupBuckets[key].tabIds.push(tab.id);
    }
  }

  for (const { tabIds, title, color } of Object.values(groupBuckets)) {
    await markProgrammaticTabs(tabIds);
    const groupId = await chrome.tabs.group({ tabIds, createProperties: { windowId } });
    await chrome.tabGroups.update(groupId, { title, color });
  }

  // Focus first tab
  if (createdTabs.length > 0) {
    await chrome.tabs.update(createdTabs[0].tab.id, { active: true });
  }

  return session;
}

/**
 * Export a session as JSON string.
 */
export async function exportSession(sessionId) {
  const sessions = await getSessions();
  const session = sessions.find((s) => s.id === sessionId);
  if (!session) throw new Error('Session not found');
  return JSON.stringify(session, null, 2);
}

/**
 * Import a session from JSON string.
 */
export async function importSession(jsonString) {
  const session = JSON.parse(jsonString);
  session.id = `session_${Date.now()}`;
  session.importedAt = Date.now();
  await saveSession(session);
  return session;
}

/**
 * Snapshot a window's tabs & groups into a reusable workspace object.
 */
async function snapshotWindow(windowId) {
  const [tabs, groups] = await Promise.all([
    chrome.tabs.query({ windowId }),
    chrome.tabGroups.query({ windowId }),
  ]);

  const groupMap = {};
  for (const g of groups) {
    groupMap[g.id] = { title: g.title, color: g.color };
  }

  return tabs.map((tab) => ({
    url: tab.url,
    title: tab.title,
    favIconUrl: tab.favIconUrl,
    pinned: tab.pinned,
    groupId: tab.groupId,
    groupTitle: tab.groupId !== -1 ? (groupMap[tab.groupId]?.title || '') : null,
    groupColor: tab.groupId !== -1 ? (groupMap[tab.groupId]?.color || 'grey') : null,
  }));
}

/**
 * Create a new Workspace from the current window's tabs & groups.
 */
export async function createWorkspaceFromWindow(name, icon = '💼', color = 'blue', windowId) {
  const tabs = await snapshotWindow(windowId);
  const workspace = {
    id: `ws_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: name?.trim() || 'Workspace',
    icon: icon || '💼',
    color: color || 'blue',
    tabCount: tabs.length,
    tabs,
    updatedAt: Date.now(),
  };
  await saveWorkspace(workspace);
  await saveSettings({ activeWorkspaceId: workspace.id });
  return workspace;
}

/**
 * Switch to a saved workspace in the given window.
 * Auto-saves the currently active workspace before replacing unpinned tabs.
 */
export async function switchWorkspace(targetWorkspaceId, windowId) {
  const [workspaces, settings] = await Promise.all([getWorkspaces(), getSettings()]);
  const target = workspaces.find((w) => w.id === targetWorkspaceId);
  if (!target) throw new Error('Workspace not found');

  // Auto-save current active workspace if switching away from one
  if (settings.activeWorkspaceId && settings.activeWorkspaceId !== targetWorkspaceId) {
    const currentWs = workspaces.find((w) => w.id === settings.activeWorkspaceId);
    if (currentWs) {
      const currentTabs = await snapshotWindow(windowId);
      await saveWorkspace({
        ...currentWs,
        tabCount: currentTabs.length,
        tabs: currentTabs,
        updatedAt: Date.now(),
      });
    }
  }

  const existingTabs = await chrome.tabs.query({ windowId });
  const oldTabIds = existingTabs.filter((t) => !t.pinned).map((t) => t.id);

  // Create target workspace tabs
  const validTabs = (target.tabs || []).filter((t) => t.url && !t.url.startsWith('chrome-extension://'));
  const createdTabs = await Promise.all(
    validTabs.map(async (tabData) => {
      try {
        const tab = await chrome.tabs.create({
          url: tabData.url,
          windowId,
          pinned: !!tabData.pinned,
          active: false,
        });
        return { tab, tabData };
      } catch {
        return null;
      }
    })
  );

  const validCreated = createdTabs.filter(Boolean);

  // Recreate tab groups
  const groupBuckets = {};
  for (const { tab, tabData } of validCreated) {
    if (tabData.groupTitle) {
      const key = `${tabData.groupTitle}::${tabData.groupColor}`;
      if (!groupBuckets[key]) {
        groupBuckets[key] = { tabIds: [], title: tabData.groupTitle, color: tabData.groupColor || 'grey' };
      }
      groupBuckets[key].tabIds.push(tab.id);
    }
  }

  for (const { tabIds, title, color } of Object.values(groupBuckets)) {
    await markProgrammaticTabs(tabIds);
    const groupId = await chrome.tabs.group({ tabIds, createProperties: { windowId } });
    await chrome.tabGroups.update(groupId, { title, color });
  }

  if (validCreated.length > 0) {
    await chrome.tabs.update(validCreated[0].tab.id, { active: true });
  }

  // Remove old unpinned tabs after new tabs are created so window stays open
  if (oldTabIds.length > 0) {
    await chrome.tabs.remove(oldTabIds);
  }

  await saveSettings({ activeWorkspaceId: targetWorkspaceId });
  return target;
}

export { getSessions, deleteSession, getWorkspaces, deleteWorkspace };
