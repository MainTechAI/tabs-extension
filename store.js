// Reads and changes trees. Only the background script uses this, one task at a time, so two
// changes can never overwrite each other.
//
// While the browser runs, trees live in session storage and refer to tabs by id. Ids change
// when the browser restarts, so a copy with hashed addresses goes to local storage.

import {
  buildNodes, planDrop, planIndent, planOutdent, planStep, tidyLinks, treeKey,
} from "./tree.js";

const { session, local } = chrome.storage;
const SAVED = "saved-";
const MAX_SAVED = 20;
const RESTORE_TIME = 15_000; // Tabs can arrive one by one while a window is restored.

const queryTabs = (windowId) => chrome.tabs.query({ windowId });
const storeTree = (windowId, tree) => session.set({ [treeKey(windowId)]: tree });

export async function loadTree(windowId, tabs) {
  const { [treeKey(windowId)]: stored } = await session.get(treeKey(windowId));
  if (stored && !stored.restoring) return stored;

  const tree = stored ? structuredClone(stored) : { id: crypto.randomUUID(), parents: {}, collapsed: [] };
  if (!stored && !tabs[0]?.incognito) {
    // `links` and `folds` are changes made by the user while tabs are still arriving.
    tree.restoring = { until: Date.now() + RESTORE_TIME, key: null, found: [], links: {}, folds: {} };
  }
  if (tree.restoring) await restore(tree, tabs);
  if (JSON.stringify(tree) !== JSON.stringify(stored)) await storeTree(windowId, tree);
  return tree;
}

export const load = async ({ windowId }) => {
  await loadTree(windowId, await queryTabs(windowId));
};

const PLANS = {
  drop: planDrop,
  up: (nodes, node) => planStep(nodes, node, -1),
  down: (nodes, node) => planStep(nodes, node, 1),
  indent: planIndent,
  outdent: planOutdent,
};

export async function arrange({ windowId, tabId, action, targetId = null, where }) {
  const tabs = await queryTabs(windowId);
  const tree = await loadTree(windowId, tabs);
  const nodes = buildNodes(tabs, tree.parents);
  const find = (id) => nodes.find(({ tab }) => tab.id === id);
  const node = find(tabId);
  const target = find(targetId);
  if (!node || (targetId !== null && !target)) return;
  const plan = PLANS[action](nodes, node, target, where);
  if (!plan) return;

  // The browser can refuse a move, so change the tree only afterwards.
  await moveBranch(nodes, node, plan.before);
  const parentId = plan.parent?.tab.id ?? null;
  tree.parents = tidyLinks(tree.parents, nodes);
  if (parentId === null) delete tree.parents[tabId];
  else tree.parents[tabId] = parentId;
  if (tree.restoring) tree.restoring.links[tabId] = parentId;
  await storeTree(windowId, tree);
}

export async function collapse({ windowId, tabId, collapsed }) {
  const tree = await loadTree(windowId, await queryTabs(windowId));
  tree.collapsed = tree.collapsed.filter((id) => id !== tabId);
  if (collapsed) tree.collapsed.push(tabId);
  if (tree.restoring) tree.restoring.folds[tabId] = collapsed;
  await storeTree(windowId, tree);
}

// Moving

// The browser moves one tab or one tab group at a time. Groups that lie completely inside
// the branch move as a whole, which keeps their name and color.
function splitIntoUnits(nodes, node) {
  const units = [];
  const end = node.index + node.size;
  const groupOf = (index) => nodes[index]?.tab.groupId ?? -1;
  for (let i = node.index; i < end; ) {
    const groupId = groupOf(i);
    let next = i + 1;
    if (groupId >= 0 && chrome.tabGroups && groupOf(i - 1) !== groupId) {
      while (groupOf(next) === groupId) next++;
      if (next <= end) {
        units.push({ groupId, size: next - i });
        i = next;
        continue;
      }
    }
    units.push({ tabId: nodes[i].tab.id, size: 1 });
    i++;
  }
  return units;
}

// Chromium can give a tab a new id while it is being moved.
const newIds = new Map();
export const noteNewId = (oldId, newId) => newIds.set(oldId, newId);

async function moveUnit({ groupId, tabId }, index) {
  if (groupId !== undefined) return chrome.tabGroups.move(groupId, { index });
  try {
    await chrome.tabs.move(tabId, { index });
  } catch (error) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (!newIds.has(tabId)) throw error;
    await chrome.tabs.move(newIds.get(tabId), { index });
  }
}

export async function moveBranch(nodes, node, before) {
  const end = node.index + node.size;
  if (before === node.index || before === end) return;

  const forward = before > node.index;
  const moved = [];
  let movedSize = 0;
  try {
    for (const unit of splitIntoUnits(nodes, node)) {
      await moveUnit(unit, forward ? before - unit.size : before + movedSize);
      moved.push(unit);
      movedSize += unit.size;
    }
  } catch (error) {
    // Put back what already moved, so that the branch stays together.
    let offset = 0;
    for (const unit of moved) {
      const index = forward ? node.index + offset : node.index + movedSize - unit.size;
      await moveUnit(unit, index).catch(console.error);
      offset += unit.size;
    }
    throw error;
  }
}

// Returns the windows whose tree changed.
export async function replaceTabId(oldId, newId) {
  const rename = (id) => (id === oldId ? newId : id);
  const renameKeys = (object) =>
    Object.fromEntries(Object.entries(object).map(([id, value]) => [rename(Number(id)), value]));
  const renameLinks = (links) =>
    renameKeys(Object.fromEntries(Object.entries(links).map(([id, parent]) => [id, rename(parent)])));

  const changed = [];
  for (const [key, tree] of Object.entries(await session.get(null))) {
    if (!tree.parents) continue;
    const renamed = { ...tree, parents: renameLinks(tree.parents), collapsed: tree.collapsed.map(rename) };
    if (tree.restoring) {
      const { found, links, folds } = tree.restoring;
      renamed.restoring = {
        ...tree.restoring,
        found: found.map(rename),
        links: renameLinks(links),
        folds: renameKeys(folds),
      };
    }
    if (JSON.stringify(renamed) === JSON.stringify(tree)) continue;
    await session.set({ [key]: renamed });
    changed.push(Number(key.slice(treeKey("").length)));
  }
  newIds.delete(oldId);
  return changed;
}

export const forgetWindow = (windowId) => session.remove(treeKey(windowId));

// Saving and restoring. A saved tab is [hashed address, index of its parent or -1, collapsed].

function hash(text) {
  let value = 5381;
  for (let i = 0; i < text.length; i++) value = (Math.imul(value, 33) ^ text.charCodeAt(i)) >>> 0;
  return value.toString(36);
}

const hashTab = (tab) => hash(tab.pendingUrl || tab.url || "");

// Brings the saved copy up to date. Private windows are never saved. While a window is being
// restored nothing is overwritten. Then this returns the time to try again.
export async function save({ windowId }) {
  const tabs = await queryTabs(windowId);
  if (!tabs.length || tabs[0].incognito) return;
  const tree = await loadTree(windowId, tabs);
  if (tree.restoring) return tree.restoring.until;

  const key = SAVED + tree.id;
  const nodes = buildNodes(tabs, tree.parents);
  if (!nodes.some((node) => node.parent)) return void (await local.remove(key));

  const saved = nodes.map(({ tab, parent }) => [
    hashTab(tab),
    parent ? parent.index : -1,
    tree.collapsed.includes(tab.id) ? 1 : 0,
  ]);
  const { [key]: old } = await local.get(key);
  if (JSON.stringify(old?.tabs) !== JSON.stringify(saved)) {
    await local.set({ [key]: { time: Date.now(), tabs: saved } });
  }
}

// Matches the window with a saved tree. More tabs can make another saved tree fit better, so
// the choice is only final when it fits exactly or the time is up.
async function restore(tree, tabs) {
  const { restoring } = tree;
  if (Date.now() > restoring.until) {
    delete tree.restoring;
    return;
  }
  const candidates = await findUnusedTrees(tree.id);
  const best = pickSavedTree(candidates, restoring, tabs);
  if (best) {
    tree.id = best.key.slice(SAVED.length);
    restoring.key = best.key;
    restoring.found = fillGaps(best.found, tabs);
    applySaved(tree, best.saved);
  }
  const settled = best
    ? best.saved.length === tabs.length && !restoring.found.includes(null)
    : !candidates.length;
  if (settled) delete tree.restoring;
}

// Saved trees that no other open window uses, newest first.
async function findUnusedTrees(ownId) {
  const [stored, trees, windows] = await Promise.all([
    local.get(null),
    session.get(null),
    chrome.windows.getAll(),
  ]);
  const inUse = new Set(windows.map(({ id }) => trees[treeKey(id)]?.id).filter((id) => id !== ownId));
  const unused = Object.entries(stored)
    .filter(([key]) => key.startsWith(SAVED) && !inUse.has(key.slice(SAVED.length)))
    .sort(([, a], [, b]) => b.time - a.time);
  await local.remove(unused.slice(MAX_SAVED).map(([key]) => key));
  return unused.slice(0, MAX_SAVED).map(([key, { tabs }]) => ({ key, saved: tabs }));
}

function pickSavedTree(candidates, restoring, tabs) {
  let best = null;
  for (const { key, saved } of candidates) {
    const isCurrent = key === restoring.key;
    const found = findTabs(saved, isCurrent ? restoring.found : [], tabs);
    const nested = saved.map(([, parent], i) => [parent, i]).filter(([parent]) => parent >= 0);
    // Count nested pairs, because a few common addresses alone prove nothing.
    const links = nested.filter(([parent, i]) => found[i] !== null && found[parent] !== null).length;
    if (!isCurrent && (!links || links * 2 < nested.length)) continue;
    const missing = found.filter((id) => id === null).length;
    if (!best || links > best.links || (links === best.links && missing < best.missing)) {
      best = { key, saved, found, links, missing };
    }
  }
  return best;
}

function applySaved(tree, saved) {
  const { found, links, folds } = tree.restoring;
  const parents = {};
  const collapsed = new Set();
  saved.forEach(([, parent, isCollapsed], i) => {
    if (found[i] === null) return;
    while (parent >= 0 && found[parent] === null) parent = saved[parent][1];
    if (parent >= 0) parents[found[i]] = found[parent];
    if (isCollapsed) collapsed.add(found[i]);
  });
  for (const [id, parent] of Object.entries(links)) {
    if (parent === null) delete parents[id];
    else parents[id] = parent;
  }
  for (const [id, isCollapsed] of Object.entries(folds)) {
    if (isCollapsed) collapsed.add(Number(id));
    else collapsed.delete(Number(id));
  }
  tree.parents = parents;
  tree.collapsed = [...collapsed];
}

// For each saved tab, the id of the open tab that matches it, or null. Earlier matches stay,
// because a tab may have moved on to another address since.
function findTabs(saved, earlier, tabs) {
  const open = new Set(tabs.map(({ id }) => id));
  const kept = saved.map((_, i) => (open.has(earlier[i]) ? earlier[i] : null));
  const used = new Set(kept);
  const waiting = Map.groupBy(tabs.filter(({ id }) => !used.has(id)), hashTab);
  return saved.map(([address], i) => kept[i] ?? waiting.get(address)?.shift()?.id ?? null);
}

// A tab that changed address still counts when the tabs on both sides are in place.
function fillGaps(found, tabs) {
  if (found.length !== tabs.length) return found;
  const taken = new Set(found);
  const inPlace = (i) => found[i] !== undefined && found[i] === tabs[i].id;
  return found.map((id, i) =>
    id === null && !taken.has(tabs[i].id) && inPlace(i - 1) && inPlace(i + 1) ? tabs[i].id : id,
  );
}
