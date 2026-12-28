// Reads and changes trees. Only the background script uses this, one task at a time, so two
// changes can never overwrite each other.
//
// While the browser runs, trees live in session storage and refer to tabs by id. Ids change
// when the browser restarts, so a copy with hashed addresses goes to local storage.

import {
  buildNodes, parentsOf, planDrop, planIndent, planOutdent, planStep, treeKey,
} from "./tree.js";

const { session, local } = chrome.storage;
const SAVED = "saved-";
const MAX_SAVED = 20;
const RESTORE_TIME = 60_000; // Tabs can arrive one by one while a window is restored.

const queryTabs = (windowId) => chrome.tabs.query({ windowId });

export async function loadTree(windowId, tabs) {
  const key = treeKey(windowId);
  const { [key]: stored } = await session.get(key);
  if (stored && !stored.restoring) return stored;

  const tree = structuredClone(stored) ?? { id: crypto.randomUUID(), parents: {}, collapsed: [] };
  if (!stored && !tabs[0]?.incognito) tree.restoring = { until: Date.now() + RESTORE_TIME };
  if (stored && Date.now() > tree.restoring.until) delete tree.restoring;
  if (tree.restoring) await restore(tree, tabs);

  if (JSON.stringify(tree) !== JSON.stringify(stored)) await session.set({ [key]: tree });
  return tree;
}

const storeTree = (windowId, tree) => session.set({ [treeKey(windowId)]: tree });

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
  const parents = parentsOf(nodes);
  if (plan.parent) parents[tabId] = plan.parent.tab.id;
  else delete parents[tabId];
  delete tree.restoring;
  await storeTree(windowId, { ...tree, parents });
  await save({ windowId });
}

export async function collapse({ windowId, tabId, collapsed }) {
  const tree = await loadTree(windowId, await queryTabs(windowId));
  const others = tree.collapsed.filter((id) => id !== tabId);
  await storeTree(windowId, { ...tree, collapsed: collapsed ? [...others, tabId] : others });
  await save({ windowId });
}

export async function moveBranch(nodes, node, before) {
  const branch = nodes.slice(node.index, node.index + node.size).map(({ tab }) => tab);
  const forward = before > node.index;
  if (before === node.index || before === node.index + node.size) return;
  for (const [offset, { id }] of branch.entries()) {
    await chrome.tabs.move(id, { index: forward ? before - 1 : before + offset });
  }
  await regroup(nodes, branch);
}

// Moving tabs one by one takes all but the last out of their browser tab group. When the
// whole group was moved, put it back together.
async function regroup(nodes, branch) {
  const inBranch = new Set(branch);
  for (const groupId of new Set(branch.map((tab) => tab.groupId))) {
    if (!(groupId >= 0)) continue; // -1 for none, undefined where groups do not exist
    const members = nodes.map(({ tab }) => tab).filter((tab) => tab.groupId === groupId);
    if (!members.every((tab) => inBranch.has(tab))) continue;
    const moved = await Promise.all(members.map(({ id }) => chrome.tabs.get(id)));
    const left = moved.filter((tab) => tab.groupId === -1).map(({ id }) => id);
    if (left.length && left.length < members.length) await chrome.tabs.group({ groupId, tabIds: left });
  }
}

// Chromium can give a tab a new id when it puts it to sleep.
export async function replaceTabId(oldId, newId) {
  const rename = (id) => (id === oldId ? newId : id);
  for (const [key, tree] of Object.entries(await session.get(null))) {
    if (!tree.parents) continue;
    const links = Object.entries(tree.parents).map(([id, parent]) => [rename(Number(id)), rename(parent)]);
    const renamed = { ...tree, parents: Object.fromEntries(links), collapsed: tree.collapsed.map(rename) };
    if (tree.restoring?.found) {
      renamed.restoring = { ...tree.restoring, found: tree.restoring.found.map(rename) };
    }
    if (JSON.stringify(renamed) !== JSON.stringify(tree)) await session.set({ [key]: renamed });
  }
}

export const forgetWindow = (windowId) => session.remove(treeKey(windowId));

// Saving and restoring. A saved tab is [hashed address, index of its parent or -1, collapsed].

function hash(text) {
  let value = 5381;
  for (let i = 0; i < text.length; i++) value = (Math.imul(value, 33) ^ text.charCodeAt(i)) >>> 0;
  return value.toString(36);
}

const hashTab = (tab) => hash(tab.pendingUrl || tab.url || "");

// Keeps the saved copy up to date. Private windows are never saved.
export async function save({ windowId }) {
  const tabs = await queryTabs(windowId);
  if (!tabs.length || tabs[0].incognito) return;
  const tree = await loadTree(windowId, tabs);
  if (tree.restoring) return; // Some saved tabs may still be on their way.

  const key = SAVED + tree.id;
  const nodes = buildNodes(tabs, tree.parents);
  if (!nodes.some((node) => node.parent)) return local.remove(key);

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

async function restore(tree, tabs) {
  const { restoring } = tree;
  if (!restoring.tabs && !(await claimSaved(tree, tabs))) return;

  const { tabs: saved } = restoring;
  const known = new Set(restoring.found);
  const found = (restoring.found = fillGaps(findTabs(saved, restoring.found, tabs), tabs));
  saved.forEach(([, parent, collapsed], i) => {
    if (found[i] === null) return;
    while (parent >= 0 && found[parent] === null) parent = saved[parent][1];
    if (parent >= 0) tree.parents[found[i]] = found[parent];
    if (collapsed && !known.has(found[i])) tree.collapsed.push(found[i]);
  });
  if (!found.includes(null)) delete tree.restoring;
}

// Picks the saved tree that fits this window best, unless another window already uses it.
async function claimSaved(tree, tabs) {
  const [stored, trees, windows] = await Promise.all([
    local.get(null),
    session.get(null),
    chrome.windows.getAll(),
  ]);
  const inUse = new Set(windows.map(({ id }) => SAVED + trees[treeKey(id)]?.id));
  const candidates = Object.entries(stored)
    .filter(([key]) => key.startsWith(SAVED) && !inUse.has(key))
    .sort(([, a], [, b]) => b.time - a.time);
  await local.remove(candidates.slice(MAX_SAVED).map(([key]) => key));

  let best = null;
  for (const [key, { tabs: saved }] of candidates.slice(0, MAX_SAVED)) {
    const found = findTabs(saved, [], tabs);
    const nested = saved.map(([, parent], i) => [parent, i]).filter(([parent]) => parent >= 0);
    const links = nested.filter(([parent, i]) => found[i] !== null && found[parent] !== null).length;
    // Look at nested pairs, because a few common addresses alone prove nothing.
    if (links && links * 2 >= nested.length && links > (best?.links ?? 0)) best = { key, saved, links };
  }
  if (!best) return false;
  tree.id = best.key.slice(SAVED.length);
  Object.assign(tree.restoring, { tabs: best.saved, found: [] });
  return true;
}

// For each saved tab, the id of the open tab that matches it, or null.
function findTabs(saved, alreadyFound, tabs) {
  const used = new Set(alreadyFound);
  const waiting = Map.groupBy(tabs.filter((tab) => !used.has(tab.id)), hashTab);
  return saved.map(([address], i) => alreadyFound[i] ?? waiting.get(address)?.shift()?.id ?? null);
}

// A tab that changed address still counts when the tabs next to it are in place.
function fillGaps(found, tabs) {
  if (found.length !== tabs.length) return found;
  const taken = new Set(found);
  const inPlace = found.map((id, i) => id === tabs[i].id);
  return found.map((id, i) => {
    if (id !== null || taken.has(tabs[i].id)) return id;
    return inPlace[i - 1] !== false && inPlace[i + 1] !== false ? tabs[i].id : null;
  });
}
