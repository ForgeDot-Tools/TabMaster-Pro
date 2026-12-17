import { getDomain, BUILTIN_CATEGORIES } from '../utils/tabManager.js';

// Note: getDomain is imported from tabManager to reuse the same registrable-domain logic.

export const DEFAULT_SETTINGS = {
  theme: 'system',
  autoGroup: false,
  autoGroupOnStartup: false,
  groupByDomain: true,            // domain-based fallback grouping on/off
  subdomainGrouping: false,       // false = base domain; true = separate per subdomain
  subdomainDomains: [],           // string array of hostnames for subdomain whitelist
  categoryOverrides: {},          // { catId: { enabled: bool, color: string, extraPatterns[] } }
  customCategories: [],           // user-defined categories: [{ id, name, emoji, color, patterns[] }]
  categoryOrder: [],              // ordered array of category IDs
  inactiveDays: 7,
  groupSingleTabs: false,
  sortTabsAndGroups: true,
  tabLimitWarning: 20,
  excludedDomains: [],
  groupColors: {},
  showTabCount: true,
  confirmBeforeCleanup: true,
  autoSaveSession: false,
  notificationsEnabled: true,
  groupCollapseAfterSwitch: false,
  sortGroupsAlphabetically: false,
  autoPilotMemory: false,
  autoPilotThreshold: 1024,
  syncEnabled: false,
  hibernateAllowlist: [],
  hibernateExcludeAudible: true,
  activeWorkspaceId: null,
};

let memorySettings = null;

// Keep memory caches in sync across contexts (background, popup, sidepanel, settings)
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local') {
    if (changes.settings) {
      memorySettings = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) };
    }
    if (changes.tabActivity) {
      memoryTabActivity = changes.tabActivity.newValue || {};
    }
  } else if (area === 'sync' && changes.settings?.newValue && memorySettings?.syncEnabled) {
    memorySettings = { ...DEFAULT_SETTINGS, ...changes.settings.newValue };
    chrome.storage.local.set({ settings: memorySettings });
  }
});

/**
 * Get all settings, merged with defaults.
 */
export async function getSettings() {
  if (memorySettings) return memorySettings;
  return new Promise((resolve) => {
    chrome.storage.local.get('settings', (result) => {
      const stored = result.settings || {};

      // ── Migration: remove old categoryGrouping toggle (categories are always on now) ──
      if ('categoryGrouping' in stored) {
        delete stored.categoryGrouping;
      }

      // ── Migration: convert old string[] subdomainDomains → { type, value }[] ──
      if (Array.isArray(stored.subdomainDomains)) {
        stored.subdomainDomains = stored.subdomainDomains.map((d) =>
          typeof d === 'string'
            ? { type: 'base-domain', value: d.trim().toLowerCase() }
            : d
        );
      }

      // ── Migration: ensure categoryOrder exists and contains all known categories ──
      if (!Array.isArray(stored.categoryOrder) || stored.categoryOrder.length === 0) {
        stored.categoryOrder = BUILTIN_CATEGORIES.map(c => c.id).concat((stored.customCategories || []).map(c => c.id));
      } else {
        // Append any new built-in categories or custom categories not in order
        const orderSet = new Set(stored.categoryOrder);
        const missing = [];
        for (const cat of BUILTIN_CATEGORIES) if (!orderSet.has(cat.id)) missing.push(cat.id);
        for (const cat of (stored.customCategories || [])) if (!orderSet.has(cat.id)) missing.push(cat.id);
        if (missing.length > 0) stored.categoryOrder.push(...missing);
      }

      memorySettings = { ...DEFAULT_SETTINGS, ...stored };
      resolve(memorySettings);
    });
  });
}

/**
 * Save settings (merges with existing). Mirrors to sync if syncEnabled is true.
 */
export async function saveSettings(partial) {
  const current = await getSettings();
  const merged = { ...current, ...partial };
  await new Promise((resolve) => {
    chrome.storage.local.set({ settings: merged }, resolve);
  });
  if (merged.syncEnabled && chrome.storage.sync) {
    try {
      await syncWrite('settings', merged);
    } catch (e) {
      console.warn('[ForgeTabs] Sync settings failed, saved locally:', e);
    }
  }
}

/**
 * Get all saved sessions.
 */
export async function getSessions() {
  return new Promise((resolve) => {
    chrome.storage.local.get('sessions', (result) => {
      resolve(result.sessions || []);
    });
  });
}

/**
 * Save a new session.
 */
export async function saveSession(session) {
  const sessions = await getSessions();
  sessions.unshift(session); // newest first
  return new Promise((resolve) => {
    chrome.storage.local.set({ sessions }, resolve);
  });
}

/**
 * Delete a session by id.
 */
export async function deleteSession(id) {
  const sessions = await getSessions();
  const filtered = sessions.filter((s) => s.id !== id);
  return new Promise((resolve) => {
    chrome.storage.local.set({ sessions: filtered }, resolve);
  });
}

let memoryTabActivity = null;
let activityFlushTimeout = null;

/**
 * Get tab activity timestamps { tabId: lastActiveTimestamp }.
 */
export async function getTabActivity() {
  if (memoryTabActivity) return memoryTabActivity;
  return new Promise((resolve) => {
    chrome.storage.local.get('tabActivity', (result) => {
      memoryTabActivity = result.tabActivity || {};
      resolve(memoryTabActivity);
    });
  });
}

/**
 * Update tab activity timestamp (debounced to save I/O).
 */
export async function updateTabActivity(tabId) {
  const activity = await getTabActivity();
  activity[tabId] = Date.now();
  
  if (activityFlushTimeout) clearTimeout(activityFlushTimeout);
  activityFlushTimeout = setTimeout(() => {
    chrome.storage.local.set({ tabActivity: memoryTabActivity });
  }, 10000); // Flush every 10 seconds max
}

// ─── Snoozed Tabs Management ──────────────────────────────────────────────── //

export async function getSnoozedTabs() {
  return new Promise(r => chrome.storage.local.get('snoozedTabs', res => r(res.snoozedTabs || [])));
}

export async function saveSnoozedTab(url, title, wakeupTime) {
  const tabs = await getSnoozedTabs();
  tabs.push({ id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, url, title, wakeupTime, createdAt: Date.now() });
  await chrome.storage.local.set({ snoozedTabs: tabs });
}

export async function removeSnoozedTab(id) {
  const tabs = await getSnoozedTabs();
  const newTabs = tabs.filter(t => t.id !== id);
  await chrome.storage.local.set({ snoozedTabs: newTabs });
}

/**
 * Prune tab activity for tabs that no longer exist.
 */
export async function pruneTabActivity() {
  const tabs = await chrome.tabs.query({});
  const validIds = new Set(tabs.map((t) => String(t.id)));
  const activity = await getTabActivity();
  const pruned = {};
  for (const [id, ts] of Object.entries(activity)) {
    if (validIds.has(id)) pruned[id] = ts;
  }
  memoryTabActivity = pruned;
  return new Promise((resolve) => {
    chrome.storage.local.set({ tabActivity: pruned }, resolve);
  });
}

// ─── Custom Group Rules ───────────────────────────────────────────────────────
//
// Rule shape:
// {
//   id: 'rule_<timestamp>',
//   name: 'Banking',          // Group title shown in Chrome
//   color: 'green',           // Chrome tab group color
//   patterns: ['bank.in', 'hdfc', 'sbi', 'icici'],  // URL substrings (case-insensitive)
//   matchField: 'url'         // 'url' | 'hostname' — where to apply patterns
// }



/**
 * Mark tab IDs as programmatically grouped/ungrouped.
 */
export async function markProgrammaticTabs(tabIds) {
  const store = chrome.storage.session || chrome.storage.local;
  return new Promise((resolve) => {
    store.get('programmaticTabIds', (res) => {
      const current = res.programmaticTabIds || [];
      const merged = Array.from(new Set([...current, ...tabIds]));
      store.set({ programmaticTabIds: merged }, resolve);
    });
  });
}

/**
 * Check if a tab ID was programmatic, and remove it from the list.
 */
export async function popProgrammaticTab(tabId) {
  const store = chrome.storage.session || chrome.storage.local;
  return new Promise((resolve) => {
    store.get('programmaticTabIds', (res) => {
      const current = res.programmaticTabIds || [];
      const index = current.indexOf(tabId);
      if (index !== -1) {
        current.splice(index, 1);
        store.set({ programmaticTabIds: current }, () => resolve(true));
      } else {
        resolve(false);
      }
    });
  });
}

/**
 * Record a tab ID as manually grouped/ungrouped by the user.
 */
export async function markTabAsManuallyGrouped(tabId) {
  const store = chrome.storage.session || chrome.storage.local;
  return new Promise((resolve) => {
    store.get('manuallyGroupedTabIds', (res) => {
      const current = res.manuallyGroupedTabIds || [];
      if (!current.includes(tabId)) {
        current.push(tabId);
        store.set({ manuallyGroupedTabIds: current }, resolve);
      } else {
        resolve();
      }
    });
  });
}

/**
 * Get a Set of all tab IDs manually modified by the user (single storage read).
 */
export async function getManuallyGroupedTabSet() {
  const store = chrome.storage.session || chrome.storage.local;
  return new Promise((resolve) => {
    store.get('manuallyGroupedTabIds', (res) => {
      resolve(new Set(res.manuallyGroupedTabIds || []));
    });
  });
}

/**
 * Check if a tab was manually modified by the user.
 */
export async function isTabManuallyGrouped(tabId) {
  const set = await getManuallyGroupedTabSet();
  return set.has(tabId);
}

/**
 * Remove tab ID from manually grouped tracking when it is closed.
 */
export async function forgetManuallyGroupedTab(tabId) {
  const store = chrome.storage.session || chrome.storage.local;
  return new Promise((resolve) => {
    store.get('manuallyGroupedTabIds', (res) => {
      const current = res.manuallyGroupedTabIds || [];
      const index = current.indexOf(tabId);
      if (index !== -1) {
        current.splice(index, 1);
        store.set({ manuallyGroupedTabIds: current }, resolve);
      } else {
        resolve();
      }
    });
  });
}

// ─── Analytics / Stats ────────────────────────────────────────────────────────

/**
 * Get heuristic cache.
 */
export async function getHeuristicCache() {
  return new Promise((resolve) => {
    chrome.storage.local.get('heuristicCache', (result) => {
      resolve(result.heuristicCache || {});
    });
  });
}

/**
 * Save to heuristic cache.
 */
export async function setHeuristicCache(domain, catId) {
  const cache = await getHeuristicCache();
  cache[domain] = catId;
  return new Promise((resolve) => {
    chrome.storage.local.set({ heuristicCache: cache }, resolve);
  });
}

// ─── Analytics / Stats ────────────────────────────────────────────────────────

/**
 * Get aggregated extension stats.
 */
export async function getStats() {
  return new Promise((resolve) => {
    chrome.storage.local.get('extensionStats', (result) => {
      resolve(result.extensionStats || {
        tabsAutoGrouped: 0,
        tabsCleanedUp: 0,
        sessionsSaved: 0
      });
    });
  });
}

/**
 * Increment a specific stat counter.
 */
export async function incrementStat(key, amount = 1) {
  const stats = await getStats();
  stats[key] = (stats[key] || 0) + amount;
  return new Promise((resolve) => {
    chrome.storage.local.set({ extensionStats: stats }, resolve);
  });
}

// ─── Workspaces Management ───────────────────────────────────────────────────

/**
 * Get all saved workspaces.
 */
export async function getWorkspaces() {
  return new Promise((resolve) => {
    chrome.storage.local.get('workspaces', (result) => {
      resolve(result.workspaces || []);
    });
  });
}

/**
 * Save or update a workspace by id.
 */
export async function saveWorkspace(workspace) {
  const workspaces = await getWorkspaces();
  const idx = workspaces.findIndex((w) => w.id === workspace.id);
  if (idx !== -1) {
    workspaces[idx] = workspace;
  } else {
    workspaces.unshift(workspace);
  }
  await new Promise((resolve) => {
    chrome.storage.local.set({ workspaces }, resolve);
  });
  const settings = await getSettings();
  if (settings.syncEnabled && chrome.storage.sync) {
    try {
      await syncWrite('workspaces', workspaces);
    } catch (e) {
      console.warn('[ForgeTabs] Sync workspaces failed:', e);
    }
  }
  return workspace;
}

/**
 * Delete a workspace by id.
 */
export async function deleteWorkspace(id) {
  const workspaces = await getWorkspaces();
  const filtered = workspaces.filter((w) => w.id !== id);
  await new Promise((resolve) => {
    chrome.storage.local.set({ workspaces: filtered }, resolve);
  });
  const settings = await getSettings();
  if (settings.activeWorkspaceId === id) {
    await saveSettings({ activeWorkspaceId: null });
  }
  if (settings.syncEnabled && chrome.storage.sync) {
    try {
      await syncWrite('workspaces', filtered);
    } catch (e) {
      console.warn('[ForgeTabs] Sync workspaces delete failed:', e);
    }
  }
}

// ─── Cross-Device Sync (chrome.storage.sync with chunking) ────────────────────

const SYNC_CHUNK_SIZE = 7000; // Stay safely under Chrome's 8,192 byte per-item limit
const SYNC_QUOTA_BYTES = 102400; // 100 KB total sync quota

/**
 * Write a JSON-serializable value to chrome.storage.sync, chunking if > 7KB.
 */
export async function syncWrite(key, value) {
  if (!chrome.storage.sync) throw new Error('chrome.storage.sync unavailable');
  const raw = JSON.stringify(value);
  const metaKey = `${key}__chunks`;

  if (raw.length <= SYNC_CHUNK_SIZE) {
    // Clean up any prior chunks if it now fits in a single item
    await new Promise((resolve, reject) => {
      chrome.storage.sync.set({ [key]: value, [metaKey]: 0 }, () => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve();
      });
    });
    return;
  }

  const chunkCount = Math.ceil(raw.length / SYNC_CHUNK_SIZE);
  const payload = { [metaKey]: chunkCount };
  for (let i = 0; i < chunkCount; i++) {
    payload[`${key}__chunk_${i}`] = raw.slice(i * SYNC_CHUNK_SIZE, (i + 1) * SYNC_CHUNK_SIZE);
  }
  await new Promise((resolve, reject) => {
    chrome.storage.sync.set(payload, () => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve();
    });
  });
}

/**
 * Read a value from chrome.storage.sync, reassembling chunks if needed.
 */
export async function syncRead(key) {
  if (!chrome.storage.sync) return null;
  const metaKey = `${key}__chunks`;
  const meta = await new Promise((resolve) => {
    chrome.storage.sync.get([key, metaKey], resolve);
  });
  const chunkCount = meta[metaKey] || 0;
  if (chunkCount === 0) {
    return meta[key] ?? null;
  }
  const chunkKeys = Array.from({ length: chunkCount }, (_, i) => `${key}__chunk_${i}`);
  const chunks = await new Promise((resolve) => {
    chrome.storage.sync.get(chunkKeys, resolve);
  });
  let raw = '';
  for (const ck of chunkKeys) {
    if (typeof chunks[ck] !== 'string') return null;
    raw += chunks[ck];
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Get current sync status & quota usage.
 */
export async function getSyncStatus() {
  const settings = await getSettings();
  if (!chrome.storage.sync) {
    return { enabled: !!settings.syncEnabled, available: false, bytesInUse: 0, quotaBytes: SYNC_QUOTA_BYTES };
  }
  const bytesInUse = await new Promise((resolve) => {
    if (typeof chrome.storage.sync.getBytesInUse === 'function') {
      chrome.storage.sync.getBytesInUse(null, (b) => resolve(b || 0));
    } else {
      resolve(0);
    }
  });
  return { enabled: !!settings.syncEnabled, available: true, bytesInUse, quotaBytes: SYNC_QUOTA_BYTES };
}

/**
 * Push local settings, sessions, and workspaces to chrome.storage.sync.
 */
export async function syncPushAll() {
  const [settings, sessions, workspaces] = await Promise.all([
    getSettings(),
    getSessions(),
    getWorkspaces(),
  ]);
  await syncWrite('settings', settings);
  await syncWrite('workspaces', workspaces);
  await syncWrite('sessions', sessions);
  return getSyncStatus();
}

/**
 * Pull settings, sessions, and workspaces from chrome.storage.sync to local.
 */
export async function syncPullAll() {
  const [remoteSettings, remoteWorkspaces, remoteSessions] = await Promise.all([
    syncRead('settings'),
    syncRead('workspaces'),
    syncRead('sessions'),
  ]);
  const updates = {};
  if (remoteSettings) {
    memorySettings = { ...DEFAULT_SETTINGS, ...remoteSettings, syncEnabled: true };
    updates.settings = memorySettings;
  }
  if (Array.isArray(remoteWorkspaces)) updates.workspaces = remoteWorkspaces;
  if (Array.isArray(remoteSessions)) updates.sessions = remoteSessions;
  if (Object.keys(updates).length > 0) {
    await new Promise((resolve) => chrome.storage.local.set(updates, resolve));
  }
  return updates;
}
