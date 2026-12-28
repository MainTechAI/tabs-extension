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
