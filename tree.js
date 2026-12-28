// Tabs always keep their order in the tab bar. A tree only records each nested tab's parent.
// This file works out what a tree looks like and where tabs may go. store.js changes it.

export const treeKey = (windowId) => `tree-${windowId}`;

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

// Makes the links match what is shown. Links that lead to no open tab stay, because the tab
// they are about may be about to get a new id.
export function tidyLinks(parents, nodes) {
  const open = new Map(nodes.map((node) => [node.tab.id, node]));
  return Object.fromEntries(
    Object.entries(parents).flatMap(([id, parent]) => {
      const node = open.get(Number(id));
      const seen = new Set();
      let ancestor = parent;
      while (ancestor !== undefined && !open.has(ancestor) && !seen.has(ancestor)) {
        seen.add(ancestor);
        ancestor = parents[ancestor];
      }
      if (!node || !open.has(ancestor)) return [[id, parent]];
      return node.parent ? [[id, node.parent.tab.id]] : [];
    }),
  );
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
    if (!isSibling(next)) return;
    return check(nodes, node, { before: next.index + next.size, parent: node.parent });
  }
  const previous = nodes.slice(0, node.index).findLast(isSibling);
  return previous && check(nodes, node, { before: previous.index, parent: node.parent });
}

export function planIndent(nodes, node) {
  const previous = nodes.slice(0, node.index).findLast((other) => other.parent === node.parent);
  return previous && check(nodes, node, { before: node.index, parent: previous });
}

export function planOutdent(nodes, node) {
  const { parent } = node;
  if (!parent) return;
  return check(nodes, node, { before: parent.index + parent.size, parent: parent.parent });
}

// Whether a place in the tab bar is between two tabs of the same browser tab group.
export function isInsideGroup(nodes, before) {
  const groupOf = (index) => nodes[index]?.tab.groupId ?? -1;
  return groupOf(before) >= 0 && groupOf(before) === groupOf(before - 1);
}

// The browser cannot put a tab group in the middle of another one.
function breaksGroup(nodes, node, before) {
  if (before === node.index || before === node.index + node.size) return false; // stays put
  if (!isInsideGroup(nodes, before)) return false;
  const outer = nodes[before].tab.groupId;
  const branch = nodes.slice(node.index, node.index + node.size);
  return branch.some(({ tab }) => tab.groupId >= 0 && tab.groupId !== outer);
}

function check(nodes, node, plan) {
  const end = node.index + node.size;
  const splitsItself = plan.before > node.index && plan.before < end;
  const insideItself = plan.parent && plan.parent.index >= node.index && plan.parent.index < end;
  if (splitsItself || insideItself || plan.parent?.tab.pinned) return;
  if (breaksGroup(nodes, node, plan.before)) return;

  // The browser keeps pinned tabs in front of all others.
  const pinned = nodes.filter(({ tab }) => tab.pinned).length;
  if (node.tab.pinned ? plan.before > pinned || plan.parent : plan.before < pinned) return;
  return plan;
}
