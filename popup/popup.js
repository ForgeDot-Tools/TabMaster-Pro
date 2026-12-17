/**
 * ForgeTabs — Popup Logic
 */

import { getSettings, markProgrammaticTabs, getSnoozedTabs, removeSnoozedTab } from '../utils/storage.js';
import {
  autoGroupByDomain, groupTabs, ungroupAllTabs,
  closeDuplicateTabs, closeInactiveTabs, hibernateTabs,
  closeOtherTabs, getTabStats, getGroupsWithTabs, getAllWindowsSummary, GROUP_COLORS
} from '../utils/tabManager.js';
import {
  saveCurrentSession, restoreSession, getSessions, deleteSession, exportSession,
  getWorkspaces, createWorkspaceFromWindow, switchWorkspace
} from '../utils/sessionManager.js';
import { searchAllTabs, searchCommands } from '../utils/search.js';
import { customConfirm } from '../utils/ui.js';

// ─── State ────────────────────────────────────────────────
let currentWindowId = null;
let selectedWindowScope = null; // numeric windowId or 'all'
let selectedColor = 'blue';
let settings = {};

// ─── Init ─────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  // Attach all UI listeners immediately so controls are responsive on first paint
  initTabNav();
  initQuickSearch();
  initGroupControls();
  initCleanup();
  initSessions();
  initWorkspaces();
  initHeader();
  initSupportEmail();

  // Fetch window, settings, windows summary, and snoozed count in parallel
  const [win, loadedSettings, windowsList, snoozedTabs] = await Promise.all([
    chrome.windows.getCurrent(),
    getSettings(),
    getAllWindowsSummary(),
    getSnoozedTabs(),
  ]);
  currentWindowId = win?.id;
  selectedWindowScope = currentWindowId;
  settings = loadedSettings;

  const theme = settings.theme || 'dark';
  if (theme === 'system') {
    const isDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
  } else {
    document.documentElement.setAttribute('data-theme', theme);
  }

  const inactiveDesc = document.getElementById('inactive-desc');
  if (inactiveDesc) {
    inactiveDesc.textContent = `Not visited in ${settings.inactiveDays || 7} days`;
  }

  populateWindowSelect(windowsList);
  updateSnoozeBadge(snoozedTabs.length);
  populateWorkspaceSelect();

  // Single parallel query for the visible default tab (Groups) + header tab count
  const [tabs, groups] = await Promise.all([
    chrome.tabs.query({ windowId: currentWindowId }),
    chrome.tabGroups.query({ windowId: currentWindowId }),
  ]);

  refreshTabCount(tabs);
  renderGroups(tabs, groups);
});

// ─── Tab Navigation ────────────────────────────────────────
function initTabNav() {
  document.querySelectorAll('.tab-nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-nav-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      const panelId = `panel-${btn.dataset.tab}`;
      document.getElementById(panelId)?.classList.add('active');

      // Refresh data on tab switch
      if (btn.dataset.tab === 'groups') renderGroups();
      if (btn.dataset.tab === 'cleanup') renderPopupSnoozedTabs();
      if (btn.dataset.tab === 'sessions') renderSessions();
      if (btn.dataset.tab === 'stats') renderStats();
    });
  });
}

// ─── Header & Window Switcher ──────────────────────────────
function initHeader() {
  document.getElementById('btn-settings').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
    window.close();
  });

  document.getElementById('btn-sidepanel')?.addEventListener('click', async () => {
    if (chrome.sidePanel && currentWindowId) {
      await chrome.sidePanel.open({ windowId: currentWindowId });
      window.close();
    }
  });

  document.getElementById('window-select')?.addEventListener('change', async (e) => {
    const val = e.target.value;
    selectedWindowScope = val === 'all' ? 'all' : (val === 'current' ? currentWindowId : parseInt(val, 10));
    await refreshTabCount();
    await renderGroups();
    if (document.getElementById('panel-stats')?.classList.contains('active')) {
      await renderStats();
    }
  });
}

function populateWindowSelect(windowsList) {
  const select = document.getElementById('window-select');
  if (!select || !windowsList) return;
  const opts = [
    `<option value="${currentWindowId}">This Window</option>`,
    `<option value="all">All Windows (${windowsList.length})</option>`,
  ];
  if (windowsList.length > 1) {
    for (const w of windowsList) {
      if (w.id === currentWindowId) continue;
      opts.push(`<option value="${w.id}">Window ${w.index} (${w.tabCount} tabs)</option>`);
    }
  }
  select.innerHTML = opts.join('');
}

// ─── Tab Count ─────────────────────────────────────────────
async function refreshTabCount(prefetchedTabs = null) {
  const query = selectedWindowScope && selectedWindowScope !== 'all' ? { windowId: selectedWindowScope } : {};
  const tabs = prefetchedTabs || await chrome.tabs.query(query);
  const el = document.getElementById('tab-count');
  if (el) {
    el.textContent = `${tabs.length} tab${tabs.length !== 1 ? 's' : ''} open`;
  }
}

// ─── Groups Panel ──────────────────────────────────────────
function initGroupControls() {
  // Toggle create group card
  document.getElementById('toggle-create-group').addEventListener('click', () => {
    const body = document.getElementById('create-group-body');
    const chevron = document.querySelector('#toggle-create-group .chevron');
    body.classList.toggle('collapsed');
    chevron.style.transform = body.classList.contains('collapsed') ? '' : 'rotate(180deg)';
  });

  // Color picker
  document.querySelectorAll('.color-dot').forEach((dot) => {
    dot.addEventListener('click', () => {
      document.querySelectorAll('.color-dot').forEach((d) => d.classList.remove('active'));
      dot.classList.add('active');
      selectedColor = dot.dataset.color;
    });
  });

  // Auto-group
  document.getElementById('btn-auto-group').addEventListener('click', async () => {
    const btn = document.getElementById('btn-auto-group');
    btn.disabled = true;
    btn.innerHTML = '<div class="spinner"></div> Grouping…';
    try {
      const results = await autoGroupByDomain(currentWindowId, true);
      await renderGroups();
      showToast(`✅ Created ${results.length} group${results.length !== 1 ? 's' : ''}`, 'success');
    } catch (e) {
      showToast('❌ Failed to group tabs', 'error');
    } finally {
      btn.disabled = false;
      btn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg>Auto Group`;
    }
  });

  // Ungroup all
  document.getElementById('btn-ungroup-all').addEventListener('click', async () => {
    const count = await ungroupAllTabs(currentWindowId);
    await renderGroups();
    showToast(`Ungrouped ${count} tab${count !== 1 ? 's' : ''}`, 'success');
  });

  // Group selected
  document.getElementById('btn-group-selected').addEventListener('click', async () => {
    const name = document.getElementById('group-name-input').value.trim() || 'My Group';
    const highlighted = await chrome.tabs.query({ currentWindow: true, highlighted: true });
    if (!highlighted || highlighted.length === 0) {
      showToast('Select tabs in the browser first', 'error');
      return;
    }
    const ids = highlighted.map((t) => t.id);
    await groupTabs(ids, name, selectedColor, currentWindowId);
    await renderGroups();
    showToast(`Grouped ${ids.length} tab${ids.length !== 1 ? 's' : ''} into "${name}"`, 'success');
    document.getElementById('group-name-input').value = '';
  });
}

async function renderGroups(prefetchedTabs = null, prefetchedGroups = null) {
  const container = document.getElementById('groups-list');
  const empty = document.getElementById('groups-empty');
  const groups = await getGroupsWithTabs(selectedWindowScope || currentWindowId, prefetchedTabs, prefetchedGroups);

  const realGroups = groups.filter((g) => g.id !== -1);

  if (realGroups.length === 0) {
    container.innerHTML = '';
    if (empty) { empty.style.display = 'flex'; container.appendChild(empty); }
    return;
  }

  if (empty) empty.style.display = 'none';

  container.innerHTML = realGroups.map((group) => {
    const colorHex = getGroupColorHex(group.color);
    return `
      <div class="group-item" data-group-id="${group.id}">
        <div class="group-color-dot" style="background:${colorHex}"></div>
        <div class="group-info">
          <div class="group-name">${escHtml(group.title || 'Unnamed Group')}</div>
          <div class="group-meta">${group.tabs.length} tab${group.tabs.length !== 1 ? 's' : ''} · ${group.color}</div>
        </div>
        <div class="group-actions">
          <button class="group-action-btn" data-action="collapse" data-group="${group.id}" title="${group.collapsed ? 'Expand' : 'Collapse'}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="${group.collapsed ? '9 18 15 12 9 6' : '6 9 12 15 18 9'}"/></svg>
          </button>
          <button class="group-action-btn" data-action="ungroup" data-group="${group.id}" title="Ungroup">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        </div>
      </div>
    `;
  }).join('');

  // Attach handlers
  container.querySelectorAll('[data-action="collapse"]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const gId = parseInt(btn.dataset.group);
      const g = await chrome.tabGroups.get(gId);
      await chrome.tabGroups.update(gId, { collapsed: !g.collapsed });
      await renderGroups();
    });
  });

  container.querySelectorAll('[data-action="ungroup"]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const gId = parseInt(btn.dataset.group);
      const tabs = await chrome.tabs.query({ groupId: gId });
      if (tabs.length > 0) {
        const tabIds = tabs.map((t) => t.id);
        await markProgrammaticTabs(tabIds);
        await chrome.tabs.ungroup(tabIds);
      }
      await renderGroups();
      showToast('Group disbanded', 'success');
    });
  });
}

// ─── Cleanup Panel ─────────────────────────────────────────
function initCleanup() {
  const inactiveDesc = document.getElementById('inactive-desc');
  if (inactiveDesc) {
    inactiveDesc.textContent = `Not visited in ${settings.inactiveDays || 7} days`;
  }

  document.getElementById('btn-close-dupes').addEventListener('click', async () => {
    if (settings.confirmBeforeCleanup && !(await customConfirm('Close all duplicate tabs?', 'Cleanup Tabs', 'Close Tabs', true))) return;
    const count = await closeDuplicateTabs(currentWindowId);
    await refreshTabCount();
    showToast(count > 0 ? `✅ Closed ${count} duplicate${count !== 1 ? 's' : ''}` : 'No duplicates found', count > 0 ? 'success' : '');
  });

  document.getElementById('btn-close-inactive').addEventListener('click', async () => {
    const days = settings.inactiveDays || 7;
    if (settings.confirmBeforeCleanup && !(await customConfirm(`Close tabs inactive for ${days}+ days?`, 'Cleanup Tabs', 'Close Tabs', true))) return;
    const count = await closeInactiveTabs(currentWindowId);
    await refreshTabCount();
    showToast(count > 0 ? `✅ Closed ${count} inactive tab${count !== 1 ? 's' : ''}` : 'No inactive tabs found', count > 0 ? 'success' : '');
  });

  document.getElementById('btn-hibernate').addEventListener('click', async () => {
    const count = await hibernateTabs(currentWindowId);
    showToast(`💤 Hibernated ${count} tab${count !== 1 ? 's' : ''}`, 'success');
  });

  const snoozeBtn = document.getElementById('btn-snooze-tab');
  const snoozeRow = document.getElementById('snooze-options-row');
  
  if (snoozeBtn) {
    snoozeBtn.addEventListener('click', () => {
      snoozeRow.style.display = snoozeRow.style.display === 'none' ? 'flex' : 'none';
    });
  }

  if (snoozeRow) {
    const doSnooze = async (wakeupTime) => {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tabs.length === 0) return;
      const tab = tabs[0];

      await chrome.runtime.sendMessage({
        action: 'snooze-tab',
        payload: { url: tab.url, title: tab.title, wakeupTime }
      });
      showToast('⏰ Tab Snoozed', 'success');
      snoozeRow.style.display = 'none';
      const customRow = document.getElementById('snooze-custom-row');
      if (customRow) customRow.style.display = 'none';
      const snoozed = await getSnoozedTabs();
      updateSnoozeBadge(snoozed.length);
      await renderPopupSnoozedTabs();
      setTimeout(() => chrome.tabs.remove(tab.id), 800);
    };

    document.getElementById('btn-snooze-1h')?.addEventListener('click', () => doSnooze(Date.now() + 60 * 60 * 1000));
    document.getElementById('btn-snooze-tomorrow')?.addEventListener('click', () => doSnooze(Date.now() + 24 * 60 * 60 * 1000));
    document.getElementById('btn-snooze-week')?.addEventListener('click', () => doSnooze(Date.now() + 7 * 24 * 60 * 60 * 1000));
    document.getElementById('btn-snooze-custom')?.addEventListener('click', () => {
      const customRow = document.getElementById('snooze-custom-row');
      const dtInput = document.getElementById('snooze-custom-datetime');
      if (customRow && dtInput) {
        const defaultDate = new Date(Date.now() + 2 * 60 * 60 * 1000);
        const localIso = new Date(defaultDate.getTime() - defaultDate.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
        dtInput.value = localIso;
        dtInput.min = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
        customRow.style.display = customRow.style.display === 'none' ? 'flex' : 'none';
      }
    });
    document.getElementById('btn-snooze-custom-go')?.addEventListener('click', () => {
      const val = document.getElementById('snooze-custom-datetime')?.value;
      const ts = val ? new Date(val).getTime() : 0;
      if (!ts || ts <= Date.now()) {
        showToast('Pick a future date & time', 'error');
        return;
      }
      doSnooze(ts);
    });
    document.getElementById('btn-cancel-snooze')?.addEventListener('click', () => {
      snoozeRow.style.display = 'none';
      const customRow = document.getElementById('snooze-custom-row');
      if (customRow) customRow.style.display = 'none';
    });
  }

  document.getElementById('btn-close-others').addEventListener('click', async () => {
    if (!(await customConfirm('Close all tabs except the active one?', 'Close Other Tabs', 'Close Tabs', true))) return;
    const count = await closeOtherTabs(currentWindowId);
    await refreshTabCount();
    showToast(`✅ Closed ${count} tab${count !== 1 ? 's' : ''}`, 'success');
  });
}

// ─── Sessions Panel ────────────────────────────────────────
function initSessions() {
  document.getElementById('btn-save-session').addEventListener('click', () => {
    const row = document.getElementById('session-name-row');
    row.style.display = 'flex';
    document.getElementById('session-name-input').focus();
  });

  document.getElementById('btn-cancel-save').addEventListener('click', () => {
    document.getElementById('session-name-row').style.display = 'none';
    document.getElementById('session-name-input').value = '';
  });

  document.getElementById('btn-confirm-save').addEventListener('click', async () => {
    const name = document.getElementById('session-name-input').value.trim() ||
      `Session ${new Date().toLocaleString()}`;
    const btn = document.getElementById('btn-confirm-save');
    btn.disabled = true;
    btn.textContent = 'Saving…';
    try {
      await saveCurrentSession(name, currentWindowId);
      document.getElementById('session-name-row').style.display = 'none';
      document.getElementById('session-name-input').value = '';
      await renderSessions();
      showToast('✅ Session saved!', 'success');
    } catch (e) {
      showToast('❌ Failed to save session', 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Save';
    }
  });

  // Enter key to save
  document.getElementById('session-name-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') document.getElementById('btn-confirm-save').click();
    if (e.key === 'Escape') document.getElementById('btn-cancel-save').click();
  });
}

async function renderSessions() {
  const container = document.getElementById('sessions-list');
  const empty = document.getElementById('sessions-empty');
  const sessions = await getSessions();

  if (!sessions || sessions.length === 0) {
    container.innerHTML = '';
    if (empty) { empty.style.display = 'flex'; container.appendChild(empty); }
    return;
  }

  if (empty) empty.style.display = 'none';

  container.innerHTML = sessions.map((session) => {
    const date = new Date(session.createdAt).toLocaleString(undefined, {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
    });
    return `
      <div class="session-item" data-id="${session.id}">
        <div class="session-header">
          <div class="session-name" title="${escHtml(session.name)}">${escHtml(session.name)}</div>
          <div class="session-actions">
            <button class="session-btn primary" data-action="restore" data-id="${session.id}">Restore</button>
            <button class="session-btn" data-action="export" data-id="${session.id}">Export</button>
            <button class="session-btn danger-btn" data-action="delete" data-id="${session.id}">✕</button>
          </div>
        </div>
        <div class="session-meta">${date} · ${session.tabCount} tab${session.tabCount !== 1 ? 's' : ''}</div>
      </div>
    `;
  }).join('');

  container.querySelectorAll('[data-action="restore"]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.textContent = 'Opening…';
      btn.disabled = true;
      try {
        await restoreSession(btn.dataset.id, true);
        showToast('✅ Session restored in new window', 'success');
        window.close();
      } catch (e) {
        showToast('❌ Failed to restore session', 'error');
        btn.textContent = 'Restore';
        btn.disabled = false;
      }
    });
  });

  container.querySelectorAll('[data-action="delete"]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!(await customConfirm('Delete this session?', 'Delete Session', 'Delete', true))) return;
      await deleteSession(btn.dataset.id);
      await renderSessions();
      showToast('Session deleted', '');
    });
  });

  container.querySelectorAll('[data-action="export"]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const json = await exportSession(btn.dataset.id);
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `forgetabs-session-${btn.dataset.id}.json`;
        a.click();
        URL.revokeObjectURL(url);
        showToast('✅ Session exported', 'success');
      } catch {
        showToast('❌ Export failed', 'error');
      }
    });
  });
}

// ─── Stats Panel ───────────────────────────────────────────
async function renderStats() {
  const stats = await getTabStats(selectedWindowScope || currentWindowId);
  document.getElementById('stat-total').textContent = stats.totalTabs;
  document.getElementById('stat-groups').textContent = stats.groupCount;
  document.getElementById('stat-pinned').textContent = stats.pinnedCount;
  document.getElementById('stat-hibernated').textContent = stats.discardedCount;

  const domainsEl = document.getElementById('top-domains');
  if (!stats.topDomains || stats.topDomains.length === 0) {
    domainsEl.innerHTML = '<div class="empty-state" style="padding:16px"><p>Open some tabs to see domain stats.</p></div>';
    return;
  }
  const max = stats.topDomains[0][1];
  domainsEl.innerHTML = stats.topDomains.map(([domain, count]) => `
    <div class="domain-row">
      <div class="domain-label" title="${escHtml(domain)}">${escHtml(domain)}</div>
      <div class="domain-bar-wrap">
        <div class="domain-bar" style="width:${Math.round((count / max) * 100)}%"></div>
      </div>
      <div class="domain-count">${count}</div>
    </div>
  `).join('');
}

// ─── Toast ─────────────────────────────────────────────────
let toastTimer = null;
function showToast(message, type = '') {
  const toast = document.getElementById('global-toast');
  if (!toast) return;
  toast.textContent = message;
  toast.className = `global-toast show${type ? ` ${type}` : ''}`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.remove('show');
  }, 3000);
}

// ─── Helpers ──────────────────────────────────────────────
function escHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str).replace(/[&<>"'/]/g, (s) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '/': '&#x2F;'
  }[s]));
}

const GROUP_COLOR_MAP = {
  grey: '#8b949e', blue: '#4285f4', red: '#ea4335', yellow: '#fbbc04',
  green: '#34a853', pink: '#ff6d94', purple: '#a142f4', cyan: '#24c1e0', orange: '#ff8c00'
};

function getGroupColorHex(name) {
  return GROUP_COLOR_MAP[name] || '#8b949e';
}

function initSupportEmail() {
  const supportBtn = document.getElementById('popup-support-btn');
  if (!supportBtn) return;
  supportBtn.addEventListener('click', (e) => {
    e.preventDefault();
    const version = chrome.runtime.getManifest().version;
    const ua = navigator.userAgent;
    const bodyText = `Hello ForgeTabs Support,\n\n[Please describe your issue or feedback here]\n\n---\n**Diagnostic Info (Please do not delete)**\nExtension Version: ${version}\nBrowser/OS: ${ua}\n`;
    const formattedBody = bodyText.replace(/\r?\n/g, '\r\n');
    chrome.tabs.create({ url: `mailto:support@forgedottools.com?subject=ForgeTabs%20Feedback&body=${encodeURIComponent(formattedBody)}` });
  });
}

// ─── Quick Search & Command Palette ────────────────────────
let searchSelectedIdx = 0;

function initQuickSearch() {
  const input = document.getElementById('quick-search-input');
  const clearBtn = document.getElementById('btn-clear-search');
  const resultsEl = document.getElementById('quick-search-results');
  if (!input || !resultsEl) return;

  let debounceTimer = null;
  let currentItems = [];

  const closeResults = () => {
    resultsEl.style.display = 'none';
    resultsEl.innerHTML = '';
    currentItems = [];
    searchSelectedIdx = 0;
  };

  const executeItem = async (item) => {
    if (!item) return;
    if (item.type === 'command') {
      closeResults();
      input.value = '';
      clearBtn.style.display = 'none';
      await runPaletteCommand(item.id);
    } else if (item.type === 'tab') {
      await chrome.tabs.update(item.tab.id, { active: true });
      await chrome.windows.update(item.tab.windowId, { focused: true });
      window.close();
    }
  };

  const renderResults = async (q) => {
    const trimmed = q.trim();
    if (!trimmed) {
      closeResults();
      return;
    }

    if (trimmed.startsWith('>')) {
      const cmds = searchCommands(trimmed);
      currentItems = cmds.map((c) => ({ type: 'command', ...c }));
      searchSelectedIdx = 0;
      if (currentItems.length === 0) {
        resultsEl.innerHTML = '<div class="search-result-item"><div class="search-result-info"><div class="search-result-title">No matching commands</div></div></div>';
      } else {
        resultsEl.innerHTML = currentItems.map((c, idx) => `
          <div class="search-result-item${idx === 0 ? ' selected' : ''}" data-idx="${idx}">
            <span>${c.icon}</span>
            <div class="search-result-info">
              <div class="search-result-title">${escHtml(c.title)}</div>
              <div class="search-result-sub">${escHtml(c.desc)}</div>
            </div>
            <span class="search-result-badge">Command</span>
          </div>
        `).join('');
      }
      resultsEl.style.display = 'block';
    } else {
      const matches = await searchAllTabs(trimmed, selectedWindowScope === 'all' ? null : selectedWindowScope);
      currentItems = matches.slice(0, 12).map((m) => ({ type: 'tab', ...m }));
      searchSelectedIdx = 0;
      if (currentItems.length === 0) {
        resultsEl.innerHTML = '<div class="search-result-item"><div class="search-result-info"><div class="search-result-title">No matching tabs</div></div></div>';
      } else {
        resultsEl.innerHTML = currentItems.map((m, idx) => `
          <div class="search-result-item${idx === 0 ? ' selected' : ''}" data-idx="${idx}">
            <div class="search-result-info">
              <div class="search-result-title">${escHtml(m.tab.title || m.tab.url)}</div>
              <div class="search-result-sub">${escHtml(m.tab.url || '')}</div>
            </div>
            ${m.groupTitle ? `<span class="search-result-badge">${escHtml(m.groupTitle)}</span>` : ''}
          </div>
        `).join('');
      }
      resultsEl.style.display = 'block';
    }

    resultsEl.querySelectorAll('.search-result-item[data-idx]').forEach((el) => {
      el.addEventListener('click', () => {
        const idx = parseInt(el.dataset.idx, 10);
        executeItem(currentItems[idx]);
      });
    });
  };

  input.addEventListener('input', () => {
    clearBtn.style.display = input.value ? 'block' : 'none';
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => renderResults(input.value), 80);
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeResults();
      input.value = '';
      clearBtn.style.display = 'none';
      return;
    }
    if (currentItems.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      searchSelectedIdx = (searchSelectedIdx + 1) % currentItems.length;
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      searchSelectedIdx = (searchSelectedIdx - 1 + currentItems.length) % currentItems.length;
    } else if (e.key === 'Enter') {
      e.preventDefault();
      executeItem(currentItems[searchSelectedIdx]);
      return;
    }
    resultsEl.querySelectorAll('.search-result-item[data-idx]').forEach((el, idx) => {
      el.classList.toggle('selected', idx === searchSelectedIdx);
    });
  });

  clearBtn?.addEventListener('click', () => {
    input.value = '';
    clearBtn.style.display = 'none';
    closeResults();
    input.focus();
  });
}

async function runPaletteCommand(id) {
  switch (id) {
    case 'auto-group': {
      const results = await autoGroupByDomain(currentWindowId, true);
      await renderGroups();
      showToast(`✅ Created ${results.length} group(s)`, 'success');
      break;
    }
    case 'ungroup-all': {
      const count = await ungroupAllTabs(currentWindowId);
      await renderGroups();
      showToast(`Ungrouped ${count} tab(s)`, 'success');
      break;
    }
    case 'hibernate': {
      const count = await hibernateTabs(currentWindowId);
      showToast(`💤 Hibernated ${count} tab(s)`, 'success');
      break;
    }
    case 'close-duplicates': {
      const count = await closeDuplicateTabs(currentWindowId);
      await refreshTabCount();
      showToast(count > 0 ? `✅ Closed ${count} duplicate(s)` : 'No duplicates found', 'success');
      break;
    }
    case 'close-inactive': {
      const count = await closeInactiveTabs(currentWindowId);
      await refreshTabCount();
      showToast(count > 0 ? `✅ Closed ${count} inactive tab(s)` : 'No inactive tabs', 'success');
      break;
    }
    case 'snooze-1h': {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (activeTab) {
        await chrome.runtime.sendMessage({
          action: 'snooze-tab',
          payload: { url: activeTab.url, title: activeTab.title, wakeupTime: Date.now() + 3600000 }
        });
        showToast('⏰ Tab Snoozed for 1 hour', 'success');
        setTimeout(() => chrome.tabs.remove(activeTab.id), 700);
      }
      break;
    }
    case 'open-sidepanel':
      if (chrome.sidePanel && currentWindowId) {
        await chrome.sidePanel.open({ windowId: currentWindowId });
        window.close();
      }
      break;
    case 'open-settings':
      chrome.runtime.openOptionsPage();
      window.close();
      break;
  }
}

// ─── Workspaces ────────────────────────────────────────────
function initWorkspaces() {
  const select = document.getElementById('workspace-select');
  const saveBtn = document.getElementById('btn-save-workspace');
  const nameRow = document.getElementById('workspace-name-row');
  const nameInput = document.getElementById('workspace-name-input');
  const confirmBtn = document.getElementById('btn-confirm-workspace');
  const cancelBtn = document.getElementById('btn-cancel-workspace');

  saveBtn?.addEventListener('click', () => {
    if (nameRow) {
      nameRow.style.display = 'flex';
      nameInput?.focus();
    }
  });

  cancelBtn?.addEventListener('click', () => {
    if (nameRow) nameRow.style.display = 'none';
    if (nameInput) nameInput.value = '';
  });

  confirmBtn?.addEventListener('click', async () => {
    const name = nameInput?.value.trim() || `Workspace ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    await createWorkspaceFromWindow(name, '💼', 'blue', currentWindowId);
    if (nameRow) nameRow.style.display = 'none';
    if (nameInput) nameInput.value = '';
    await populateWorkspaceSelect();
    showToast(`✅ Workspace "${name}" saved`, 'success');
  });

  select?.addEventListener('change', async () => {
    const targetId = select.value;
    if (!targetId) return;
    try {
      const ws = await switchWorkspace(targetId, currentWindowId);
      await Promise.all([refreshTabCount(), renderGroups()]);
      showToast(`🚀 Switched to ${ws.name}`, 'success');
    } catch {
      showToast('❌ Failed to switch workspace', 'error');
    }
  });
}

async function populateWorkspaceSelect() {
  const select = document.getElementById('workspace-select');
  if (!select) return;
  const workspaces = await getWorkspaces();
  const activeId = settings.activeWorkspaceId;
  const opts = ['<option value="">Workspace: Select…</option>'];
  for (const ws of workspaces) {
    const sel = ws.id === activeId ? ' selected' : '';
    opts.push(`<option value="${escHtml(ws.id)}"${sel}>${ws.icon || '💼'} ${escHtml(ws.name)} (${ws.tabCount})</option>`);
  }
  select.innerHTML = opts.join('');
}

// ─── Snooze Badge & Inline List ────────────────────────────
function updateSnoozeBadge(count) {
  const badge = document.getElementById('snooze-badge');
  if (!badge) return;
  if (count > 0) {
    badge.textContent = count;
    badge.style.display = 'flex';
  } else {
    badge.style.display = 'none';
  }
}

async function renderPopupSnoozedTabs() {
  const wrap = document.getElementById('popup-snoozed-wrap');
  const list = document.getElementById('popup-snoozed-list');
  if (!wrap || !list) return;

  const tabs = await getSnoozedTabs();
  updateSnoozeBadge(tabs.length);

  if (tabs.length === 0) {
    wrap.style.display = 'none';
    return;
  }

  wrap.style.display = 'block';
  list.innerHTML = tabs.map((t) => {
    const wake = new Date(t.wakeupTime).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    return `
      <div class="popup-snoozed-item">
        <div style="flex:1; min-width:0;">
          <div class="search-result-title">${escHtml(t.title || t.url)}</div>
          <div class="search-result-sub">⏰ ${wake}</div>
        </div>
        <button class="btn btn-ghost btn-sm" data-wake-id="${escHtml(t.id)}" title="Wake now">↗</button>
        <button class="btn btn-ghost btn-sm" data-cancel-id="${escHtml(t.id)}" title="Cancel">✕</button>
      </div>
    `;
  }).join('');

  list.querySelectorAll('[data-wake-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const item = tabs.find((x) => x.id === btn.dataset.wakeId);
      if (item) {
        await chrome.tabs.create({ url: item.url, active: true });
        await removeSnoozedTab(item.id);
        await renderPopupSnoozedTabs();
      }
    });
  });

  list.querySelectorAll('[data-cancel-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await removeSnoozedTab(btn.dataset.cancelId);
      await renderPopupSnoozedTabs();
    });
  });
}
