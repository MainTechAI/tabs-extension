// Tabs always keep their order in the tab bar. A tree only records each nested tab's parent.
// It lives in session storage while the browser runs. A copy with hashed addresses goes to
// local storage, because tab ids change when the browser restarts.

const { session, local } = chrome.storage;
const SAVED = "saved-";
const MAX_SAVED = 20;

export const treeKey = (windowId) => `tree-${windowId}`;

export async function loadTree(windowId, tabs) {
  const key = treeKey(windowId);
  const { [key]: tree } = await session.get(key);
  if (tree) return tree;

  const restored = await restoreTree(tabs);
  await session.set({ [key]: restored });
  return restored;
}

export const storeTree = (windowId, tree) => session.set({ [treeKey(windowId)]: tree });

// One node per tab, in tab bar order. `size` counts the tab and everything nested under it.
// A tab whose parent is gone moves up to the closest ancestor that still surrounds it.
export function buildNodes(tabs, parents) {
  const nodes = [];
  let path = [];
  for (const tab of tabs) {
    let depth = 0;
    if (!tab.pinned) {
      const seen = new Set();
      for (let id = parents[tab.id]; id !== undefined && !seen.has(id); id = parents[id]) {
        seen.add(id);
        depth = path.findIndex((node) => node.tab.id === id) + 1;
        if (depth) break;
      }
    }
    path = path.slice(0, depth);
    for (const ancestor of path) ancestor.size++;
    const node = { tab, index: nodes.length, parent: path.at(-1) ?? null, level: depth, size: 1 };
    nodes.push(node);
    if (!tab.pinned) path.push(node);
  }
  return nodes;
}

export function parentsOf(nodes) {
  const nested = nodes.filter((node) => node.parent);
  return Object.fromEntries(nested.map((node) => [node.tab.id, node.parent.tab.id]));
}

export function rootOf(node) {
  while (node.parent) node = node.parent;
  return node;
}

// Each plan says which tab the branch goes in front of (`before`) and its new parent,
// or is undefined when the move makes no sense.

export function planDrop(nodes, node, target, where) {
  if (!target) return check(nodes, node, { before: nodes.length, parent: null });
  if (where === "before") return check(nodes, node, { before: target.index, parent: target.parent });
  const end = target.index + target.size;
  const parent = where === "inside" ? target : target.parent;
  return check(nodes, node, { before: end, parent });
}

export function planStep(nodes, node, direction) {
  const isSibling = (other) => other?.parent === node.parent && other.tab.pinned === node.tab.pinned;
  if (direction > 0) {
    const next = nodes[node.index + node.size];
    return isSibling(next) ? { before: next.index + next.size, parent: node.parent } : undefined;
  }
  const previous = nodes.slice(0, node.index).findLast(isSibling);
  return previous && { before: previous.index, parent: node.parent };
}

export function planIndent(nodes, node) {
  const previous = nodes.slice(0, node.index).findLast((other) => other.parent === node.parent);
  return previous && check(nodes, node, { before: node.index, parent: previous });
}

export function planOutdent(nodes, node) {
  const { parent } = node;
  return parent ? { before: parent.index + parent.size, parent: parent.parent } : undefined;
}

function check(nodes, node, plan) {
  const end = node.index + node.size;
  const splitsItself = plan.before > node.index && plan.before < end;
  const insideItself = plan.parent && plan.parent.index >= node.index && plan.parent.index < end;
  if (splitsItself || insideItself || plan.parent?.tab.pinned) return;

  // The browser keeps pinned tabs in front of all others.
  const pinned = nodes.filter(({ tab }) => tab.pinned).length;
  if (node.tab.pinned ? plan.before > pinned || plan.parent : plan.before < pinned) return;
  return plan;
}

export async function moveBranch(nodes, node, before) {
  const ids = nodes.slice(node.index, node.index + node.size).map(({ tab }) => tab.id);
  const forward = before > node.index;
  if (forward && before === node.index + node.size) return;
  for (const [offset, id] of ids.entries()) {
    await chrome.tabs.move(id, { index: forward ? before - 1 : before + offset });
  }
}

// Chromium can give a tab a new id when it puts it to sleep.
export async function replaceTabId(oldId, newId) {
  const rename = (id) => (Number(id) === oldId ? newId : Number(id));
  for (const [key, tree] of Object.entries(await session.get(null))) {
    const links = Object.entries(tree.parents ?? {});
    if (!links.flat().some((id) => Number(id) === oldId)) continue;
    const parents = Object.fromEntries(links.map((link) => link.map(rename)));
    await session.set({ [key]: { ...tree, parents, collapsed: tree.collapsed.map(rename) } });
  }
}

function hash(text) {
  let value = 5381;
  for (let i = 0; i < text.length; i++) value = (Math.imul(value, 33) ^ text.charCodeAt(i)) >>> 0;
  return value.toString(36);
}

const hashTab = (tab) => hash(tab.pendingUrl || tab.url || "");

let lastSaved;

// Saves the tree for the next browser start. Private windows are never saved.
export async function saveTree(tree, nodes) {
  if (!nodes.length || nodes[0].tab.incognito) return;
  const nested = nodes.some((node) => node.parent);
  const tabs = nested
    ? nodes.map(({ tab, parent }) => [
        hashTab(tab),
        parent ? parent.index : -1,
        tree.collapsed.includes(tab.id) ? 1 : 0,
      ])
    : null;
  const text = JSON.stringify(tabs);
  if (text === lastSaved) return;
  lastSaved = text;
  const key = SAVED + tree.id;
  await (nested ? local.set({ [key]: { time: Date.now(), tabs } }) : local.remove(key));
}

async function restoreTree(tabs) {
  const blank = { id: crypto.randomUUID(), parents: {}, collapsed: [] };
  if (!tabs.length || tabs[0].incognito) return blank;

  const [stored, trees, windows] = await Promise.all([
    local.get(null),
    session.get(null),
    chrome.windows.getAll(),
  ]);
  const inUse = new Set(windows.map(({ id }) => SAVED + trees[treeKey(id)]?.id));
  const saved = Object.entries(stored)
    .filter(([key]) => key.startsWith(SAVED) && !inUse.has(key))
    .sort(([, a], [, b]) => b.time - a.time);
  await local.remove(saved.slice(MAX_SAVED).map(([key]) => key));

  const hashes = tabs.map(hashTab);
  let best = { score: 0 };
  for (const [key, snapshot] of saved.slice(0, MAX_SAVED)) {
    const { found, score } = match(snapshot.tabs, hashes);
    if (score * 2 >= snapshot.tabs.length && score > best.score) best = { key, snapshot, found, score };
  }
  if (!best.key) return blank;

  const { snapshot, found } = best;
  const tree = { ...blank, id: best.key.slice(SAVED.length) };
  snapshot.tabs.forEach(([, parent, collapsed], i) => {
    if (found[i] === undefined) return;
    const { id } = tabs[found[i]];
    while (parent >= 0 && found[parent] === undefined) parent = snapshot.tabs[parent][1];
    if (parent >= 0) tree.parents[id] = tabs[found[parent]].id;
    if (collapsed) tree.collapsed.push(id);
  });
  return tree;
}

// Finds which open tab each saved tab is now, or undefined.
function match(savedTabs, hashes) {
  const waiting = Map.groupBy(hashes.keys(), (i) => hashes[i]);
  const found = savedTabs.map(([savedHash]) => waiting.get(savedHash)?.shift());
  const score = found.filter((i) => i !== undefined).length;

  // With the same number of tabs, one that changed address is still in the same place.
  if (savedTabs.length === hashes.length) {
    const taken = new Set(found);
    found.forEach((tab, i) => {
      if (tab === undefined && !taken.has(i)) found[i] = i;
    });
  }
  return { found, score };
}
