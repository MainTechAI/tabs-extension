import { getSettings, isSleeping } from "./settings.js";

const activate = (tab) => chrome.tabs.update(tab.id, { active: true });

// The nearest tab in the given direction that passes the filter, wrapping at the ends.
function findFrom(tabs, current, step, accepts) {
  for (let distance = 1; distance < tabs.length; distance++) {
    const index = (current.index + step * distance + tabs.length * distance) % tabs.length;
    if (accepts(tabs[index])) return tabs[index];
  }
}

async function cycle(tabs, current, step) {
  const { skipSleeping, skipPinned, stayInGroup } = await getSettings();
  const target = findFrom(
    tabs,
    current,
    step,
    (tab) =>
      !(skipSleeping && isSleeping(tab)) &&
      !(skipPinned && tab.pinned) &&
      !(stayInGroup && tab.groupId !== current.groupId),
  );
  if (target) await activate(target);
}

async function goToLastUsed(tabs, current) {
  const [target] = tabs
    .filter((tab) => tab !== current)
    .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  if (target) await activate(target);
}

async function goToAudible(tabs, current) {
  const target = findFrom(tabs, current, 1, (tab) => tab.audible);
  if (target) await activate(target);
}

async function move(tabs, current, step) {
  const neighbor = tabs[current.index + step];
  // Pinned and unpinned tabs cannot trade places.
  if (neighbor?.pinned === current.pinned) {
    await chrome.tabs.move(current.id, { index: neighbor.index });
  }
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

// Run one command at a time so rapid key presses never skip or repeat a tab.
let queue = Promise.resolve();

chrome.commands.onCommand.addListener((command, tab) => {
  queue = queue.then(() => run(command, tab?.windowId)).catch(console.error);
});

if (chrome.sidePanel) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);
} else {
  // Firefox has a sidebar instead of a side panel.
  chrome.action.onClicked.addListener(() => chrome.sidebarAction.toggle());
}
