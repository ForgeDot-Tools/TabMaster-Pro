/**
 * ForgeTabs — Persistent Side Panel Logic
 */

import { getSettings } from '../utils/storage.js';
import { autoGroupByDomain, hibernateTabs, getGroupsWithTabs, getAllWindowsSummary } from '../utils/tabManager.js';
import { getWorkspaces, switchWorkspace } from '../utils/sessionManager.js';
import { fuzzyScore } from '../utils/search.js';

const GROUP_COLOR_MAP = {
  grey: '#8b949e', blue: '#4285f4', red: '#ea4335', yellow: '#fbbc04',
  green: '#34a853', pink: '#ff6d94', purple: '#a142f4', cyan: '#24c1e0', orange: '#ff8c00'
};

let currentWindowId = null;
let selectedScope = null;
let filterQuery = '';
let refreshTimer = null;

function escHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str).replace(/[&<>"'/]/g, (s) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '/': '&#x2F;'
  }[s]));
}

function showToast(msg) {
  const el = document.getElementById('sp-toast');
  if (!el) return;
  el.textContent = msg;
  el.className = 'global-toast show success';
  setTimeout(() => el.classList.remove('show'), 2500);
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(renderTree, 150);
}

document.addEventListener('DOMContentLoaded', async () => {
  const [win, settings, windowsList] = await Promise.all([
    chrome.windows.getCurrent(),
    getSettings(),
    getAllWindowsSummary(),
  ]);
  currentWindowId = win?.id;
  selectedScope = currentWindowId;

  const theme = settings.theme || 'dark';
  if (theme === 'system') {
    const isDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
    document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
  } else {
    document.documentElement.setAttribute('data-theme', theme);
  }

  const winSelect = document.getElementById('sp-window-select');
  if (winSelect && windowsList) {
    const opts = [
      `<option value="${currentWindowId}">This Window</option>`,
      `<option value="all">All Windows (${windowsList.length})</option>`,
    ];
    for (const w of windowsList) {
      if (w.id !== currentWindowId) opts.push(`<option value="${w.id}">Window ${w.index}</option>`);
    }
    winSelect.innerHTML = opts.join('');
    winSelect.addEventListener('change', () => {
      selectedScope = winSelect.value === 'all' ? 'all' : parseInt(winSelect.value, 10);
      renderTree();
    });
  }

  document.getElementById('sp-btn-settings')?.addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });

  document.getElementById('sp-search-input')?.addEventListener('input', (e) => {
    filterQuery = e.target.value.trim();
    renderTree();
  });

  document.getElementById('sp-auto-group')?.addEventListener('click', async () => {
    const targetWin = selectedScope === 'all' ? currentWindowId : selectedScope;
    const res = await autoGroupByDomain(targetWin, true);
    showToast(`Grouped into ${res.length} group(s)`);
    renderTree();
  });

  document.getElementById('sp-hibernate')?.addEventListener('click', async () => {
    const count = await hibernateTabs(selectedScope);
    showToast(`Hibernated ${count} tab(s)`);
    renderTree();
  });

  await populateWorkspaces(settings.activeWorkspaceId);
  await renderTree();

  // Live sync with browser tab events (debounced)
  chrome.tabs.onCreated.addListener(scheduleRefresh);
  chrome.tabs.onRemoved.addListener(scheduleRefresh);
  chrome.tabs.onUpdated.addListener((_, changeInfo) => {
    if (changeInfo.title || changeInfo.status === 'complete' || 'groupId' in changeInfo || 'discarded' in changeInfo) {
      scheduleRefresh();
    }
  });
  chrome.tabs.onActivated.addListener(scheduleRefresh);
  chrome.tabGroups.onUpdated.addListener(scheduleRefresh);
});

async function populateWorkspaces(activeId) {
  const select = document.getElementById('sp-workspace-select');
  if (!select) return;
  const workspaces = await getWorkspaces();
  const opts = ['<option value="">Workspace: Select…</option>'];
  for (const ws of workspaces) {
    opts.push(`<option value="${escHtml(ws.id)}"${ws.id === activeId ? ' selected' : ''}>${ws.icon || '💼'} ${escHtml(ws.name)}</option>`);
  }
  select.innerHTML = opts.join('');
  select.addEventListener('change', async () => {
    if (!select.value) return;
    const ws = await switchWorkspace(select.value, currentWindowId);
    showToast(`Switched to ${ws.name}`);
    renderTree();
  });
}

async function renderTree() {
  const container = document.getElementById('sp-tree');
  const countEl = document.getElementById('sp-tab-count');
  if (!container) return;

  const groups = await getGroupsWithTabs(selectedScope);
  const totalTabs = groups.reduce((acc, g) => acc + g.tabs.length, 0);
  if (countEl) countEl.textContent = `${totalTabs} tab${totalTabs !== 1 ? 's' : ''}`;

  const q = filterQuery;
  const filteredGroups = groups
    .map((g) => {
      if (!q) return g;
      const matchingTabs = g.tabs.filter((t) => fuzzyScore(q, t.title || '') > 0 || fuzzyScore(q, t.url || '') > 0);
      return { ...g, tabs: matchingTabs };
    })
    .filter((g) => g.tabs.length > 0);

  if (filteredGroups.length === 0) {
    container.innerHTML = '<div class="empty-state"><p>No matching tabs found.</p></div>';
    return;
  }

  container.innerHTML = filteredGroups.map((g) => {
    const hex = GROUP_COLOR_MAP[g.color] || '#8b949e';
    const tabsHtml = g.tabs.map((t) => `
      <div class="sp-tab-row${t.active ? ' active' : ''}${t.discarded ? ' discarded' : ''}" data-tab-id="${t.id}" data-win-id="${t.windowId}">
        <span class="sp-tab-title" title="${escHtml(t.url || '')}">${escHtml(t.title || t.url || 'Untitled')}</span>
        <button class="sp-tab-close" data-close-id="${t.id}" title="Close tab">✕</button>
      </div>
    `).join('');

    return `
      <div class="sp-group-card">
        <div class="sp-group-header" data-group-id="${g.id}">
          <div class="group-color-dot" style="background:${hex}"></div>
          <span class="sp-group-title">${escHtml(g.title || 'Unnamed')}</span>
          <span class="sp-group-count">${g.tabs.length}</span>
        </div>
        <div class="sp-tab-list">${tabsHtml}</div>
      </div>
    `;
  }).join('');

  container.querySelectorAll('.sp-tab-row').forEach((row) => {
    row.addEventListener('click', async (e) => {
      if (e.target.closest('.sp-tab-close')) return;
      const tabId = parseInt(row.dataset.tabId, 10);
      const winId = parseInt(row.dataset.winId, 10);
      await chrome.tabs.update(tabId, { active: true });
      await chrome.windows.update(winId, { focused: true });
    });
  });

  container.querySelectorAll('.sp-tab-close').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const tabId = parseInt(btn.dataset.closeId, 10);
      await chrome.tabs.remove(tabId);
    });
  });
}
