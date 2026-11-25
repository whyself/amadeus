const VALID_COLORS = new Set([
  "grey",
  "blue",
  "red",
  "yellow",
  "green",
  "pink",
  "purple",
  "cyan",
  "orange",
]);

const managedGroupIdByWindow = new Map();
let syncChain = Promise.resolve();

function normalizeColor(color) {
  return typeof color === "string" && VALID_COLORS.has(color) ? color : "purple";
}

function normalizeTitle(title) {
  return typeof title === "string" && title.trim().length > 0 ? title.trim() : "Amadeus";
}

async function resolveOwnedGroupId(windowId) {
  const existingId = managedGroupIdByWindow.get(windowId);
  if (typeof existingId !== "number") return null;
  try {
    const group = await chrome.tabGroups.get(existingId);
    if (group && group.windowId === windowId) {
      return existingId;
    }
  } catch {
    void 0;
  }
  managedGroupIdByWindow.delete(windowId);
  return null;
}

async function findOrCreateOwnedGroup(windowId, tabIds, title, color) {
  const ownedId = await resolveOwnedGroupId(windowId);
  let groupId;
  if (ownedId !== null) {
    groupId = await chrome.tabs.group({ groupId: ownedId, tabIds });
  } else {
    groupId = await chrome.tabs.group({ createProperties: { windowId }, tabIds });
    managedGroupIdByWindow.set(windowId, groupId);
  }
  await chrome.tabGroups.update(groupId, {
    title,
    color,
    collapsed: false,
  });
  return groupId;
}

async function runSyncManagedTabs(options) {
  const title = normalizeTitle(options && options.title);
  const color = normalizeColor(options && options.color);

  const allTabs = await chrome.tabs.query({});
  const byWindow = new Map();

  for (const tab of allTabs) {
    if (typeof tab.id !== "number" || typeof tab.windowId !== "number") continue;
    const url = typeof tab.url === "string" ? tab.url : "";
    if (url.startsWith("chrome-extension://")) continue;
    const bucket = byWindow.get(tab.windowId);
    if (bucket) {
      bucket.push(tab.id);
    } else {
      byWindow.set(tab.windowId, [tab.id]);
    }
  }

  let groupedCount = 0;
  let lastGroupId = null;
  for (const [windowId, tabIds] of byWindow.entries()) {
    if (tabIds.length === 0) continue;
    lastGroupId = await findOrCreateOwnedGroup(windowId, tabIds, title, color);
    groupedCount += tabIds.length;
  }

  return {
    ok: true,
    title,
    color,
    groupId: lastGroupId,
    groupedCount,
  };
}

function syncManagedTabs(options) {
  const next = syncChain.then(() => runSyncManagedTabs(options));
  syncChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function getGroupState() {
  const groups = [];
  for (const [windowId, groupId] of [...managedGroupIdByWindow.entries()]) {
    try {
      const g = await chrome.tabGroups.get(groupId);
      groups.push({
        id: g.id,
        title: g.title ?? "",
        color: g.color,
        windowId: g.windowId,
        collapsed: g.collapsed,
      });
    } catch {
      managedGroupIdByWindow.delete(windowId);
    }
  }
  return { ok: true, groups };
}

globalThis.__amadeusTabGroupBridge = {
  syncManagedTabs,
  getGroupState,
};
