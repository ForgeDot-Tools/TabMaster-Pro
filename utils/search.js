/**
 * ForgeTabs — Fuzzy Tab Search & Command Palette
 */

export const PALETTE_COMMANDS = [
  { id: 'auto-group',       title: 'Auto Group Tabs',         desc: 'Organize tabs by category & domain', icon: '🗂️', keywords: 'group auto domain category' },
  { id: 'ungroup-all',      title: 'Ungroup All Tabs',        desc: 'Disband all tab groups in window',   icon: '🔓', keywords: 'ungroup disband clear' },
  { id: 'hibernate',        title: 'Hibernate Inactive Tabs', desc: 'Discard background tabs to save RAM', icon: '💤', keywords: 'hibernate discard memory ram sleep' },
  { id: 'close-duplicates', title: 'Close Duplicate Tabs',    desc: 'Remove tabs with identical URLs',    icon: '🧹', keywords: 'duplicate close cleanup' },
  { id: 'close-inactive',   title: 'Close Inactive Tabs',     desc: 'Close stale tabs not visited recently', icon: '🕸️', keywords: 'inactive stale old close' },
  { id: 'snooze-1h',        title: 'Snooze Active Tab (1h)',  desc: 'Close and reopen current tab in 1 hour', icon: '⏰', keywords: 'snooze later 1h' },
  { id: 'open-sidepanel',   title: 'Open Side Panel',         desc: 'Launch persistent tab manager side panel', icon: '📌', keywords: 'sidepanel sidebar dock' },
  { id: 'open-settings',    title: 'Open Settings',           desc: 'Configure ForgeTabs preferences',    icon: '⚙️', keywords: 'settings options config preferences' },
];

/**
 * Compute a fuzzy match score between query and target string.
 * Returns 0 if no match, higher positive number for better matches.
 */
export function fuzzyScore(query, target) {
  if (!query) return 1;
  if (!target) return 0;

  const q = query.toLowerCase().trim();
  const t = target.toLowerCase();
  if (!q) return 1;

  // Exact substring bonus
  const idx = t.indexOf(q);
  if (idx !== -1) {
    return 100 + (idx === 0 ? 40 : 0) - Math.min(idx, 30);
  }

  // Ordered subsequence fuzzy match
  let qi = 0;
  let score = 0;
  let consecutive = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      qi++;
      consecutive++;
      score += 5 + consecutive * 3;
      if (ti === 0 || t[ti - 1] === ' ' || t[ti - 1] === '.' || t[ti - 1] === '/') {
        score += 6; // Word-boundary bonus
      }
    } else {
      consecutive = 0;
    }
  }

  return qi === q.length ? score : 0;
}

/**
 * Search commands when query starts with '>'.
 */
export function searchCommands(rawQuery) {
  const q = rawQuery.replace(/^>\s*/, '').trim();
  if (!q) return PALETTE_COMMANDS.map((cmd) => ({ ...cmd, score: 1 }));

  return PALETTE_COMMANDS
    .map((cmd) => {
      const score = Math.max(
        fuzzyScore(q, cmd.title) * 1.5,
        fuzzyScore(q, cmd.desc),
        fuzzyScore(q, cmd.keywords)
      );
      return { ...cmd, score };
    })
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score);
}

/**
 * Search open tabs across all windows (or a specific windowId).
 */
export async function searchAllTabs(query, windowId = null) {
  const tabQuery = windowId ? { windowId } : {};
  const groupQuery = windowId ? { windowId } : {};
  const [tabs, groups] = await Promise.all([
    chrome.tabs.query(tabQuery),
    chrome.tabGroups.query(groupQuery),
  ]);

  const groupMap = new Map(groups.map((g) => [g.id, g]));
  const q = (query || '').trim();

  const scored = [];
  for (const tab of tabs) {
    const group = tab.groupId !== -1 ? groupMap.get(tab.groupId) : null;
    const groupTitle = group?.title || '';

    if (!q) {
      scored.push({
        tab,
        groupTitle,
        groupColor: group?.color || null,
        score: tab.active ? 2 : 1,
      });
      continue;
    }

    const titleScore = fuzzyScore(q, tab.title || '') * 1.5;
    const urlScore = fuzzyScore(q, tab.url || '');
    const groupScore = groupTitle ? fuzzyScore(q, groupTitle) * 1.1 : 0;
    const score = Math.max(titleScore, urlScore, groupScore);

    if (score > 0) {
      scored.push({
        tab,
        groupTitle,
        groupColor: group?.color || null,
        score,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored;
}
