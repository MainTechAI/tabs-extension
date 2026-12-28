import { getSettings, isSleeping } from "./settings.js";
import {
  arrange, collapse, forgetWindow, load, loadTree, moveBranch, noteNewId, replaceTabId, save,
} from "./store.js";
import { buildNodes, planStep, rootOf } from "./tree.js";

// Kept in memory so a key press does not wait for storage.
let settings = getSettings();
chrome.storage.sync.onChanged.addListener(() => {
  settings = getSettings();
});

const activate = (tab) => chrome.tabs.update(tab.id, { active: true });

// The nearest tab in the given direction that passes the filter, wrapping at the ends.
function findFrom(tabs, current, step, accepts) {
  for (let distance = 1; distance < tabs.length; distance++) {
    const index = (current.index + step * distance + tabs.length * distance) % tabs.length;
    if (accepts(tabs[index])) return tabs[index];
  }
}

async function getNodes(tabs) {
  const { parents } = await loadTree(tabs[0].windowId, tabs);
  return buildNodes(tabs, parents);
}

// A tab belongs to its tree, or to its browser tab group when it is not in a tree.
async function getGroups(tabs) {
  const nodes = await getNodes(tabs);
  return new Map(
    nodes.map((node) => {
      const root = rootOf(node);
      return [node.tab.id, root.size > 1 ? `tree ${root.tab.id}` : `group ${node.tab.groupId}`];
    }),
  );
}

async function cycle(tabs, current, step) {
  const { skipSleeping, skipPinned, stayInGroup } = await settings;
  const groups = stayInGroup ? await getGroups(tabs) : null;
  const accepts = (tab) =>
    !(skipPinned && tab.pinned) && (!groups || groups.get(tab.id) === groups.get(current.id));

  // With no awake tab left, wake a sleeping one instead of doing nothing.
  const target =
    (skipSleeping && findFrom(tabs, current, step, (tab) => accepts(tab) && !isSleeping(tab))) ||
    findFrom(tabs, current, step, accepts);
  if (target) await activate(target);
}

async function goToLastUsed(tabs, current) {
  let target;
  for (const tab of tabs) {
    if (tab !== current && !(target?.lastAccessed >= (tab.lastAccessed ?? 0))) target = tab;
  }
  if (target) await activate(target);
}

async function goToAudible(tabs, current) {
  const target = findFrom(tabs, current, 1, (tab) => tab.audible);
  if (target) await activate(target);
}

// Moves the current tab, with the tabs nested under it, past its neighbor.
async function move(tabs, current, step) {
  const nodes = await getNodes(tabs);
  const node = nodes[current.index];
  const plan = planStep(nodes, node, step);
  if (!plan) return;
  await moveBranch(nodes, node, plan.before);
}

const COMMANDS = {
  "next-tab": (tabs, current) => cycle(tabs, current, 1),
  "previous-tab": (tabs, current) => cycle(tabs, current, -1),
  "last-used-tab": goToLastUsed,
  "next-audible-tab": goToAudible,
  "move-tab-left": (tabs, current) => move(tabs, current, -1),
  "move-tab-right": (tabs, current) => move(tabs, current, 1),
};

async function run(command, windowId) {
  const tabs = await chrome.tabs.query(windowId ? { windowId } : { lastFocusedWindow: true });
  const current = tabs.find((tab) => tab.active);
  if (current) await COMMANDS[command]?.(tabs, current);
}

// Run one thing at a time so rapid key presses never skip or repeat a tab, and changes to a
// tree never overlap.
let queue = Promise.resolve();
const enqueue = (task) => (queue = queue.then(task).catch(console.error));

chrome.commands.onCommand.addListener((command, tab) => enqueue(() => run(command, tab?.windowId)));
chrome.tabs.onReplaced.addListener((newId, oldId) => {
  noteNewId(oldId, newId);
  enqueue(async () => (await replaceTabId(oldId, newId)).forEach((windowId) => scheduleSave(windowId)));
});

// Saving trees, also while the panel is closed. Waits a moment to combine changes.

const saveTimers = new Map();
const closingWindows = new Set();

function scheduleSave(windowId, delay = 1000) {
  clearTimeout(saveTimers.get(windowId));
  saveTimers.set(windowId, setTimeout(() => enqueue(() => saveNow(windowId)), delay));
}

async function saveNow(windowId) {
  clearTimeout(saveTimers.get(windowId));
  saveTimers.delete(windowId);
  // Tabs close one by one with their window. That must not empty the saved tree.
  if (closingWindows.has(windowId)) return;
  const lookAgainAt = await save({ windowId });
  if (lookAgainAt) scheduleSave(windowId, Math.max(lookAgainAt - Date.now(), 0) + 50);
}

chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if (change.url) scheduleSave(tab.windowId);
});
chrome.tabs.onCreated.addListener(({ windowId }) => scheduleSave(windowId));
chrome.tabs.onMoved.addListener((id, { windowId }) => scheduleSave(windowId));
chrome.tabs.onAttached.addListener((id, { newWindowId }) => scheduleSave(newWindowId));
chrome.tabs.onDetached.addListener((id, { oldWindowId }) => scheduleSave(oldWindowId));
chrome.tabs.onRemoved.addListener((id, { windowId, isWindowClosing }) => {
  if (isWindowClosing) closingWindows.add(windowId);
  else scheduleSave(windowId);
});
chrome.windows.onRemoved.addListener((windowId) => {
  clearTimeout(saveTimers.get(windowId));
  saveTimers.delete(windowId);
  enqueue(async () => {
    await forgetWindow(windowId);
    closingWindows.delete(windowId);
  });
});

// What the panel can ask for.
const REQUESTS = { load, arrange, collapse };

chrome.runtime.onMessage.addListener((request, sender, respond) => {
  const handle = REQUESTS[request.type];
  if (!handle) return;
  enqueue(async () => {
    await handle(request);
    if (handle !== load) await saveNow(request.windowId);
  }).then(() => respond());
  return true; // Answers later.
});

if (chrome.sidePanel) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);
} else {
  // Firefox has a sidebar instead of a side panel.
  chrome.action.onClicked.addListener(() => chrome.sidebarAction.toggle());
}
