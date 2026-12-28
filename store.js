// Reads and changes trees. Only the background script uses this, one task at a time, so two
// changes can never overwrite each other.
//
// While the browser runs, trees live in session storage and refer to tabs by id. Ids change
// when the browser restarts, so a copy with hashed addresses goes to local storage. Each
// window writes only its own copy. Older copies are read but never changed, so a window that
// is matched with the wrong one cannot damage it.

import {
  buildNodes, isInsideGroup, planDrop, planIndent, planOutdent, planStep, rootOf, tidyLinks, treeKey,
} from "./tree.js";

const { session, local } = chrome.storage;
const SAVED = "saved-";
const MAX_SAVED = 50;
const RESTORE_TIME = 15_000; // Tabs can arrive one by one while a window is restored.
const GRACE_TIME = 5_000; // The last look at them may run a little late.
const SWITCH_TIME = 4_000; // How long a window may still turn out to match another copy.

const queryTabs = (windowId) => chrome.tabs.query({ windowId });
const storeTree = (windowId, tree) => session.set({ [treeKey(windowId)]: tree });

export async function loadTree(windowId, tabs) {
  // The tabs may already have ids that the stored tree does not know yet.
  for (const [oldId, newId] of newIds) await replaceTabId(oldId, newId);

  const { [treeKey(windowId)]: stored } = await session.get(treeKey(windowId));
  if (stored && !stored.restoring) return stored;

  const tree = stored ? structuredClone(stored) : { id: crypto.randomUUID(), parents: {}, collapsed: [] };
  if (!stored && !tabs[0]?.incognito) {
    // `links` and `folds` are changes made by the user while tabs are still arriving.
    tree.restoring = { until: Date.now() + RESTORE_TIME, seen: [], found: [], links: {}, folds: {} };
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

  // Leave trees alone that are being moved, or moved past, while tabs of theirs are missing.
  const first = Math.min(node.index, plan.before);
  const last = Math.max(node.index + node.size, plan.before);
  const roots = new Set(nodes.slice(first, last).map(rootOf));
  const affected = nodes.filter((other) => roots.has(rootOf(other)));
  if (await isIncomplete(tree, affected.map(({ tab }) => tab))) return;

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
function splitIntoUnits(nodes, node, before) {
  const units = [];
  const joinsGroup = isInsideGroup(nodes, before);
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
    units.push({ tabId: nodes[i].tab.id, size: 1, staysUngrouped: groupId < 0 && !joinsGroup });
    i++;
  }
  return units;
}

// Chromium can give a tab a new id while it is being moved.
const newIds = new Map();
export const noteNewId = (oldId, newId) => newIds.set(oldId, newId);

async function moveTab(tabId, index) {
  try {
    return await chrome.tabs.move(tabId, { index });
  } catch (error) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (!newIds.has(tabId)) throw error;
    return chrome.tabs.move(newIds.get(tabId), { index });
  }
}

async function moveUnit({ groupId, tabId }, index) {
  if (groupId !== undefined) return chrome.tabGroups.move(groupId, { index });
  const [tab] = [await moveTab(tabId, index)].flat(); // Firefox answers with a list.
  return tab;
}

// Firefox adds a tab to the group of the neighbor it moves past.
async function leaveGroup({ staysUngrouped }, tab, index, forward) {
  if (!staysUngrouped || !(tab?.groupId >= 0)) return;
  try {
    await chrome.tabs.ungroup(tab.id);
  } catch {
    // Come back from the other side, past the other neighbor.
    await chrome.tabs.move(tab.id, { index: index + (forward ? 1 : -1) });
  }
  if ((await chrome.tabs.get(tab.id)).index !== index) await chrome.tabs.move(tab.id, { index });
  if ((await chrome.tabs.get(tab.id)).groupId >= 0) throw new Error("The tab is stuck in a group.");
}

export async function moveBranch(nodes, node, before) {
  const end = node.index + node.size;
  if (before === node.index || before === end) return;

  const forward = before > node.index;
  const moved = [];
  let movedSize = 0;
  try {
    for (const unit of splitIntoUnits(nodes, node, before)) {
      const index = forward ? before - unit.size : before + movedSize;
      const tab = await moveUnit(unit, index);
      moved.push(unit);
      movedSize += unit.size;
      await leaveGroup(unit, tab, index, forward);
    }
  } catch (error) {
    // Put back what already moved, so that the branch stays together.
    let offset = 0;
    for (const unit of moved) {
      const index = forward ? node.index + offset : node.index + movedSize - unit.size;
      await moveUnit(unit, index)
        .then((tab) => leaveGroup(unit, tab, index, !forward))
        .catch(console.error);
      offset += unit.size;
    }
    throw error;
  }
}

export async function replaceTabId(oldId, newId) {
  const rename = (id) => (id === oldId ? newId : id);
  const renameKeys = (object) =>
    Object.fromEntries(Object.entries(object).map(([id, value]) => [rename(Number(id)), value]));
  const renameLinks = (links) =>
    renameKeys(Object.fromEntries(Object.entries(links).map(([id, parent]) => [id, rename(parent)])));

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
    if (JSON.stringify(renamed) !== JSON.stringify(tree)) await session.set({ [key]: renamed });
  }
  newIds.delete(oldId);
}

export const forgetWindow = (windowId) => session.remove(treeKey(windowId));

// Saving and restoring. A saved tab is [hashed address, index of its parent or -1, collapsed].

function hash(text) {
  let value = 5381;
  for (let i = 0; i < text.length; i++) value = (Math.imul(value, 33) ^ text.charCodeAt(i)) >>> 0;
  return value.toString(36);
}

const hashTab = (tab) => hash(tab.pendingUrl || tab.url || "");

// Brings this window's saved copy up to date. Private windows are never saved.
export async function save({ windowId }) {
  const tabs = await queryTabs(windowId);
  if (!tabs.length || tabs[0].incognito) return;
  const tree = await loadTree(windowId, tabs);

  const key = SAVED + tree.id;
  const nodes = buildNodes(tabs, tree.parents);
  // A window that came from an older copy is saved even without nested tabs. Otherwise the
  // older copy would bring back a tree that the user took apart.
  if (tree.source || nodes.some((node) => node.parent)) {
    const saved = nodes.map(({ tab, parent }) => [
      hashTab(tab),
      parent ? parent.index : -1,
      tree.collapsed.includes(tab.id) ? 1 : 0,
    ]);
    const { [key]: old } = await local.get(key);
    if (JSON.stringify(old?.tabs) !== JSON.stringify(saved)) {
      await local.set({ [key]: { time: Date.now(), tabs: saved } });
    }
  } else {
    await local.remove(key);
  }
}

// Matches the window with an older copy, again each time until the time is up. Tabs that arrive
// first can fit a smaller copy, so for a moment another copy may take over, but only when it
// contains a tab that just arrived. Otherwise closing a tab could bring back an outdated copy.
async function restore(tree, tabs) {
  const { restoring } = tree;
  const now = Date.now();
  if (now < restoring.until + GRACE_TIME) {
    const copies = await readOlderCopies(tree);
    const name = (tab) => `${tab.id} ${hashTab(tab)}`; // A loading tab gets its address later.
    const seen = new Set(restoring.seen);
    const arrived = tabs.filter((tab) => !seen.has(name(tab))).map(({ id }) => id);
    restoring.seen = tabs.map(name);

    const canSwitch = now < restoring.switchUntil;
    const best = pickCopy(copies, tree, tabs, canSwitch ? arrived : []);
    if (best) {
      tree.source = best.key;
      restoring.switchUntil ??= now + SWITCH_TIME;
      restoring.found = fillGaps(best.found, tabs);
      applySaved(tree, best.saved);
    }
    await removeOldCopies(copies, tree.source);
    if (copies.length && now < restoring.until) return;
  }
  delete tree.restoring;
}

// Copies that do not belong to an open window, newest first.
async function readOlderCopies({ id: ownId }) {
  const [stored, trees, windows] = await Promise.all([
    local.get(null),
    session.get(null),
    chrome.windows.getAll(),
  ]);
  const openTrees = windows.map(({ id }) => trees[treeKey(id)]).filter(Boolean);
  const own = new Set([ownId, ...openTrees.map(({ id }) => id)].map((id) => SAVED + id));
  const sources = new Set(openTrees.filter(({ id }) => id !== ownId).map(({ source }) => source));
  const copies = Object.entries(stored)
    .filter(([key]) => key.startsWith(SAVED) && !own.has(key))
    .sort(([, a], [, b]) => b.time - a.time);
  return copies.map(([key, { tabs }]) => ({ key, saved: tabs, isUsed: sources.has(key) }));
}

async function removeOldCopies(copies, source) {
  const old = copies.slice(MAX_SAVED).filter(({ key, isUsed }) => !isUsed && key !== source);
  if (old.length) await local.remove(old.map(({ key }) => key));
}

// The copy that has the most in common with the open tabs, at least half. Of equal copies it
// takes one that no other window uses, then the newest. To replace the current copy, another
// one must contain a tab that just arrived.
function pickCopy(copies, tree, tabs, arrived) {
  let best = null;
  for (const { key, saved, isUsed } of copies) {
    const isCurrent = key === tree.source;
    const found = findTabs(saved, isCurrent ? tree.restoring.found : [], tabs);
    const shared = found.filter((id) => id !== null).length;
    const likeness = shared / (saved.length + tabs.length - shared);
    const isAllowed = !tree.source || arrived.some((id) => found.includes(id));
    if (!isCurrent && (likeness < 0.5 || !isAllowed)) continue;
    if (!best || likeness > best.likeness || (likeness === best.likeness && best.isUsed && !isUsed)) {
      best = { key, saved, found, likeness, isUsed };
    }
  }
  return best;
}

// Whether the trees of these tabs still miss tabs. Rearranging them now would cut those off.
async function isIncomplete(tree, tabs) {
  if (!tree.restoring || !tree.source) return false;
  const { [tree.source]: copy } = await local.get(tree.source);
  if (!copy) return false;
  const { found } = tree.restoring;
  const roots = [];
  copy.tabs.forEach(([, parent], i) => roots.push(parent < 0 ? i : roots[parent]));
  const isNested = (i) => copy.tabs[i][1] >= 0 || roots.lastIndexOf(i) > i;
  const incomplete = new Set(roots.filter((_, i) => found[i] === null && isNested(i)));
  return tabs.some(({ id, status }) => {
    const i = found.indexOf(id);
    // A tab that is still loading may turn out to be the missing one.
    return i < 0 ? incomplete.size > 0 && status === "loading" : incomplete.has(roots[i]);
  });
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
